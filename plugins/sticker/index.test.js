import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createStickerPlugin } from './index.js';
import {
  applyStickerMeta,
  buildAudioArgs,
  buildAudioStickerMessage,
  buildImageArgs,
  buildVideoArgs,
  extractMedia,
  extractSticker,
  friendlyError,
  FfmpegMissingError,
  MediaTooLargeError,
  buildBratImageArgs,
  fitBratLayout,
  parseBratArgs,
  parseEmojis,
  parseRenameArgs,
  withFallbackFont,
  stickerTextPointsize,
  videoPresets,
  wrapStickerText,
} from './media.js';
import {
  buildExif,
  firstFrameLength,
  injectExif,
  makeChunk,
  parseExif,
  readChunks,
  renameExif,
} from './webp.js';

const CONFIG = Object.freeze({
  cooldownMs: 1000,
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
  magickPath: 'magick',
  maxDurationSec: 10,
  maxStaticBytes: 102400,
  maxAnimatedBytes: 512000,
  maxSoundBytes: 950000,
  maxMediaBytes: 67108864,
  packName: 'Yui Stickers',
  publisher: 'Yui',
  emojis: '🔊',
});

function riff(chunks) {
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);

  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([header, body]);
}

function vp8xPayload(width = 512, height = 512, flags = 0x10) {
  const payload = Buffer.alloc(10);

  payload[0] = flags;
  payload[4] = (width - 1) & 0xff;
  payload[5] = ((width - 1) >> 8) & 0xff;
  payload[6] = ((width - 1) >> 16) & 0xff;
  payload[7] = (height - 1) & 0xff;
  payload[8] = ((height - 1) >> 8) & 0xff;
  payload[9] = ((height - 1) >> 16) & 0xff;

  return payload;
}

function createCtx() {
  const registered = [];
  const sentStickers = [];
  const sentMedia = [];
  const rawSends = [];
  const uploads = [];
  const errors = [];
  const listeners = new Map();
  const whatsapp = {
    async sendSticker(jid, buffer, options) {
      sentStickers.push({ jid, buffer, options });
    },
    async sendImage(jid, buffer, options) {
      sentMedia.push({ type: 'image', jid, buffer, options });
    },
    async sendVideo(jid, buffer, options) {
      sentMedia.push({ type: 'video', jid, buffer, options });
    },
    async sendAudio(jid, buffer, options) {
      sentMedia.push({ type: 'audio', jid, buffer, options });
    },
    async downloadMedia() {
      throw new Error('downloadMedia não deveria ser chamado neste teste.');
    },
    raw: {
      message: {
        async downloadToFile() {},
        async upload(buffer, options) {
          uploads.push({ buffer, options });

          if (options.type === 'sticker') {
            return {
              url: 'sticker-url',
              directPath: '/sticker',
              mediaKey: new Uint8Array(32),
              fileSha256: new Uint8Array(32),
              fileEncSha256: new Uint8Array(32),
              fileLength: 100,
              mediaKeyTimestamp: 1,
              firstFrameLength: 123,
              firstFrameSidecar: new Uint8Array([1]),
            };
          }

          return {
            url: 'audio-url',
            directPath: '/audio',
            mediaKey: new Uint8Array(32),
            fileSha256: new Uint8Array(32),
            fileEncSha256: new Uint8Array(32),
            fileLength: 200,
            mediaKeyTimestamp: 1,
            streamingSidecar: new Uint8Array([2]),
          };
        },
        async send(jid, message, options) {
          rawSends.push({ jid, message, options });
        },
      },
    },
  };
  const store = new Map(Object.entries(CONFIG));
  const kvStore = new Map();
  const db = {
    kv: {
      get: (key, fallback) => (kvStore.has(key) ? kvStore.get(key) : fallback),
      set: (key, value) => {
        kvStore.set(key, value);
        return value;
      },
      delete: (key) => kvStore.delete(key),
      list: (prefix = '') =>
        [...kvStore.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
    },
  };
  const ctx = {
    config: {
      get: (key) => store.get(key),
      set: (key, value) => {
        store.set(key, value);
        return value;
      },
    },
    db,
    commands: { register: (definition) => registered.push(definition) },
    events: {
      on: (type, handler) => {
        listeners.set(type, handler);
        return () => listeners.delete(type);
      },
    },
    logger: { error: (message) => errors.push(message), debug: () => {} },
    whatsapp,
  };

  return { ctx, whatsapp, registered, sentStickers, sentMedia, rawSends, uploads, errors, store, kvStore, db, listeners };
}

function createCommandCtx({
  message,
  whatsapp,
  chatJid = '123@s.whatsapp.net',
  reply,
  rawArgs = '',
  sender,
}) {
  return {
    message,
    chat: { jid: chatJid },
    sender: sender ?? { jid: chatJid },
    whatsapp,
    reply: reply ?? (async () => {}),
    rawArgs,
  };
}

test('extractMedia encontra imagem direta', () => {
  const media = extractMedia({
    message: { imageMessage: { mimetype: 'image/jpeg' } },
  });

  assert.equal(media.kind, 'image');
  assert.equal(media.fromQuote, false);
  assert.ok(media.source.imageMessage);
});

test('extractMedia encontra vídeo direto', () => {
  const media = extractMedia({
    message: { videoMessage: { mimetype: 'video/mp4' } },
  });

  assert.equal(media.kind, 'video');
  assert.equal(media.fromQuote, false);
});

test('extractMedia desembrulha view-once direto', () => {
  const media = extractMedia({
    message: {
      viewOnceMessageV2Extension: {
        message: { videoMessage: { mimetype: 'video/mp4' } },
      },
    },
  });

  assert.equal(media.kind, 'video');
  assert.ok(media.source.videoMessage);
});

test('extractMedia encontra imagem citada em view-once', () => {
  const media = extractMedia({
    message: {
      extendedTextMessage: {
        text: '!s',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: { imageMessage: { mimetype: 'image/png' } },
            },
          },
        },
      },
    },
  });

  assert.equal(media.kind, 'image');
  assert.equal(media.fromQuote, true);
  assert.ok(media.source.imageMessage);
});

test('extractMedia ignora mensagem sem mídia', () => {
  assert.equal(extractMedia({ message: { conversation: '!s' } }), null);
});

test('parseEmojis aceita lista separada por vírgula', () => {
  assert.deepEqual(parseEmojis('🔊, ✨'), ['🔊', '✨']);
  assert.deepEqual(parseEmojis(''), ['🔊']);
});

