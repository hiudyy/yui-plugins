import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStickerPlugin } from './index.js';
import {
  buildAudioArgs,
  buildAudioStickerMessage,
  buildImageArgs,
  buildVideoArgs,
  extractMedia,
  friendlyError,
  FfmpegMissingError,
  MediaTooLargeError,
  parseEmojis,
  videoPresets,
} from './media.js';
import {
  buildExif,
  firstFrameLength,
  injectExif,
  makeChunk,
  parseExif,
  readChunks,
} from './webp.js';

const CONFIG = Object.freeze({
  cooldownMs: 1000,
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
  maxDurationSec: 10,
  maxStaticBytes: 100000,
  maxAnimatedBytes: 500000,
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
  const rawSends = [];
  const uploads = [];
  const errors = [];
  const whatsapp = {
    async sendSticker(jid, buffer, options) {
      sentStickers.push({ jid, buffer, options });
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
  const ctx = {
    config: { get: (key) => CONFIG[key] },
    commands: { register: (definition) => registered.push(definition) },
    logger: { error: (message) => errors.push(message) },
    whatsapp,
  };

  return { ctx, whatsapp, registered, sentStickers, rawSends, uploads, errors };
}

function createCommandCtx({ message, whatsapp, chatJid = '123@s.whatsapp.net', reply }) {
  return {
    message,
    chat: { jid: chatJid },
    whatsapp,
    reply: reply ?? (async () => {}),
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

test('plugin registra os três comandos e aliases', async () => {
  const { ctx, registered } = createCtx();

  await createStickerPlugin().setup(ctx);

  assert.equal(registered.length, 3);
  assert.deepEqual(registered.map((entry) => entry.name), ['sticker', 'sticker2', 'sticker3']);
  assert.deepEqual(registered[0].aliases, ['s', 'f']);
  assert.deepEqual(registered[1].aliases, ['s2', 'f2']);
  assert.deepEqual(registered[2].aliases, ['s3', 'f3', 'sa', 'saudio']);
  assert.equal(registered[0].menu, 'fig');
  assert.equal(registered[0].cooldownMs, 1000);
  assert.equal(registered[0].scope, 'both');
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