test('buildImageArgs estica ou preenche com transparência', () => {
  const stretch = buildImageArgs({
    input: 'in.png',
    output: 'out.webp',
    mode: 'stretch',
    quality: 80,
  });
  const contain = buildImageArgs({
    input: 'in.png',
    output: 'out.webp',
    mode: 'contain',
    quality: 80,
  });

  assert.ok(stretch.includes('scale=512:512:flags=lanczos,format=rgba'));
  assert.ok(contain.join(' ').includes('force_original_aspect_ratio=decrease'));
  assert.ok(contain.join(' ').includes('pad=512:512'));
  assert.ok(contain.includes('yuva420p'));
});

test('buildVideoArgs limita duração e remove áudio', () => {
  const args = buildVideoArgs({
    input: 'in.mp4',
    output: 'out.webp',
    mode: 'stretch',
    fps: 15,
    quality: 60,
    compressionLevel: 2,
    durationSec: 3,
    maxDurationSec: 10,
  });

  assert.ok(args.includes('libwebp_anim'));
  assert.ok(args.includes('-an'));
  assert.ok(args.join(' ').includes('fps=15'));
  assert.ok(args.join(' ').includes('-t 3.000'));
  assert.ok(args.join(' ').includes('-compression_level 2'));
});

test('videoPresets usa presets rápidos por duração e limite', () => {
  const shortNormal = videoPresets({ maxBytes: 500000, durationSec: 3 });
  const longNormal = videoPresets({ maxBytes: 500000, durationSec: 10 });
  const longSound = videoPresets({ maxBytes: 946000, durationSec: 10 });

  assert.deepEqual(shortNormal[0], { fps: 15, quality: 55, level: 3 });
  assert.deepEqual(longNormal[0], { fps: 8, quality: 25, level: 3 });
  assert.deepEqual(longSound[0], { fps: 12, quality: 40, level: 2 });
});

test('buildAudioArgs gera Ogg/Opus mono 48 kHz', () => {
  const args = buildAudioArgs({
    input: 'in.mp4',
    output: 'out.ogg',
    bitrate: '32k',
    durationSec: 3,
    maxDurationSec: 10,
  });

  assert.ok(args.includes('libopus'));
  assert.ok(args.includes('48000'));
  assert.ok(args.includes('ogg'));
  assert.ok(args.includes('0:a:0'));
});

test('buildAudioStickerMessage monta o proto nativo', () => {
  const message = buildAudioStickerMessage({
    stickerUpload: {
      url: 'sticker-url',
      directPath: '/sticker',
      mediaKey: new Uint8Array(32),
      fileSha256: new Uint8Array(32),
      fileEncSha256: new Uint8Array(32),
      fileLength: 100,
      mediaKeyTimestamp: 1,
      firstFrameLength: 123,
    },
    audioUpload: {
      url: 'audio-url',
      directPath: '/audio',
      mediaKey: new Uint8Array(32),
      fileSha256: new Uint8Array(32),
      fileEncSha256: new Uint8Array(32),
      fileLength: 200,
      mediaKeyTimestamp: 1,
      streamingSidecar: new Uint8Array([2]),
    },
    audioSeconds: 3,
    emojis: '🔊',
  });

  const sticker = message.audioStickerMessage.message.stickerMessage;

  assert.equal(sticker.mimetype, 'image/webp');
  assert.equal(sticker.width, 512);
  assert.equal(sticker.height, 512);
  assert.equal(sticker.isAnimated, true);
  assert.equal(sticker.premium, 0);
  assert.equal(sticker.emojis, '🔊');
  assert.equal(sticker.firstFrameLength, 123);
  assert.equal(sticker.audioMessage.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sticker.audioMessage.ptt, false);
  assert.equal(sticker.audioMessage.seconds, 3);
  assert.ok(sticker.audioMessage.streamingSidecar);
});

test('buildExif grava o cabeçalho 0x5741', () => {
  const exif = buildExif({ 'sticker-pack-name': 'Teste' });

  assert.equal(exif[0], 0x4d);
  assert.equal(exif[1], 0x4d);
  assert.equal(exif.readUInt16BE(10), 0x5741);
});

test('injectExif substitui o chunk EXIF em WebP estático', () => {
  const webp = riff([
    makeChunk('VP8X', vp8xPayload()),
    makeChunk('VP8L', Buffer.from([0x2f, 0xff, 0xff, 0xff, 0xff])),
  ]);
  const out = injectExif(webp, {
    'sticker-pack-name': 'Teste',
    'sound-sha256': 'abc',
  });
  const meta = parseExif(out);

  assert.equal(meta['sticker-pack-name'], 'Teste');
  assert.equal(meta['sound-sha256'], 'abc');
  assert.ok(readChunks(out).some((chunk) => chunk.fourcc === 'EXIF'));
});

test('injectExif transforma frame estático em animado', () => {
  const webp = riff([
    makeChunk('VP8X', vp8xPayload()),
    makeChunk('VP8L', Buffer.from([0x2f, 0xff, 0xff, 0xff, 0xff])),
  ]);
  const out = injectExif(webp, { emojis: ['🔊'] }, { forceAnimatedDurationMs: 3000 });

  assert.ok(readChunks(out).some((chunk) => chunk.fourcc === 'ANIM'));
  assert.ok(readChunks(out).some((chunk) => chunk.fourcc === 'ANMF'));
});

test('firstFrameLength devolve o fim do primeiro ANMF', () => {
  const vp8x = makeChunk('VP8X', vp8xPayload());
  const anim = makeChunk('ANIM', Buffer.alloc(6));
  const frame = makeChunk('ANMF', Buffer.alloc(20));
  const webp = riff([vp8x, anim, frame]);
  const expected = 12 + vp8x.length + anim.length + frame.length;

  assert.equal(firstFrameLength(webp), expected);
});

test('plugin registra os comandos de conversão, rename e take', async () => {
  const { ctx, registered } = createCtx();

  await createStickerPlugin().setup(ctx);

  assert.equal(registered.length, 11);
  assert.deepEqual(registered.map((entry) => entry.name), [
    'sticker',
    'sticker2',
    'sticker3',
    'rename',
    'take',
    'rgtake',
    'toimg',
    'tomp4',
    'ttp',
    'attp',
    'brat',
  ]);
  assert.deepEqual(registered[0].aliases, ['s', 'f']);
  assert.deepEqual(registered[1].aliases, ['s2', 'f2']);
  assert.deepEqual(registered[2].aliases, ['s3', 'f3', 'sa', 'saudio']);
  assert.deepEqual(registered[3].aliases, ['renomear']);
  assert.equal(registered[3].menu, 'fig');
  assert.equal(registered[0].section, 'Criar');
  assert.equal(registered[2].section, 'Criar');
  assert.equal(registered[3].section, 'Gerenciar');
  assert.equal(registered[7].section, 'Gerenciar');
  assert.equal(registered[8].section, 'Criar');
  assert.equal(registered[10].section, 'Criar');
  assert.equal(registered[3].cooldownMs, 1000);
  assert.equal(registered[3].scope, 'both');
  assert.equal(registered[3].permission, 'everyone');
  assert.equal(registered[5].permission, 'everyone');
  assert.equal(registered[6].permission, 'everyone');
  assert.equal(registered[7].permission, 'everyone');
  assert.deepEqual(registered[8].aliases, []);
  assert.deepEqual(registered[9].aliases, []);
  assert.equal(registered[8].permission, 'everyone');
  assert.equal(registered[9].permission, 'everyone');
  assert.deepEqual(registered[10].aliases, ['bratgen']);
  assert.equal(registered[10].permission, 'everyone');
});

test('comando sem mídia responde com instrução', async () => {
  const { ctx, whatsapp, registered } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);
  await registered[0].run(
    createCommandCtx({
      message: { message: { conversation: '!s' } },
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(replies.length, 1);
  assert.match(replies[0], /foto\/vídeo/);
});

test('comando s envia figurinha estática', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const downloads = [];
  const plugin = createStickerPlugin({
    downloadMediaToFile: async ({ source }) => downloads.push(source),
    processMedia: async ({ kind, mode }) => {
      assert.equal(kind, 'image');
      assert.equal(mode, 'stretch');

      return {
        webpBuffer: Buffer.from('webp'),
        audioBuffer: null,
        audioSeconds: 0,
        isAnimated: false,
        firstFrameLength: null,
      };
    },
  });

  await plugin.setup(ctx);

  const event = { message: { imageMessage: { mimetype: 'image/jpeg' } } };

  await registered[0].run(
    createCommandCtx({ message: event, whatsapp }),
  );

  assert.equal(downloads.length, 1);
  assert.ok(downloads[0].imageMessage);
  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].jid, '123@s.whatsapp.net');
  assert.equal(sentStickers[0].options.quote, event);
  assert.equal(sentStickers[0].options.isAnimated, false);
});

test('comando s2 usa imagem citada em view-once', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const downloads = [];
  const plugin = createStickerPlugin({
    downloadMediaToFile: async ({ source }) => downloads.push(source),
    processMedia: async ({ mode }) => {
      assert.equal(mode, 'contain');

      return {
        webpBuffer: Buffer.from('webp'),
        audioBuffer: null,
        audioSeconds: 0,
        isAnimated: false,
        firstFrameLength: null,
      };
    },
  });

  await plugin.setup(ctx);

  const event = {
    message: {
      extendedTextMessage: {
        text: '!s2',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: { imageMessage: { mimetype: 'image/png' } },
            },
          },
        },
      },
    },
  };

  await registered[1].run(
    createCommandCtx({ message: event, whatsapp }),
  );

  assert.equal(downloads.length, 1);
  assert.ok(downloads[0].imageMessage);
  assert.equal(sentStickers.length, 1);
});

test('comando s3 envia figurinha com áudio', async () => {
  const { ctx, whatsapp, registered, rawSends, uploads } = createCtx();
  const plugin = createStickerPlugin({
    downloadMediaToFile: async () => {},
    processMedia: async ({ kind, mode, withAudio }) => {
      assert.equal(kind, 'video');
      assert.equal(mode, 'stretch');
      assert.equal(withAudio, true);

      return {
        webpBuffer: Buffer.from('webp'),
        audioBuffer: Buffer.from('ogg'),
        audioSeconds: 3,
        isAnimated: true,
        firstFrameLength: 123,
      };
    },
  });

  await plugin.setup(ctx);

  const event = { message: { videoMessage: { mimetype: 'video/mp4' } } };

  await registered[2].run(
    createCommandCtx({ message: event, whatsapp }),
  );

  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].options.type, 'sticker');
  assert.equal(uploads[0].options.firstFrameLength, 123);
  assert.equal(uploads[1].options.type, 'audio');
  assert.equal(rawSends.length, 1);

  const sticker = rawSends[0].message.audioStickerMessage.message.stickerMessage;

  assert.equal(sticker.audioMessage.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sticker.audioMessage.seconds, 3);
  assert.equal(sticker.emojis, '🔊');
  assert.equal(rawSends[0].options.quote, event);
});

test('comando s3 sem áudio envia figurinha normal', async () => {
  const { ctx, whatsapp, registered, sentStickers, rawSends } = createCtx();
  const plugin = createStickerPlugin({
    downloadMediaToFile: async () => {},
    processMedia: async () => ({
      webpBuffer: Buffer.from('webp'),
      audioBuffer: null,
      audioSeconds: 0,
      isAnimated: true,
      firstFrameLength: 123,
    }),
  });

  await plugin.setup(ctx);

  await registered[2].run(
    createCommandCtx({
      message: { message: { videoMessage: { mimetype: 'video/mp4' } } },
      whatsapp,
    }),
  );

  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].options.isAnimated, true);
  assert.equal(rawSends.length, 0);
});

test('erro de ffmpeg ausente vira resposta clara', async () => {
  const { ctx, whatsapp, registered } = createCtx();
  const replies = [];
  const plugin = createStickerPlugin({
    downloadMediaToFile: async () => {},
    processMedia: async () => {
      throw new FfmpegMissingError('missing');
    },
  });

  await plugin.setup(ctx);

  await registered[0].run(
    createCommandCtx({
      message: { message: { imageMessage: { mimetype: 'image/jpeg' } } },
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(replies.length, 1);
  assert.match(replies[0], /ffmpeg/);
});

test('erro de tamanho vira resposta clara', async () => {
  const { ctx, whatsapp, registered } = createCtx();
  const replies = [];
  const plugin = createStickerPlugin({
    downloadMediaToFile: async () => {},
    processMedia: async () => {
      throw new MediaTooLargeError('big');
    },
  });

  await plugin.setup(ctx);

  await registered[0].run(
    createCommandCtx({
      message: { message: { imageMessage: { mimetype: 'image/jpeg' } } },
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(replies.length, 1);
  assert.match(replies[0], /limite/);
});

test('friendlyError cobre erro desconhecido', () => {
  assert.match(friendlyError(new Error('x')), /Não consegui/);
});

test('parseRenameArgs aceita barra e espaços', () => {
  assert.deepEqual(parseRenameArgs('Yui/Yui Stickers'), {
    author: 'Yui',
    pack: 'Yui Stickers',
  });
  assert.deepEqual(parseRenameArgs('Yui Yui Stickers'), {
    author: 'Yui',
    pack: 'Yui Stickers',
  });
  assert.equal(parseRenameArgs(''), null);
  assert.equal(parseRenameArgs('Yui'), null);
  assert.equal(parseRenameArgs('/Pacote'), null);
});

test('extractSticker encontra figurinha direta, citada, view-once e documento', () => {
  const direct = extractSticker({
    message: { stickerMessage: { mimetype: 'image/webp' } },
  });

  assert.equal(direct.fromQuote, false);
  assert.equal(direct.sound, false);

  const quoted = extractSticker({
    message: {
      extendedTextMessage: {
        text: '!take',
        contextInfo: {
          quotedMessage: {
            viewOnceMessageV2: {
              message: { stickerMessage: { mimetype: 'image/webp' } },
            },
          },
        },
      },
    },
  });

  assert.equal(quoted.fromQuote, true);
  assert.ok(quoted.source.stickerMessage);

  const document = extractSticker({
    message: { documentMessage: { mimetype: 'image/webp', fileName: 'x.webp' } },
  });

  assert.ok(document);
  assert.equal(document.sound, false);
});

test('extractSticker detecta figurinha com áudio', () => {
  const sticker = extractSticker({
    message: {
      audioStickerMessage: {
        message: {
          stickerMessage: { audioMessage: { mimetype: 'audio/ogg; codecs=opus' } },
        },
      },
    },
  });

  assert.equal(sticker.sound, true);
});

test('extractSticker acha o áudio mesmo fora do stickerMessage', () => {
  const audio = {
    mimetype: 'audio/ogg; codecs=opus',
    directPath: '/audio',
    mediaKey: new Uint8Array(32),
    seconds: 2,
  };
  const sticker = extractSticker({
    message: {
      audioStickerMessage: {
        message: {
          stickerMessage: { mimetype: 'image/webp' },
          audioMessage: audio,
        },
      },
    },
  });

  assert.equal(sticker.sound, true);
  assert.equal(sticker.audio, audio);
});

test('renameExif troca autor/pacote e preserva o restante', () => {
  const webp = riff([
    makeChunk('VP8X', vp8xPayload()),
    makeChunk('VP8L', Buffer.from([0x2f, 0xff, 0xff, 0xff, 0xff])),
    makeChunk(
      'EXIF',
      buildExif({
        'sticker-pack-id': 'id-1',
        'sticker-pack-name': 'Antigo',
        'sticker-pack-publisher': 'Autor Antigo',
        emojis: ['✨'],
      }),
    ),
  ]);
  const out = renameExif(webp, {
    packName: 'Novo',
    publisher: 'Autor Novo',
    emojis: ['🔊'],
  });
  const meta = parseExif(out);

  assert.equal(meta['sticker-pack-id'], 'id-1');
  assert.equal(meta['sticker-pack-name'], 'Novo');
  assert.equal(meta['sticker-pack-publisher'], 'Autor Novo');
  assert.deepEqual(meta.emojis, ['✨']);
});

test('parseExif encontra JSON em EXIF fora do padrão WA', () => {
  const webp = riff([
    makeChunk('VP8X', vp8xPayload()),
    makeChunk('VP8L', Buffer.from([0x2f, 0xff, 0xff, 0xff, 0xff])),
    makeChunk(
      'EXIF',
      Buffer.from('lixo{"sticker-pack-name":"Pack X"}'),
    ),
  ]);

  assert.equal(parseExif(webp)['sticker-pack-name'], 'Pack X');
});

test('applyStickerMeta renomeia WebP e rejeita buffer inválido', () => {
  const webp = riff([
    makeChunk('VP8X', vp8xPayload()),
    makeChunk('VP8L', Buffer.from([0x2f, 0xff, 0xff, 0xff, 0xff])),
  ]);
  const result = applyStickerMeta(webp, {
    author: 'Yui',
    pack: 'Pacote',
    config: CONFIG,
  });

  assert.equal(result.isAnimated, false);
  assert.equal(parseExif(result.buffer)['sticker-pack-name'], 'Pacote');

  assert.throws(
    () => applyStickerMeta(Buffer.from('nope'), {
      author: 'Yui',
      pack: 'Pacote',
      config: CONFIG,
    }),
    /WebP/,
  );
});

test('applyStickerMeta não bloqueia figurinha acima do limite (renomear só troca EXIF)', () => {
  const frame = Buffer.alloc(600000, 7);
  const webp = riff([
    makeChunk('VP8X', vp8xPayload(512, 512, 0x12)),
    makeChunk('ANIM', Buffer.alloc(6)),
    makeChunk('ANMF', Buffer.concat([Buffer.alloc(16), frame])),
  ]);

  assert.ok(webp.length > CONFIG.maxAnimatedBytes);

  const result = applyStickerMeta(webp, {
    author: 'Yui',
    pack: 'Pacote',
    config: CONFIG,
  });

  assert.equal(result.isAnimated, true);
  assert.equal(parseExif(result.buffer)['sticker-pack-name'], 'Pacote');
  assert.ok(result.buffer.length > CONFIG.maxAnimatedBytes);
});

test('comando rename envia a figurinha com autor e pacote novos', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const plugin = createStickerPlugin({
    downloadMediaToFile: async ({ dest }) => {
      await writeFile(dest, Buffer.from('webp'));
    },
    applyStickerMeta: (buffer, { author, pack }) => ({
      buffer: Buffer.from(`${author}|${pack}`),
      isAnimated: false,
    }),
  });

  await plugin.setup(ctx);

  const event = {
    message: {
      extendedTextMessage: {
        text: '!rename',
        contextInfo: {
          quotedMessage: { stickerMessage: { mimetype: 'image/webp' } },
        },
      },
    },
  };

  await registered[3].run(
    createCommandCtx({ message: event, whatsapp, rawArgs: 'Yui/Meu Pacote' }),
  );

  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].buffer.toString(), 'Yui|Meu Pacote');
  assert.equal(sentStickers[0].options.isAnimated, false);
  assert.equal(sentStickers[0].options.quote, event);
});

test('rename sem argumentos mostra o uso', async () => {
  const { ctx, whatsapp, registered } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);

  await registered[3].run(
    createCommandCtx({
      message: { message: {} },
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(replies.length, 1);
  assert.match(replies[0], /rename <autor>\/<pacote>/);
});

test('take usa o take salvo do remetente', async () => {
  const { ctx, whatsapp, registered, sentStickers, kvStore } = createCtx();
  const plugin = createStickerPlugin({
    downloadMediaToFile: async ({ dest }) => {
      await writeFile(dest, Buffer.from('webp'));
    },
    applyStickerMeta: (buffer, { author, pack }) => ({
      buffer: Buffer.from(`${author}|${pack}`),
      isAnimated: true,
    }),
  });

  await plugin.setup(ctx);
  kvStore.set('take:123@s.whatsapp.net', { author: 'User A', pack: 'Pack A' });

  await registered[4].run(
    createCommandCtx({
      message: { message: { stickerMessage: { mimetype: 'image/webp' } } },
      whatsapp,
    }),
  );

  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].buffer.toString(), 'User A|Pack A');
  assert.equal(sentStickers[0].options.isAnimated, true);
});

test('take usa o padrão do config quando o remetente não salvou nada', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const plugin = createStickerPlugin({
    downloadMediaToFile: async ({ dest }) => {
      await writeFile(dest, Buffer.from('webp'));
    },
    applyStickerMeta: (buffer, { author, pack }) => ({
      buffer: Buffer.from(`${author}|${pack}`),
      isAnimated: false,
    }),
  });

  await plugin.setup(ctx);

  await registered[4].run(
    createCommandCtx({
      message: { message: { stickerMessage: { mimetype: 'image/webp' } } },
      whatsapp,
    }),
  );

  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].buffer.toString(), 'Yui|Yui Stickers');
});

test('take preserva o áudio da figurinha com som', async () => {
  const { ctx, whatsapp, registered, rawSends, uploads } = createCtx();
  const replies = [];
  const plugin = createStickerPlugin({
    downloadMediaToFile: async ({ dest }) => {
      if (dest.endsWith('audio.ogg')) {
        await writeFile(dest, Buffer.from('audio-bytes'));
      } else {
        await writeFile(dest, Buffer.from('webp-bytes'));
      }
    },
    applyStickerMeta: (buffer, { author, pack }) => ({
      buffer: Buffer.from(`${author}|${pack}`),
      isAnimated: true,
    }),
    firstFrameLength: () => 100,
  });

  await plugin.setup(ctx);

  const event = {
    message: {
      audioStickerMessage: {
        message: {
          stickerMessage: {
            mimetype: 'image/webp',
            audioMessage: {
              url: 'audio-url-in',
              directPath: '/audio',
              mediaKey: new Uint8Array(32),
              seconds: 3,
            },
          },
        },
      },
    },
  };

  await registered[4].run(
    createCommandCtx({
      message: event,
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(replies.length, 0);
  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].buffer.toString(), 'Yui|Yui Stickers');
  assert.equal(uploads[1].buffer.toString(), 'audio-bytes');
  assert.equal(rawSends.length, 1);
  assert.equal(rawSends[0].options.quote, event);

  const sticker = rawSends[0].message.audioStickerMessage.message.stickerMessage;
  assert.equal(sticker.audioMessage.seconds, 3);
  assert.equal(sticker.audioMessage.mimetype, 'audio/ogg; codecs=opus');
});

test('take recupera o áudio da mensagem original quando a citação perde o som', async () => {
  const { ctx, whatsapp, registered, rawSends, uploads, listeners } = createCtx();
  const replies = [];
  const plugin = createStickerPlugin({
    downloadMediaToFile: async ({ dest }) => {
      if (dest.endsWith('audio.ogg')) {
        await writeFile(dest, Buffer.from('audio-recuperado'));
      } else {
        await writeFile(dest, Buffer.from('webp-bytes'));
      }
    },
    applyStickerMeta: (buffer, { author, pack }) => ({
      buffer: Buffer.from(`${author}|${pack}`),
      isAnimated: false,
    }),
    firstFrameLength: () => 100,
  });

  await plugin.setup(ctx);

  // The original sound sticker arrived earlier and was cached by the listener.
  const original = {
    key: { id: 'orig-1', remoteJid: '123@s.whatsapp.net', fromMe: false },
    message: {
      audioStickerMessage: {
        message: {
          stickerMessage: {
            mimetype: 'image/webp',
            directPath: '/sticker',
            mediaKey: new Uint8Array(32),
            audioMessage: {
              mimetype: 'audio/ogg; codecs=opus',
              directPath: '/audio',
              mediaKey: new Uint8Array(32),
              seconds: 4,
            },
          },
        },
      },
    },
  };
  listeners.get('message.received')?.({ raw: original });

  // The command quotes the sticker, but WhatsApp dropped the audio node.
  const command = {
    key: { id: 'cmd-1', remoteJid: '123@s.whatsapp.net', fromMe: false },
    message: {
      extendedTextMessage: {
        text: '!take',
        contextInfo: {
          stanzaId: 'orig-1',
          quotedMessage: {
            stickerMessage: {
              mimetype: 'image/webp',
              directPath: '/sticker',
              mediaKey: new Uint8Array(32),
            },
          },
        },
      },
    },
  };

  await registered[4].run(
    createCommandCtx({
      message: command,
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(replies.length, 0);
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].buffer.toString(), 'audio-recuperado');
  assert.equal(rawSends.length, 1);
  assert.equal(rawSends[0].options.quote, command);

  const sticker = rawSends[0].message.audioStickerMessage.message.stickerMessage;
  assert.equal(sticker.audioMessage.seconds, 4);
});

test('rgtake com argumentos salva o take do remetente', async () => {
  const { ctx, whatsapp, registered, kvStore } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);

  await registered[5].run(
    createCommandCtx({
      message: { message: {} },
      whatsapp,
      rawArgs: 'Novo Autor/Novo Pacote',
      reply: async (text) => replies.push(text),
    }),
  );

  assert.deepEqual(kvStore.get('take:123@s.whatsapp.net'), {
    author: 'Novo Autor',
    pack: 'Novo Pacote',
  });
  assert.match(replies[0], /Take salvo/);
});

test('rgtake sem argumentos mostra o take atual', async () => {
  const { ctx, whatsapp, registered } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);

  await registered[5].run(
    createCommandCtx({
      message: { message: {} },
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.match(replies[0], /Take atual: \*Yui Stickers\* por \*Yui\*/);
});

test('rgtake lê autor e pacote da figurinha respondida', async () => {
  const { ctx, whatsapp, registered, kvStore } = createCtx();
  const replies = [];
  const plugin = createStickerPlugin({
    downloadMediaToFile: async () => {},
    readStickerMeta: async () => ({
      'sticker-pack-name': 'Pack X',
      'sticker-pack-publisher': 'Autor Y',
    }),
  });

  await plugin.setup(ctx);

  const event = {
    message: {
      extendedTextMessage: {
        text: '!rgtake',
        contextInfo: {
          quotedMessage: { stickerMessage: { mimetype: 'image/webp' } },
        },
      },
    },
  };

  await registered[5].run(
    createCommandCtx({
      message: event,
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.deepEqual(kvStore.get('take:123@s.whatsapp.net'), {
    author: 'Autor Y',
    pack: 'Pack X',
  });
  assert.match(replies[0], /Take salvo/);
});

test('rgtake é por usuário: takes de remetentes diferentes não se misturam', async () => {
  const { ctx, whatsapp, registered, kvStore } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);

  await registered[5].run(
    createCommandCtx({
      message: { message: {} },
      whatsapp,
      sender: { jid: 'alice@s.whatsapp.net' },
      rawArgs: 'Alice/Alice Pack',
      reply: async (text) => replies.push(text),
    }),
  );

  await registered[5].run(
    createCommandCtx({
      message: { message: {} },
      whatsapp,
      sender: { jid: 'bob@s.whatsapp.net' },
      rawArgs: 'Bob/Bob Pack',
      reply: async (text) => replies.push(text),
    }),
  );

  assert.deepEqual(kvStore.get('take:alice@s.whatsapp.net'), {
    author: 'Alice',
    pack: 'Alice Pack',
  });
  assert.deepEqual(kvStore.get('take:bob@s.whatsapp.net'), {
    author: 'Bob',
    pack: 'Bob Pack',
  });
});

function staticWebp() {
  return riff([
    makeChunk('VP8X', vp8xPayload(512, 512, 0x10)),
    makeChunk('VP8 ', Buffer.alloc(24, 1)),
  ]);
}

function animatedWebp() {
  return riff([
    makeChunk('VP8X', vp8xPayload(512, 512, 0x12)),
    makeChunk('ANIM', Buffer.alloc(6)),
    makeChunk('ANMF', Buffer.concat([Buffer.alloc(16), makeChunk('VP8 ', Buffer.alloc(24, 2))])),
  ]);
}

function quotedStickerEvent(quotedMessage, extra = {}) {
  return {
    key: { id: 'cmd', remoteJid: '123@s.whatsapp.net', fromMe: false },
    message: {
      extendedTextMessage: {
        text: '!cmd',
        contextInfo: { quotedMessage, ...extra },
      },
    },
  };
}

function createExportDeps({ webp, ffmpegCalls = [], magickCalls = [], pipeCalls = [] } = {}) {
  return {
    downloadMediaToFile: async ({ dest }) => {
      if (dest.endsWith('audio.ogg')) {
        await writeFile(dest, Buffer.from('audio-bytes'));
      } else {
        await writeFile(dest, webp);
      }
    },
    runFfmpeg: async (path, args) => {
      ffmpegCalls.push(args);
      await writeFile(args[args.length - 1], Buffer.from('ffmpeg-out'));
    },
    runMagick: async (path, args) => {
      magickCalls.push(args);
      const last = String(args[args.length - 1]);
      const out = last.startsWith('rgb:') ? last.slice(4) : last;
      await writeFile(out, Buffer.from('magick-out'));
    },
    pipeFramesToVideo: async (options) => {
      pipeCalls.push(options);
      await writeFile(options.outputPath, Buffer.from('ffmpeg-out'));
    },
    ensureMagick: async () => {},
    probeMedia: async () => ({ width: 512, height: 512, durationSec: 2 }),
  };
}

test('toimg converte figurinha estática em imagem', async () => {
  const { ctx, whatsapp, registered, sentMedia } = createCtx();
  const ffmpegCalls = [];
  const magickCalls = [];

  await createStickerPlugin(
    createExportDeps({ webp: staticWebp(), ffmpegCalls, magickCalls }),
  ).setup(ctx);

  const event = quotedStickerEvent({ stickerMessage: { mimetype: 'image/webp' } });

  await registered[6].run(
    createCommandCtx({ message: event, whatsapp, reply: async () => {} }),
  );

  assert.equal(magickCalls.length, 0);
  assert.equal(ffmpegCalls.length, 1);
  assert.equal(sentMedia.length, 1);
  assert.equal(sentMedia[0].type, 'image');
  assert.equal(sentMedia[0].buffer.toString(), 'ffmpeg-out');
  assert.equal(sentMedia[0].options.mimetype, 'image/png');
  assert.equal(sentMedia[0].options.quote, event);
});

test('toimg usa o primeiro frame da figurinha animada', async () => {
  const { ctx, whatsapp, registered, sentMedia } = createCtx();
  const ffmpegCalls = [];
  const magickCalls = [];

  await createStickerPlugin(
    createExportDeps({ webp: animatedWebp(), ffmpegCalls, magickCalls }),
  ).setup(ctx);

  const event = quotedStickerEvent({ stickerMessage: { mimetype: 'image/webp' } });

  await registered[6].run(
    createCommandCtx({ message: event, whatsapp, reply: async () => {} }),
  );

  assert.equal(ffmpegCalls.length, 0);
  assert.equal(magickCalls.length, 1);
  assert.ok(magickCalls[0].includes('-coalesce'));
  assert.equal(sentMedia.length, 1);
  assert.equal(sentMedia[0].type, 'image');
  assert.equal(sentMedia[0].buffer.toString(), 'magick-out');
});

test('tomp4 converte figurinha animada em vídeo', async () => {
  const { ctx, whatsapp, registered, sentMedia } = createCtx();
  const pipeCalls = [];

  await createStickerPlugin(
    createExportDeps({ webp: animatedWebp(), pipeCalls }),
  ).setup(ctx);

  const event = quotedStickerEvent({ stickerMessage: { mimetype: 'image/webp' } });

  await registered[7].run(
    createCommandCtx({ message: event, whatsapp, reply: async () => {} }),
  );

  assert.equal(pipeCalls.length, 1);
  assert.equal(pipeCalls[0].width, 512);
  assert.ok(pipeCalls[0].fps > 0);
  assert.equal(sentMedia.length, 1);
  assert.equal(sentMedia[0].type, 'video');
  assert.equal(sentMedia[0].buffer.toString(), 'ffmpeg-out');
  assert.equal(sentMedia[0].options.mimetype, 'video/mp4');
  assert.equal(sentMedia[0].options.quote, event);
});

test('tomp4 inclui o áudio da figurinha animada com som', async () => {
  const { ctx, whatsapp, registered, sentMedia } = createCtx();
  const pipeCalls = [];
  const audio = {
    mimetype: 'audio/ogg; codecs=opus',
    directPath: '/audio',
    mediaKey: new Uint8Array(32),
    seconds: 3,
  };

  await createStickerPlugin(
    createExportDeps({ webp: animatedWebp(), pipeCalls }),
  ).setup(ctx);

  const event = quotedStickerEvent({
    stickerMessage: { mimetype: 'image/webp', audioMessage: audio },
  });

  await registered[7].run(
    createCommandCtx({ message: event, whatsapp, reply: async () => {} }),
  );

  assert.equal(pipeCalls.length, 1);
  assert.ok(String(pipeCalls[0].audioPath).endsWith('audio.ogg'));
  assert.equal(sentMedia.length, 2);
  assert.equal(sentMedia[0].type, 'video');
  assert.equal(sentMedia[1].type, 'audio');
  assert.equal(sentMedia[1].buffer.toString(), 'audio-bytes');
  assert.equal(sentMedia[1].options.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sentMedia[1].options.quote, event);
});

test('tomp4 manda imagem e áudio para figurinha estática com som', async () => {
  const { ctx, whatsapp, registered, sentMedia } = createCtx();
  const audio = {
    mimetype: 'audio/ogg; codecs=opus',
    directPath: '/audio',
    mediaKey: new Uint8Array(32),
    seconds: 3,
  };

  await createStickerPlugin(createExportDeps({ webp: staticWebp() })).setup(ctx);

  const event = quotedStickerEvent({
    stickerMessage: { mimetype: 'image/webp', audioMessage: audio },
  });

  await registered[7].run(
    createCommandCtx({ message: event, whatsapp, reply: async () => {} }),
  );

  assert.equal(sentMedia.length, 2);
  assert.equal(sentMedia[0].type, 'image');
  assert.equal(sentMedia[1].type, 'audio');
  assert.equal(sentMedia[1].buffer.toString(), 'audio-bytes');
  assert.equal(sentMedia[1].options.mimetype, 'audio/ogg; codecs=opus');
});

test('tomp4 avisa quando a figurinha é estática sem áudio', async () => {
  const { ctx, whatsapp, registered, sentMedia } = createCtx();
  const replies = [];

  await createStickerPlugin(createExportDeps({ webp: staticWebp() })).setup(ctx);

  const event = quotedStickerEvent({ stickerMessage: { mimetype: 'image/webp' } });

  await registered[7].run(
    createCommandCtx({ message: event, whatsapp, reply: async (text) => replies.push(text) }),
  );

  assert.equal(sentMedia.length, 0);
  assert.match(replies[0], /estática/);
});

test('toimg sem figurinha pede para responder', async () => {
  const { ctx, whatsapp, registered } = createCtx();
  const replies = [];

  await createStickerPlugin(createExportDeps({ webp: staticWebp() })).setup(ctx);

  await registered[6].run(
    createCommandCtx({
      message: { key: { id: 'x' }, message: { extendedTextMessage: { text: '!toimg' } } },
      whatsapp,
      reply: async (text) => replies.push(text),
    }),
  );

  assert.match(replies[0], /figurinha/);
});

test('ttp gera figurinha estática com o texto', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const magickCalls = [];

  await createStickerPlugin({
    runMagick: async (path, args) => {
      magickCalls.push(args);
      await writeFile(args[args.length - 1], Buffer.from('png'));
    },
    processMedia: async () => ({ webpBuffer: Buffer.from('webp-static') }),
    ensureMagick: async () => {},
    measureText: async () => ({ width: 500, height: 200 }),
    random: () => 0,
  }).setup(ctx);

  const event = { key: { id: 'x' }, message: { conversation: '!ttp Olá mundo' } };

  await registered[8].run(
    createCommandCtx({ message: event, whatsapp, rawArgs: 'Olá mundo' }),
  );

  assert.equal(magickCalls.length, 1);
  assert.ok(magickCalls[0].includes('-annotate'));
  assert.ok(magickCalls[0].includes('Olá mundo'));
  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].buffer.toString(), 'webp-static');
  assert.equal(sentStickers[0].options.isAnimated, false);
  assert.equal(sentStickers[0].options.quote, event);
});

test('ttp sem texto pede o texto', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);

  await registered[8].run(
    createCommandCtx({
      message: { key: { id: 'x' }, message: { conversation: '!ttp' } },
      whatsapp,
      rawArgs: '',
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(sentStickers.length, 0);
  assert.match(replies[0], /ttp <texto>/);
});

test('attp gera figurinha animada com o texto', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const magickCalls = [];
  const ffmpegCalls = [];

  await createStickerPlugin({
    runMagick: async (path, args) => {
      magickCalls.push(args);
      await writeFile(args[args.length - 1], Buffer.from('png'));
    },
    runFfmpeg: async (path, args) => {
      ffmpegCalls.push(args);
      await writeFile(args[args.length - 1], Buffer.from('webp-anim'));
    },
    ensureMagick: async () => {},
    measureText: async () => ({ width: 500, height: 200 }),
    random: () => 0,
  }).setup(ctx);

  const event = { key: { id: 'x' }, message: { conversation: '!attp Olá' } };

  await registered[9].run(
    createCommandCtx({ message: event, whatsapp, rawArgs: 'Olá' }),
  );

  assert.equal(magickCalls.length, 20);
  assert.equal(ffmpegCalls.length, 1);
  assert.ok(ffmpegCalls[0].includes('libwebp_anim'));
  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].buffer.toString(), 'webp-anim');
  assert.equal(sentStickers[0].options.isAnimated, true);
  assert.equal(sentStickers[0].options.quote, event);
});

test('attp sem texto pede o texto', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);

  await registered[9].run(
    createCommandCtx({
      message: { key: { id: 'x' }, message: { conversation: '!attp' } },
      whatsapp,
      rawArgs: '',
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(sentStickers.length, 0);
  assert.match(replies[0], /attp <texto>/);
});

test('wrapStickerText quebra linhas e palavras longas', () => {
  assert.deepEqual(wrapStickerText('uma frase curta'), ['uma frase', 'curta']);
  assert.deepEqual(wrapStickerText('abcdefghijklmnop', 5), [
    'abcde',
    'fghij',
    'klmno',
    'p',
  ]);
});

test('stickerTextPointsize diminui para textos longos', () => {
  assert.ok(stickerTextPointsize(['oi']) > stickerTextPointsize(['linha de catorze']));
  assert.ok(stickerTextPointsize(Array(9).fill('linha de catorze')) < 60);
});

test('parseBratArgs lê o estilo opcional', () => {
  assert.deepEqual(parseBratArgs('the moment'), { style: 'white', text: 'the moment' });
  assert.deepEqual(parseBratArgs('white the moment'), { style: 'white', text: 'the moment' });
  assert.deepEqual(parseBratArgs('branco teste'), { style: 'white', text: 'teste' });
  assert.deepEqual(parseBratArgs('verde teste'), { style: 'green', text: 'teste' });
  assert.deepEqual(parseBratArgs('green teste'), { style: 'green', text: 'teste' });
  assert.deepEqual(parseBratArgs('   '), { style: 'white', text: '' });
});

test('fitBratLayout cresce a fonte até caber', () => {
  const widths = new Map([
    ['a', 100],
    ['b', 100],
  ]);
  const layout = fitBratLayout(['a', 'b'], widths);

  assert.equal(layout.lines.length, 1);
  assert.ok(layout.pointsize > 300);
});

test('buildBratImageArgs usa a cor, justifica e aplica blur', () => {
  const widths100 = new Map([
    ['hello', 100],
    ['world', 200],
  ]);
  const layout = { pointsize: 100, lines: [['hello', 'world']] };
  const args = buildBratImageArgs({
    style: 'white',
    words: ['hello', 'world'],
    widths100,
    layout,
    output: '/tmp/brat.png',
    blur: 7,
  });

  assert.ok(args.includes('xc:#FFFFFF'));
  assert.ok(args.includes('-blur'));
  assert.ok(args.includes('0x7'));
  assert.equal(args.filter((arg) => arg === '-annotate').length, 2);
  assert.ok(args.some((arg) => String(arg).startsWith('+740.0+')));
  assert.ok(args.includes('-trim'));
  assert.ok(args.includes('+repage'));
  assert.ok(args.includes('-extent'));
  assert.ok(args.includes('1000x1000'));
});

test('brat gera figurinha branca por padrão', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const magickCalls = [];

  await createStickerPlugin({
    runMagick: async (path, args) => {
      magickCalls.push(args);
      await writeFile(args[args.length - 1], Buffer.from('png'));
    },
    measureWord: async ({ word }) => word.length * 20,
    processMedia: async () => ({ webpBuffer: Buffer.from('webp-brat') }),
    ensureMagick: async () => {},
  }).setup(ctx);

  const event = { key: { id: 'x' }, message: { conversation: '!brat the moment' } };

  await registered[10].run(
    createCommandCtx({ message: event, whatsapp, rawArgs: 'the moment' }),
  );

  assert.equal(magickCalls.length, 1);
  assert.ok(magickCalls[0].includes('xc:#FFFFFF'));
  assert.ok(magickCalls[0].includes('-blur'));
  assert.equal(sentStickers.length, 1);
  assert.equal(sentStickers[0].buffer.toString(), 'webp-brat');
  assert.equal(sentStickers[0].options.isAnimated, false);
  assert.equal(sentStickers[0].options.quote, event);
});

test('brat green usa fundo verde', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const magickCalls = [];

  await createStickerPlugin({
    runMagick: async (path, args) => {
      magickCalls.push(args);
      await writeFile(args[args.length - 1], Buffer.from('png'));
    },
    measureWord: async ({ word }) => word.length * 20,
    processMedia: async () => ({ webpBuffer: Buffer.from('webp-brat') }),
    ensureMagick: async () => {},
  }).setup(ctx);

  await registered[10].run(
    createCommandCtx({
      message: { key: { id: 'x' }, message: { conversation: '!brat green the moment' } },
      whatsapp,
      rawArgs: 'green the moment',
    }),
  );

  assert.ok(magickCalls[0].includes('xc:#8ACF00'));
  assert.equal(sentStickers.length, 1);
});

test('brat sem texto pede o texto', async () => {
  const { ctx, whatsapp, registered, sentStickers } = createCtx();
  const replies = [];

  await createStickerPlugin().setup(ctx);

  await registered[10].run(
    createCommandCtx({
      message: { key: { id: 'x' }, message: { conversation: '!brat' } },
      whatsapp,
      rawArgs: '',
      reply: async (text) => replies.push(text),
    }),
  );

  assert.equal(sentStickers.length, 0);
  assert.match(replies[0], /brat \[white\|green\]/);
});

test('resolve ffmpeg, ffprobe e magick pelo host', async () => {
  const { ctx } = createCtx();
  const calls = [];

  ctx.binaries = {
    resolve: async (name, options) => {
      calls.push([name, options]);
      return `/bin/${name}`;
    },
  };

  await createStickerPlugin().setup(ctx);

  assert.deepEqual(
    calls.map(([name]) => name),
    ['ffmpeg', 'ffprobe', 'magick'],
  );
  assert.deepEqual(calls[0][1], { configured: 'ffmpeg', download: true });
});

test('withFallbackFont troca todas as fontes ou devolve null', () => {
  assert.deepEqual(withFallbackFont(['-font', 'X', 'label:a', '-font', 'Y']), [
    '-font',
    'DejaVu-Sans-Bold',
    'label:a',
    '-font',
    'DejaVu-Sans-Bold',
  ]);
  assert.equal(withFallbackFont(['-resize', '10x10']), null);
});
