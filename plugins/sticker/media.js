import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  animationInfo,
  buildSoundStickerMeta,
  firstFrameLength,
  injectExif,
  isAnimatedWebp,
  isWebp,
  parseExif,
  renameExif,
} from './webp.js';

const execFileAsync = promisify(execFile);

const WRAPPER_FIELDS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'deviceSentMessage',
  'groupMentionedMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'audioStickerMessage',
];

const CONTEXT_FIELDS = [
  'extendedTextMessage',
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage',
  'ptvMessage',
];

export class FfmpegMissingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FfmpegMissingError';
  }
}

export class MediaTooLargeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MediaTooLargeError';
  }
}

export class UnsupportedMediaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedMediaError';
  }
}

export class ToolMissingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolMissingError';
  }
}

/** Descends every known envelope and returns the content-bearing message. */
export function unwrapMessage(message) {
  let current = message;

  for (let depth = 0; depth < 8 && current; depth += 1) {
    let inner = null;

    for (const field of WRAPPER_FIELDS) {
      if (current[field]?.message) {
        inner = current[field].message;
        break;
      }
    }

    if (!inner) break;

    current = inner;
  }

  return current;
}

/** Reads contextInfo from the first content submessage that carries it. */
export function getContextInfo(message) {
  const inner = unwrapMessage(message);

  if (!inner) return null;

  for (const field of CONTEXT_FIELDS) {
    const contextInfo = inner[field]?.contextInfo;

    if (contextInfo) return contextInfo;
  }

  return null;
}

function mediaFromInner(inner) {
  if (!inner) return null;

  if (inner.imageMessage) {
    return {
      node: inner.imageMessage,
      kind: 'image',
      mimetype: inner.imageMessage.mimetype || 'image/jpeg',
    };
  }

  if (inner.videoMessage) {
    return {
      node: inner.videoMessage,
      kind: 'video',
      mimetype: inner.videoMessage.mimetype || 'video/mp4',
    };
  }

  if (inner.ptvMessage) {
    return {
      node: inner.ptvMessage,
      kind: 'video',
      mimetype: inner.ptvMessage.mimetype || 'video/mp4',
    };
  }

  if (inner.documentMessage) {
    const mimetype = inner.documentMessage.mimetype || '';

    if (mimetype.startsWith('image/')) {
      return { node: inner.documentMessage, kind: 'image', mimetype };
    }

    if (mimetype.startsWith('video/')) {
      return { node: inner.documentMessage, kind: 'video', mimetype };
    }
  }

  return null;
}

/**
 * Finds the photo/video in the command message itself or in its quoted
 * message. View-once, ephemeral and document-with-caption envelopes are
 * unwrapped before downloading.
 */
export function extractMedia(event) {
  const message = event?.message;

  if (!message) return null;

  const inner = unwrapMessage(message);
  const direct = mediaFromInner(inner);

  if (direct) {
    return { ...direct, source: inner, fromQuote: false };
  }

  const quoted = getContextInfo(message)?.quotedMessage;

  if (!quoted) return null;

  const quotedInner = unwrapMessage(quoted);
  const fromQuote = mediaFromInner(quotedInner);

  if (!fromQuote) return null;

  return { ...fromQuote, source: quotedInner, fromQuote: true };
}

function looksLikeAudio(node) {
  return (
    node &&
    typeof node === 'object' &&
    typeof node.mimetype === 'string' &&
    node.mimetype.startsWith('audio/') &&
    node.directPath &&
    node.mediaKey
  );
}

/** Depth-first search for an audio media node anywhere in the message tree. */
function findAudioNode(root, depth = 0) {
  if (!root || typeof root !== 'object' || depth > 10) return null;
  if (root instanceof Uint8Array) return null;
  if (looksLikeAudio(root)) return root;

  for (const key of Object.keys(root)) {
    const value = root[key];

    if (key === 'audioMessage' && value && typeof value === 'object') {
      if (value.directPath && value.mediaKey) return value;
    }
  }

  for (const key of Object.keys(root)) {
    const value = root[key];

    if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
      const found = findAudioNode(value, depth + 1);

      if (found) return found;
    }
  }

  return null;
}

/** Compact, bytes-free view of a message tree for diagnostics. */
function describeMessage(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (value instanceof Uint8Array) return `<bytes:${value.length}>`;
  if (typeof value !== 'object') return typeof value;
  if (Array.isArray(value)) return `[${value.length}]`;
  if (depth >= 5) return '{…}';

  const out = {};

  for (const key of Object.keys(value)) {
    out[key] = describeMessage(value[key], depth + 1);
  }

  return out;
}

function stickerFromInner(inner) {
  if (!inner) return null;

  if (inner.stickerMessage) {
    // Sound stickers carry the audio either inside the sticker node or as a
    // sibling of it, depending on the client that produced the message.
    const audio =
      inner.stickerMessage.audioMessage ?? inner.audioMessage ?? findAudioNode(inner);

    return {
      node: inner.stickerMessage,
      source: inner,
      audio: audio ?? null,
      sound: Boolean(audio),
    };
  }

  const document = inner.documentMessage;

  if (
    document &&
    (document.mimetype === 'image/webp' || /\.webp$/i.test(document.fileName || ''))
  ) {
    return { node: document, source: inner, audio: null, sound: false };
  }

  return null;
}

/**
 * Finds a sticker in the command message itself or in its quoted message.
 * Sound stickers are detected so the meta commands can refuse them clearly.
 */
export function extractSticker(event) {
  const message = event?.message;

  if (!message) return null;

  const inner = unwrapMessage(message);
  const direct = stickerFromInner(inner);

  if (direct) {
    return { ...direct, fromQuote: false, stanzaId: null };
  }

  const context = getContextInfo(message);
  const quoted = context?.quotedMessage;

  if (!quoted) return null;

  const quotedInner = unwrapMessage(quoted);
  const fromQuote = stickerFromInner(quotedInner);

  if (!fromQuote) return null;

  return {
    ...fromQuote,
    source: quotedInner,
    fromQuote: true,
    stanzaId: typeof context?.stanzaId === 'string' ? context.stanzaId : null,
  };
}

/**
 * Parses `rename autor/pacote` and `rename autor pacote`.
 * Returns null when either part is missing.
 */
export function parseRenameArgs(rawArgs) {
  const text = String(rawArgs ?? '').trim();

  if (text === '') return null;

  let author;
  let pack;

  if (text.includes('/')) {
    const index = text.indexOf('/');
    author = text.slice(0, index).trim();
    pack = text.slice(index + 1).trim();
  } else {
    const parts = text.split(/\s+/);
    author = parts.shift() ?? '';
    pack = parts.join(' ').trim();
  }

  if (author === '' || pack === '') return null;

  return { author: author.slice(0, 128), pack: pack.slice(0, 128) };
}

/** Parses the comma-separated emoji config. */
export function parseEmojis(value) {
  const list = String(value || '🔊')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return list.length > 0 ? list : ['🔊'];
}

let toolsPromise = null;

/** Verifies ffmpeg/ffprobe once; failures are not cached. */
export async function ensureTools({ ffmpegPath, ffprobePath }) {
  if (toolsPromise) return toolsPromise;

  const promise = (async () => {
    try {
      await execFileAsync(ffmpegPath, ['-version'], { timeout: 10_000 });
      await execFileAsync(ffprobePath, ['-version'], { timeout: 10_000 });
    } catch (error) {
      const wrapped = new FfmpegMissingError(
        `ffmpeg/ffprobe indisponível (${error?.code ?? error?.message ?? 'erro'}).`,
      );
      wrapped.cause = error;
      throw wrapped;
    }
  })();

  toolsPromise = promise;
  promise.catch(() => {
    if (toolsPromise === promise) toolsPromise = null;
  });

  return promise;
}

/** Probes streams and duration. */
export async function probeMedia({ file, ffprobePath }) {
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height,pix_fmt',
      '-show_entries',
      'format=duration,format_name',
      '-of',
      'json',
      file,
    ],
    { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
  );

  const info = JSON.parse(stdout || '{}');
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const duration = Number.parseFloat(info.format?.duration ?? '');

  return {
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
    width: Number(video?.width) || 0,
    height: Number(video?.height) || 0,
    pixFmt: video?.pix_fmt || '',
    codec: video?.codec_name || '',
    formatName: info.format?.format_name || '',
  };
}

async function runFfmpeg(ffmpegPath, args, timeoutMs) {
  await execFileAsync(
    ffmpegPath,
    ['-y', '-hide_banner', '-loglevel', 'error', ...args],
    { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
  );
}

let magickPromise = null;

/** Verifies ImageMagick once; failures are not cached. */
export async function ensureMagick({ magickPath }) {
  if (magickPromise) return magickPromise;

  const promise = (async () => {
    try {
      await execFileAsync(magickPath, ['-version'], { timeout: 10_000 });
    } catch (error) {
      const wrapped = new ToolMissingError(
        `ImageMagick indisponível (${error?.code ?? error?.message ?? 'erro'}).`,
      );
      wrapped.cause = error;
      throw wrapped;
    }
  })();

  magickPromise = promise;
  promise.catch(() => {
    if (magickPromise === promise) magickPromise = null;
  });

  return promise;
}

const MAGICK_FALLBACK_FONT = 'DejaVu-Sans-Bold';

/**
 * Replaces every `-font <name>` with the fallback font.
 * Returns null when there is nothing to replace.
 */
export function withFallbackFont(args) {
  const next = [...args];
  let changed = false;

  for (let index = 0; index < next.length - 1; index += 1) {
    if (next[index] === '-font') {
      next[index + 1] = MAGICK_FALLBACK_FONT;
      changed = true;
    }
  }

  return changed ? next : null;
}

/**
 * ImageMagick decodes animated WebP (ffmpeg's webp decoder only reads the
 * first still frame). It is only needed for animated stickers.
 */
export async function runMagick(magickPath, args, timeoutMs = 30_000) {
  const options = { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 };

  try {
    return await execFileAsync(magickPath, args, options);
  } catch (error) {
    const detail = `${error?.stderr ?? ''}${error?.stdout ?? ''}${error?.message ?? ''}`;

    if (!/unable to read font|RenderFreetype|RenderType/.test(detail)) throw error;

    const fallback = withFallbackFont(args);

    if (!fallback) throw error;

    return execFileAsync(magickPath, fallback, options);
  }
}

/**
 * Streams raw RGB frames from ImageMagick into ffmpeg, so the conversion never
 * writes a multi-megabyte frame dump to disk. `audioPath` is optional; when
 * present the audio is muxed into the MP4.
 */
export function pipeFramesToVideo({
  magickPath,
  ffmpegPath,
  webpPath,
  width,
  height,
  fps,
  audioPath,
  outputPath,
  timeoutMs = 60_000,
}) {
  return new Promise((resolve, reject) => {
    const magickArgs = [
      webpPath,
      '-coalesce',
      '-background',
      'white',
      '-alpha',
      'remove',
      '-alpha',
      'off',
      '-depth',
      '8',
      'rgb:-',
    ];
    const ffmpegArgs = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-s',
      `${width}x${height}`,
      '-r',
      String(fps),
      '-i',
      '-',
    ];

    if (audioPath) ffmpegArgs.push('-i', audioPath);

    ffmpegArgs.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');

    if (audioPath) ffmpegArgs.push('-c:a', 'aac', '-b:a', '96k', '-shortest');

    ffmpegArgs.push('-movflags', '+faststart', outputPath);

    const magick = spawn(magickPath, magickArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const ffmpeg = spawn(ffmpegPath, ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });

    let magickErr = '';
    let ffmpegErr = '';
    let settled = false;

    const finish = (error) => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);

      if (error) reject(error);
      else resolve();
    };

    const timer = setTimeout(() => {
      magick.kill('SIGKILL');
      ffmpeg.kill('SIGKILL');
      finish(new Error('Conversão de vídeo excedeu o tempo limite.'));
    }, timeoutMs);

    magick.stderr.on('data', (chunk) => {
      if (magickErr.length < 8192) magickErr += chunk.toString();
    });
    ffmpeg.stderr.on('data', (chunk) => {
      if (ffmpegErr.length < 8192) ffmpegErr += chunk.toString();
    });

    magick.on('error', finish);
    ffmpeg.on('error', finish);

    // A closed pipe on either side is expected when the other process exits.
    magick.stdout.on('error', () => {});
    ffmpeg.stdin.on('error', () => {});

    magick.stdout.pipe(ffmpeg.stdin);

    let magickCode = null;
    let ffmpegCode = null;

    const check = () => {
      if (magickCode === null || ffmpegCode === null) return;

      if (magickCode !== 0) {
        finish(new Error(`ImageMagick falhou (código ${magickCode}): ${magickErr.trim()}`));
      } else if (ffmpegCode !== 0) {
        finish(new Error(`ffmpeg falhou (código ${ffmpegCode}): ${ffmpegErr.trim()}`));
      } else {
        finish();
      }
    };

    magick.on('close', (code) => {
      magickCode = code;
      check();
    });
    ffmpeg.on('close', (code) => {
      ffmpegCode = code;
      check();
    });
  });
}

/** ffmpeg args for a 512×512 static sticker. */
export function buildImageArgs({ input, output, mode, quality }) {
  const filter =
    mode === 'contain'
      ? 'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba'
      : 'scale=512:512:flags=lanczos,format=rgba';

  return [
    '-i',
    input,
    '-vf',
    filter,
    '-c:v',
    'libwebp',
    '-q:v',
    String(quality),
    '-compression_level',
    '6',
    '-pix_fmt',
    'yuva420p',
    output,
  ];
}

/** ffmpeg args for a 512×512 animated sticker. */
export function buildVideoArgs({
  input,
  output,
  mode,
  fps,
  quality,
  compressionLevel = 3,
  durationSec,
  maxDurationSec,
}) {
  const duration = Math.max(0.1, Math.min(durationSec || maxDurationSec, maxDurationSec));
  const filter =
    mode === 'contain'
      ? `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba`
      : `fps=${fps},scale=512:512:flags=lanczos,format=yuv420p`;
  const pixFmt = mode === 'contain' ? 'yuva420p' : 'yuv420p';

  return [
    '-i',
    input,
    '-t',
    duration.toFixed(3),
    '-an',
    '-vf',
    filter,
    '-c:v',
    'libwebp_anim',
    '-loop',
    '0',
    '-q:v',
    String(quality),
    '-compression_level',
    String(compressionLevel),
    '-pix_fmt',
    pixFmt,
    output,
  ];
}

/**
 * Duration-aware presets. Level 6 is far too slow for 10 s videos, so the
 * fast levels (2–3) are used with a quality that already fits the cap.
 */
export function videoPresets({ maxBytes, durationSec }) {
  const duration = durationSec > 0 ? durationSec : 10;
  const sound = maxBytes > 500_000;

  if (sound) {
    if (duration <= 3) {
      return [
        { fps: 15, quality: 65, level: 3 },
        { fps: 12, quality: 50, level: 3 },
        { fps: 10, quality: 40, level: 2 },
        { fps: 8, quality: 30, level: 2 },
        { fps: 6, quality: 25, level: 2 },
      ];
    }

    if (duration <= 6) {
      return [
        { fps: 12, quality: 50, level: 3 },
        { fps: 12, quality: 40, level: 2 },
        { fps: 10, quality: 35, level: 2 },
        { fps: 8, quality: 30, level: 2 },
        { fps: 6, quality: 25, level: 2 },
      ];
    }

    return [
      { fps: 12, quality: 40, level: 2 },
      { fps: 10, quality: 35, level: 2 },
      { fps: 8, quality: 30, level: 2 },
      { fps: 6, quality: 25, level: 2 },
    ];
  }

  if (duration <= 3) {
    return [
      { fps: 15, quality: 55, level: 3 },
      { fps: 12, quality: 40, level: 3 },
      { fps: 10, quality: 30, level: 2 },
      { fps: 8, quality: 25, level: 2 },
      { fps: 6, quality: 20, level: 2 },
    ];
  }

  if (duration <= 6) {
    return [
      { fps: 12, quality: 35, level: 3 },
      { fps: 10, quality: 30, level: 2 },
      { fps: 8, quality: 25, level: 2 },
      { fps: 6, quality: 20, level: 2 },
    ];
  }

  return [
    { fps: 8, quality: 25, level: 3 },
    { fps: 7, quality: 22, level: 2 },
    { fps: 6, quality: 20, level: 2 },
    { fps: 5, quality: 18, level: 1 },
  ];
}

/** ffmpeg args for the Ogg/Opus audio of a sound sticker. */
export function buildAudioArgs({ input, output, bitrate, durationSec, maxDurationSec }) {
  const duration = Math.max(0.1, Math.min(durationSec || maxDurationSec, maxDurationSec));

  return [
    '-i',
    input,
    '-t',
    duration.toFixed(3),
    '-vn',
    '-map',
    '0:a:0',
    '-ar',
    '48000',
    '-ac',
    '1',
    '-c:a',
    'libopus',
    '-b:a',
    bitrate,
    '-vbr',
    'on',
    '-f',
    'ogg',
    output,
  ];
}

async function encodeImage({ input, output, mode, maxBytes, ffmpegPath }) {
  const qualities = [80, 65, 50, 35, 20, 10];

  for (const quality of qualities) {
    await runFfmpeg(
      ffmpegPath,
      buildImageArgs({ input, output, mode, quality }),
      15_000,
    );

    const buffer = await readFile(output);

    if (buffer.length <= maxBytes) {
      return { buffer, isAnimated: false };
    }
  }

  const last = await readFile(output);

  throw new MediaTooLargeError(
    `Figurinha estática muito grande (${last.length} bytes; limite ${maxBytes}).`,
  );
}

async function encodeVideo({
  input,
  output,
  mode,
  maxBytes,
  durationSec,
  maxDurationSec,
  ffmpegPath,
}) {
  const presets = videoPresets({ maxBytes, durationSec });

  for (const preset of presets) {
    await runFfmpeg(
      ffmpegPath,
      buildVideoArgs({
        input,
        output,
        mode,
        fps: preset.fps,
        quality: preset.quality,
        compressionLevel: preset.level,
        durationSec,
        maxDurationSec,
      }),
      20_000,
    );

    const buffer = await readFile(output);

    if (buffer.length <= maxBytes) {
      return { buffer, isAnimated: true };
    }
  }

  const last = await readFile(output);

  throw new MediaTooLargeError(
    `Figurinha animada muito grande (${last.length} bytes; limite ${maxBytes}).`,
  );
}

async function encodeAudio({ input, output, maxBytes, durationSec, maxDurationSec, ffmpegPath }) {
  const bitrates = ['32k', '24k', '16k', '12k'];

  for (const bitrate of bitrates) {
    await runFfmpeg(
      ffmpegPath,
      buildAudioArgs({ input, output, bitrate, durationSec, maxDurationSec }),
      15_000,
    );

    const buffer = await readFile(output);

    if (buffer.length <= maxBytes) {
      return { buffer };
    }
  }

  const last = await readFile(output);

  throw new MediaTooLargeError(
    `Áudio muito grande (${last.length} bytes; limite ${maxBytes}).`,
  );
}

/**
 * Converts a downloaded file into a 512×512 WebP and, for sound stickers,
 * a 48 kHz mono Ogg/Opus clip.
 */
export async function processMedia({
  inputPath,
  kind,
  mode,
  withAudio,
  config,
  workDir,
}) {
  await ensureTools({
    ffmpegPath: config.ffmpegPath,
    ffprobePath: config.ffprobePath,
  });

  const probe = await probeMedia({
    file: inputPath,
    ffprobePath: config.ffprobePath,
  });
  const isVideo = kind === 'video';
  const sound = withAudio && isVideo && probe.hasAudio;
  const webpPath = join(workDir, 'sticker.webp');
  const audioPath = join(workDir, 'audio.ogg');

  if (!isVideo) {
    const webp = await encodeImage({
      input: inputPath,
      output: webpPath,
      mode,
      maxBytes: config.maxStaticBytes,
      ffmpegPath: config.ffmpegPath,
    });

    return {
      webpBuffer: webp.buffer,
      audioBuffer: null,
      audioSeconds: 0,
      isAnimated: false,
      firstFrameLength: null,
    };
  }

  const webpCap = sound
    ? Math.max(100_000, config.maxSoundBytes - 4096)
    : config.maxAnimatedBytes;
  const webpPromise = encodeVideo({
    input: inputPath,
    output: webpPath,
    mode,
    maxBytes: webpCap,
    durationSec: probe.durationSec,
    maxDurationSec: config.maxDurationSec,
    ffmpegPath: config.ffmpegPath,
  });
  const audioPromise = sound
    ? encodeAudio({
        input: inputPath,
        output: audioPath,
        maxBytes: config.maxSoundBytes,
        durationSec: probe.durationSec,
        maxDurationSec: config.maxDurationSec,
        ffmpegPath: config.ffmpegPath,
      })
    : null;

  const [webp, audio] = await Promise.all([webpPromise, audioPromise]);

  if (!sound) {
    return {
      webpBuffer: webp.buffer,
      audioBuffer: null,
      audioSeconds: 0,
      isAnimated: true,
      firstFrameLength: firstFrameLength(webp.buffer),
    };
  }

  const soundSha256 = createHash('sha256').update(audio.buffer).digest('base64');
  const meta = buildSoundStickerMeta({
    packName: config.packName,
    publisher: config.publisher,
    emojis: parseEmojis(config.emojis),
    soundSha256,
  });
  const durationMs = Math.round((probe.durationSec || config.maxDurationSec) * 1000);
  const withExif = injectExif(webp.buffer, meta, {
    forceAnimatedDurationMs: webp.isAnimated ? 0 : durationMs,
  });

  if (withExif.length > config.maxSoundBytes) {
    throw new MediaTooLargeError(
      `Figurinha com áudio muito grande (${withExif.length} bytes; limite ${config.maxSoundBytes}).`,
    );
  }

  return {
    webpBuffer: withExif,
    audioBuffer: audio.buffer,
    audioSeconds: Math.max(1, Math.round(probe.durationSec || 1)),
    isAnimated: true,
    firstFrameLength: firstFrameLength(withExif),
  };
}

/** Streams the media to a temp file when possible, buffering as a fallback. */
export async function downloadMediaToFile({ whatsapp, source, dest, maxBytes }) {
  const raw = whatsapp?.raw;

  if (typeof raw?.message?.downloadToFile === 'function') {
    await raw.message.downloadToFile(source, dest, { maxBytes });
  } else {
    const bytes = await whatsapp.downloadMedia(source, { maxBytes });
    await writeFile(dest, bytes);
  }

  // `downloadToFile` streams and ignores `maxBytes`, so enforce the cap here.
  const size = (await stat(dest)).size;

  if (maxBytes > 0 && size > maxBytes) {
    throw new MediaTooLargeError(
      `Mídia muito grande (${size} bytes; limite ${maxBytes}).`,
    );
  }
}

/** Builds the native WhatsApp sound-sticker protobuf. */
export function buildAudioStickerMessage({
  stickerUpload,
  audioUpload,
  audioSeconds,
  emojis,
}) {
  const audioMessage = {
    url: audioUpload.url,
    directPath: audioUpload.directPath,
    mediaKey: audioUpload.mediaKey,
    fileSha256: audioUpload.fileSha256,
    fileEncSha256: audioUpload.fileEncSha256,
    fileLength: audioUpload.fileLength,
    mediaKeyTimestamp: audioUpload.mediaKeyTimestamp,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: false,
    seconds: Math.max(1, Math.round(audioSeconds || 1)),
  };

  if (audioUpload.streamingSidecar) {
    audioMessage.streamingSidecar = audioUpload.streamingSidecar;
  }

  const stickerMessage = {
    url: stickerUpload.url,
    directPath: stickerUpload.directPath,
    mediaKey: stickerUpload.mediaKey,
    fileSha256: stickerUpload.fileSha256,
    fileEncSha256: stickerUpload.fileEncSha256,
    fileLength: stickerUpload.fileLength,
    mediaKeyTimestamp: stickerUpload.mediaKeyTimestamp,
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    isAnimated: true,
    stickerSentTs: Date.now(),
    premium: 0,
    emojis,
    audioMessage,
  };

  if (stickerUpload.firstFrameLength) {
    stickerMessage.firstFrameLength = stickerUpload.firstFrameLength;
  }

  if (stickerUpload.firstFrameSidecar) {
    stickerMessage.firstFrameSidecar = stickerUpload.firstFrameSidecar;
  }

  return { audioStickerMessage: { message: { stickerMessage } } };
}

/** Uploads both media parts and sends one native sound sticker. */
export async function sendSoundSticker({ whatsapp, chatJid, message, config, result }) {
  const raw = whatsapp?.raw;

  if (typeof raw?.message?.upload !== 'function' || typeof raw?.message?.send !== 'function') {
    throw new UnsupportedMediaError('Envio de figurinha com áudio indisponível neste host.');
  }

  const frameLength = result.firstFrameLength ?? firstFrameLength(result.webpBuffer);
  const stickerUpload = await raw.message.upload(result.webpBuffer, {
    type: 'sticker',
    mimetype: 'image/webp',
    ...(frameLength ? { firstFrameLength: frameLength } : {}),
  });
  const audioUpload = await raw.message.upload(result.audioBuffer, {
    type: 'audio',
    mimetype: 'audio/ogg; codecs=opus',
  });
  const rawMessage = buildAudioStickerMessage({
    stickerUpload,
    audioUpload,
    audioSeconds: result.audioSeconds,
    emojis: parseEmojis(config.emojis).join(''),
  });

  await raw.message.send(chatJid, rawMessage, { quote: message });
}

/** Applies a new pack name/author to a sticker WebP. */
export function applyStickerMeta(buffer, { author, pack, config, soundSha256 }) {
  if (!isWebp(buffer)) {
    throw new UnsupportedMediaError('Isso não é uma figurinha WebP.');
  }

  const animated = isAnimatedWebp(buffer);
  const out = renameExif(buffer, {
    packName: pack,
    publisher: author,
    emojis: parseEmojis(config.emojis),
    soundSha256,
  });

  // Renaming only swaps the EXIF; the media bytes stay untouched. We skip the
  // sticker size cap here on purpose: the input was already a valid sticker
  // (WhatsApp delivered it), and the cap exists only to bound creation.
  return { buffer: out, isAnimated: animated };
}

/** Recovers the audio of a quoted sound sticker from its cached original. */
export function recoverStickerAudio(sticker, resolveOriginal) {
  if (!sticker || sticker.audio) return sticker;

  const original = sticker.stanzaId ? resolveOriginal?.(sticker.stanzaId) : null;

  if (!original) return sticker;

  const full = extractSticker(original);

  if (!full?.audio) return sticker;

  return { ...sticker, audio: full.audio, sound: true };
}

/** Handler for `rename` and `take`: downloads the sticker and re-sends it. */
export function createMetaHandler({ config, deps = {}, resolveOriginal } = {}) {
  const download = deps.downloadMediaToFile ?? downloadMediaToFile;
  const apply = deps.applyStickerMeta ?? applyStickerMeta;
  const sendSound = deps.sendSoundSticker ?? sendSoundSticker;
  const frameLength = deps.firstFrameLength ?? firstFrameLength;

  async function handleSound(commandCtx, sticker, { author, pack }, workDir) {
    const stickerPath = join(workDir, 'input.webp');
    const audioPath = join(workDir, 'audio.ogg');

    await download({
      whatsapp: commandCtx.whatsapp,
      source: sticker.source,
      dest: stickerPath,
      maxBytes: config.maxMediaBytes,
    });

    await download({
      whatsapp: commandCtx.whatsapp,
      source: { audioMessage: sticker.audio },
      dest: audioPath,
      maxBytes: config.maxMediaBytes,
    });

    const audioBuffer = await readFile(audioPath);
    const soundSha256 = createHash('sha256').update(audioBuffer).digest('base64');
    const result = apply(await readFile(stickerPath), {
      author,
      pack,
      config,
      soundSha256,
    });

    await sendSound({
      whatsapp: commandCtx.whatsapp,
      chatJid: commandCtx.chat.jid,
      message: commandCtx.message,
      config,
      result: {
        webpBuffer: result.buffer,
        audioBuffer,
        audioSeconds: Number(sticker.audio?.seconds) || 0,
        firstFrameLength: frameLength(result.buffer) ?? undefined,
      },
    });
  }

  return async function handle(commandCtx, { author, pack }) {
    let sticker = extractSticker(commandCtx.message);

    sticker = recoverStickerAudio(sticker, resolveOriginal);

    commandCtx.logger?.debug?.(
      `[sticker] meta som=${sticker?.sound === true} estrutura=${JSON.stringify(
        describeMessage(commandCtx.message?.message),
      )}`,
    );

    if (!sticker) {
      await commandCtx.reply('⚠️ Responda a uma figurinha com o comando.');
      return;
    }

    if (sticker.sound && !sticker.audio) {
      await commandCtx.reply('⚠️ Não consegui ler o áudio dessa figurinha.');
      return;
    }

    const workDir = await mkdtemp(join(tmpdir(), 'yui-sticker-'));

    try {
      if (sticker.sound) {
        await handleSound(commandCtx, sticker, { author, pack }, workDir);
        return;
      }

      const inputPath = join(workDir, 'input.webp');

      await download({
        whatsapp: commandCtx.whatsapp,
        source: sticker.source,
        dest: inputPath,
        maxBytes: config.maxMediaBytes,
      });

      const result = apply(await readFile(inputPath), { author, pack, config });

      await commandCtx.whatsapp.sendSticker(commandCtx.chat.jid, result.buffer, {
        quote: commandCtx.message,
        isAnimated: result.isAnimated === true,
      });
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/**
 * Handler for `toimg` and `tomp4`. `toimg` renders the first frame as PNG;
 * `tomp4` renders animated stickers as MP4 (with audio when present). ffmpeg
 * cannot decode animated WebP, so ImageMagick is used for that case. A static
 * sound sticker is sent as an image plus its audio, since a still video cannot
 * carry the sound.
 */
export function createExportHandler({ config, deps = {}, resolveOriginal } = {}) {
  const download = deps.downloadMediaToFile ?? downloadMediaToFile;
  const ffmpeg = deps.runFfmpeg ?? runFfmpeg;
  const magick = deps.runMagick ?? runMagick;
  const pipeFrames = deps.pipeFramesToVideo ?? pipeFramesToVideo;
  const probe = deps.probeMedia ?? probeMedia;
  const ensureImageTools = deps.ensureMagick ?? ensureMagick;

  async function downloadSticker(commandCtx, sticker, dest) {
    await download({
      whatsapp: commandCtx.whatsapp,
      source: sticker.source,
      dest,
      maxBytes: config.maxMediaBytes,
    });
  }

  async function downloadAudio(commandCtx, audio, dest) {
    await download({
      whatsapp: commandCtx.whatsapp,
      source: { audioMessage: audio },
      dest,
      maxBytes: config.maxMediaBytes,
    });
  }

  async function sendFirstFrameImage(commandCtx, { webpPath, pngPath, needsMagick }) {
    if (needsMagick) {
      await ensureImageTools({ magickPath: config.magickPath });
      // Coalesce first so a partial first frame is composited onto the canvas.
      await magick(
        config.magickPath,
        [webpPath, '-coalesce', '-delete', '1--1', pngPath],
        20_000,
      );
    } else {
      await ffmpeg(
        config.ffmpegPath,
        ['-i', webpPath, '-frames:v', '1', '-c:v', 'png', pngPath],
        15_000,
      );
    }

    const png = await readFile(pngPath);
    const info = await probe({ file: pngPath, ffprobePath: config.ffprobePath });

    await commandCtx.whatsapp.sendImage(commandCtx.chat.jid, png, {
      mimetype: 'image/png',
      width: info.width || 512,
      height: info.height || 512,
      quote: commandCtx.message,
    });
  }

  async function sendAudio(commandCtx, { audio, audioPath, workDir }) {
    const path = audioPath ?? join(workDir, 'audio.ogg');

    if (!audioPath) await downloadAudio(commandCtx, audio, path);

    const buffer = await readFile(path);

    await commandCtx.whatsapp.sendAudio(commandCtx.chat.jid, buffer, {
      mimetype: 'audio/ogg; codecs=opus',
      ptt: false,
      seconds: Math.max(1, Math.round(Number(audio?.seconds) || 0)),
      quote: commandCtx.message,
    });
  }

  async function sendVideo(commandCtx, { webpPath, animation, audioPath, workDir }) {
    await ensureImageTools({ magickPath: config.magickPath });

    const width = animation?.width || 512;
    const height = animation?.height || 512;
    const fps = animation?.fps > 0 ? animation.fps : 15;
    const mp4Path = join(workDir, 'out.mp4');

    // Stream coalesced frames from ImageMagick straight into ffmpeg. This keeps
    // every original frame (no lossy GIF step) and avoids a large temp file.
    await pipeFrames({
      magickPath: config.magickPath,
      ffmpegPath: config.ffmpegPath,
      webpPath,
      width,
      height,
      fps,
      audioPath,
      outputPath: mp4Path,
    });

    const mp4 = await readFile(mp4Path);
    const info = await probe({ file: mp4Path, ffprobePath: config.ffprobePath });

    await commandCtx.whatsapp.sendVideo(commandCtx.chat.jid, mp4, {
      mimetype: 'video/mp4',
      width: info.width || width,
      height: info.height || height,
      seconds: Math.max(1, Math.round(info.durationSec || 0)),
      quote: commandCtx.message,
    });
  }

  return async function handle(commandCtx, target) {
    let sticker = extractSticker(commandCtx.message);

    sticker = recoverStickerAudio(sticker, resolveOriginal);

    if (!sticker) {
      await commandCtx.reply('⚠️ Responda a uma figurinha com o comando.');
      return;
    }

    const workDir = await mkdtemp(join(tmpdir(), 'yui-sticker-'));

    try {
      const webpPath = join(workDir, 'input.webp');

      await downloadSticker(commandCtx, sticker, webpPath);

      const webp = await readFile(webpPath);
      const animation = animationInfo(webp);
      const animated = animation !== null;

      commandCtx.logger?.debug?.(
        `[sticker] export ${target}: animado=${animated} som=${Boolean(sticker.audio)}`,
      );

      if (target === 'img') {
        await sendFirstFrameImage(commandCtx, {
          webpPath,
          pngPath: join(workDir, 'out.png'),
          needsMagick: animated,
        });
        return;
      }

      if (!animated) {
        if (!sticker.audio) {
          await commandCtx.reply(
            '⚠️ Essa figurinha é estática e não tem áudio. Use toimg para virar imagem.',
          );
          return;
        }

        // Static sound sticker: send both the image and the audio.
        await sendFirstFrameImage(commandCtx, {
          webpPath,
          pngPath: join(workDir, 'out.png'),
          needsMagick: false,
        });
        await sendAudio(commandCtx, { audio: sticker.audio, workDir });
        return;
      }

      const audioPath = sticker.audio ? join(workDir, 'audio.ogg') : null;

      if (audioPath) await downloadAudio(commandCtx, sticker.audio, audioPath);

      // The video already carries the audio, but the audio is also sent on its
      // own so it can be saved or forwarded independently.
      await sendVideo(commandCtx, { webpPath, animation, audioPath, workDir });

      if (audioPath) {
        await sendAudio(commandCtx, { audio: sticker.audio, audioPath, workDir });
      }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/**
 * Handler for `rgtake`: reads the replied sticker's EXIF so the identity can
 * be saved for `take`. Returns a result object instead of replying.
 */
export function createTakeSaveHandler({ config, deps = {} }) {
  const download = deps.downloadMediaToFile ?? downloadMediaToFile;
  const readMeta = deps.readStickerMeta ?? (async (file) => parseExif(await readFile(file)));

  return async function save(commandCtx) {
    const sticker = extractSticker(commandCtx.message);

    if (!sticker) return { ok: false, reason: 'no-sticker' };

    const workDir = await mkdtemp(join(tmpdir(), 'yui-sticker-'));

    try {
      const inputPath = join(workDir, 'input.webp');

      await download({
        whatsapp: commandCtx.whatsapp,
        source: sticker.source,
        dest: inputPath,
        maxBytes: config.maxMediaBytes,
      });

      const meta = await readMeta(inputPath);
      const author = meta?.['sticker-pack-publisher'];
      const pack = meta?.['sticker-pack-name'];

      if (!author || !pack) return { ok: false, reason: 'no-exif' };

      return {
        ok: true,
        author: String(author).slice(0, 128),
        pack: String(pack).slice(0, 128),
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/** Creates the command handler. Dependencies are injectable for tests. */
export function createStickerHandler({ config, deps = {} }) {
  const download = deps.downloadMediaToFile ?? downloadMediaToFile;
  const process = deps.processMedia ?? processMedia;
  const sendSound = deps.sendSoundSticker ?? sendSoundSticker;

  return async function handle(commandCtx, mode) {
    const media = extractMedia(commandCtx.message);

    if (!media) {
      await commandCtx.reply(
        '⚠️ Envie ou responda a uma foto/vídeo com o comando.',
      );
      return;
    }

    const workDir = await mkdtemp(join(tmpdir(), 'yui-sticker-'));

    try {
      const inputPath = join(workDir, 'input.bin');

      await download({
        whatsapp: commandCtx.whatsapp,
        source: media.source,
        dest: inputPath,
        maxBytes: config.maxMediaBytes,
      });

      const result = await process({
        inputPath,
        kind: media.kind,
        mode: mode === 'contain' ? 'contain' : 'stretch',
        withAudio: mode === 'sound',
        config,
        workDir,
      });

      if (mode === 'sound' && result.audioBuffer) {
        await sendSound({
          whatsapp: commandCtx.whatsapp,
          chatJid: commandCtx.chat.jid,
          message: commandCtx.message,
          config,
          result,
        });
        return;
      }

      await commandCtx.whatsapp.sendSticker(
        commandCtx.chat.jid,
        result.webpBuffer,
        {
          quote: commandCtx.message,
          isAnimated: result.isAnimated === true,
        },
      );
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

const TEXT_BACKGROUNDS = Object.freeze([
  '#1b5e20',
  '#0d47a1',
  '#4a148c',
  '#b71c1c',
  '#006064',
  '#e65100',
  '#263238',
  '#3e2723',
  '#880e4f',
  '#1a237e',
]);

const TEXT_COLORS = Object.freeze([
  '#ffffff',
  '#ffeb3b',
  '#ff4081',
  '#00e5ff',
  '#76ff03',
  '#ff9100',
  '#e040fb',
  '#40c4ff',
  '#ff5252',
  '#b2ff59',
]);

const TEXT_FONTS = Object.freeze([
  'DejaVu-Sans-Bold',
  'DejaVu-Sans-Condensed-Bold',
  'DejaVu-Serif-Bold',
  'Lato-Bold',
  'Lato-Black',
  'Liberation-Sans-Bold',
  'Liberation-Sans-Narrow-Bold',
  'Noto-Sans-Bold',
  'Ubuntu-Bold',
]);

const TEXT_MAX_CHARS = 120;
const TEXT_LINE_CHARS = 14;
const ATTP_FRAMES = 20;
const ATTP_FPS = 10;

function pickRandom(list, random) {
  const index = Math.floor(random() * list.length);

  return list[Math.min(Math.max(index, 0), list.length - 1)];
}

/** Wraps text into short lines and breaks words longer than the limit. */
export function wrapStickerText(text, maxChars = TEXT_LINE_CHARS) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;

    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    if (current) lines.push(current);

    let rest = word;

    while (rest.length > maxChars) {
      lines.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }

    current = rest;
  }

  if (current) lines.push(current);

  return lines;
}

/** Picks a font size that keeps every line inside the 512×512 canvas. */
export function stickerTextPointsize(lines, measured = {}) {
  const longest = Math.max(1, ...lines.map((line) => line.length));
  const width100 = measured.width > 0 ? measured.width : longest * 58;
  const height100 = measured.height > 0 ? measured.height : Math.max(1, lines.length) * 125;
  const byWidth = Math.floor((100 * 430) / width100);
  const byHeight = Math.floor((100 * 430) / height100);

  return Math.max(24, Math.min(130, byWidth, byHeight));
}

/** Measures the rendered text at 100pt so the final size never overflows. */
async function measureStickerText({ magickPath, font, annotation, magick }) {
  const { stdout } = await magick(
    magickPath,
    [
      '-font',
      font,
      '-pointsize',
      '100',
      `label:${annotation}`,
      '-format',
      '%w %h',
      'info:',
    ],
    10_000,
  );
  const [width, height] = String(stdout ?? '')
    .trim()
    .split(/\s+/)
    .map(Number);

  return {
    width: Number.isFinite(width) && width > 0 ? width : 0,
    height: Number.isFinite(height) && height > 0 ? height : 0,
  };
}

/** Escapes the characters `-annotate` treats as escapes. */
function escapeAnnotate(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '%%')
    .replace(/@/g, '\\@');
}

/** Builds the ImageMagick args for one text frame. */
export function buildTextFrameArgs({
  background,
  color,
  font,
  pointsize,
  annotation,
  output,
}) {
  return [
    '-size',
    '512x512',
    `xc:${background}`,
    '-font',
    font,
    '-pointsize',
    String(pointsize),
    '-fill',
    color,
    '-stroke',
    '#000000',
    '-strokewidth',
    String(Math.max(2, Math.round(pointsize / 14))),
    '-gravity',
    'center',
    '-annotate',
    '+0+0',
    annotation,
    '-depth',
    '8',
    '-strip',
    output,
  ];
}

/**
 * Creates the `ttp` (static) and `attp` (animated) text sticker handlers.
 * Text is rendered locally with ImageMagick, so no external service is used;
 * `attp` cycles the text color across frames.
 */
export function createTextStickerHandler({ config, deps = {} } = {}) {
  const magick = deps.runMagick ?? runMagick;
  const ffmpeg = deps.runFfmpeg ?? runFfmpeg;
  const process = deps.processMedia ?? processMedia;
  const ensureImageTools = deps.ensureMagick ?? ensureMagick;
  const random = deps.random ?? Math.random;
  const measure = deps.measureText ?? ((options) => measureStickerText({ ...options, magick }));

  return async function handle(commandCtx, { text, animated }) {
    const raw = String(text ?? '').trim();
    const command = animated ? 'attp' : 'ttp';

    if (!raw) {
      await commandCtx.reply(`⚠️ Use: ${command} <texto> (ex.: ${command} Olá mundo).`);
      return;
    }

    if (raw.length > TEXT_MAX_CHARS) {
      await commandCtx.reply(`⚠️ Texto muito longo. Use até ${TEXT_MAX_CHARS} caracteres.`);
      return;
    }

    const workDir = await mkdtemp(join(tmpdir(), 'yui-sticker-text-'));

    try {
      await ensureImageTools({ magickPath: config.magickPath });

      const lines = wrapStickerText(raw);
      const annotation = lines.map(escapeAnnotate).join('\\n');
      const background = pickRandom(TEXT_BACKGROUNDS, random);
      const font = pickRandom(TEXT_FONTS, random);
      const start = Math.floor(random() * TEXT_COLORS.length);
      const measured = await measure({
        magickPath: config.magickPath,
        font,
        annotation,
      });
      const pointsize = stickerTextPointsize(lines, measured);

      if (!animated) {
        const pngPath = join(workDir, 'frame_000.png');

        await magick(
          config.magickPath,
          buildTextFrameArgs({
            background,
            color: TEXT_COLORS[start],
            font,
            pointsize,
            annotation,
            output: pngPath,
          }),
          15_000,
        );

        const result = await process({
          inputPath: pngPath,
          kind: 'image',
          mode: 'stretch',
          withAudio: false,
          config,
          workDir,
        });

        await commandCtx.whatsapp.sendSticker(commandCtx.chat.jid, result.webpBuffer, {
          quote: commandCtx.message,
          isAnimated: false,
        });
        return;
      }

      for (let i = 0; i < ATTP_FRAMES; i += 1) {
        const pngPath = join(workDir, `frame_${String(i).padStart(3, '0')}.png`);

        await magick(
          config.magickPath,
          buildTextFrameArgs({
            background,
            color: TEXT_COLORS[(start + i) % TEXT_COLORS.length],
            font,
            pointsize,
            annotation,
            output: pngPath,
          }),
          15_000,
        );
      }

      const webpPath = join(workDir, 'out.webp');

      await ffmpeg(
        config.ffmpegPath,
        [
          '-framerate',
          String(ATTP_FPS),
          '-i',
          join(workDir, 'frame_%03d.png'),
          '-c:v',
          'libwebp_anim',
          '-lossless',
          '0',
          '-compression_level',
          '6',
          '-q:v',
          '50',
          '-loop',
          '0',
          '-preset',
          'picture',
          '-an',
          '-vsync',
          '0',
          webpPath,
        ],
        20_000,
      );

      const buffer = await readFile(webpPath);

      if (buffer.length > config.maxAnimatedBytes) {
        throw new MediaTooLargeError(
          `Figurinha animada muito grande (${buffer.length} bytes; limite ${config.maxAnimatedBytes}).`,
        );
      }

      await commandCtx.whatsapp.sendSticker(commandCtx.chat.jid, buffer, {
        quote: commandCtx.message,
        isAnimated: true,
      });
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

const BRAT_FONT = 'Liberation-Sans-Narrow-Bold';
const BRAT_SIZE = 1000;
const BRAT_TARGET_WIDTH = 880;
const BRAT_MARGIN = (BRAT_SIZE - BRAT_TARGET_WIDTH) / 2;
const BRAT_SPACE_WIDTH_100 = 21;
const BRAT_LINE_HEIGHT = 1.2;
const BRAT_MAX_HEIGHT = BRAT_SIZE * 0.9;
const BRAT_MAX_CHARS = 200;
const BRAT_BLUR = 7;
const BRAT_BACKGROUNDS = Object.freeze({
  green: '#8ACF00',
  white: '#FFFFFF',
});

/** Parses `brat [white|green] <texto>`, defaulting to the white style. */
export function parseBratArgs(rawArgs) {
  const parts = String(rawArgs ?? '').trim().split(/\s+/).filter(Boolean);
  let style = 'white';

  if (parts.length > 0) {
    const first = parts[0].toLowerCase();

    if (first === 'white' || first === 'branco') {
      style = 'white';
      parts.shift();
    } else if (first === 'green' || first === 'verde') {
      style = 'green';
      parts.shift();
    }
  }

  return { style, text: parts.join(' ') };
}

function wrapBratWords(words, widths100, pointsize, options = {}) {
  const targetWidth = options.targetWidth ?? BRAT_TARGET_WIDTH;
  const spaceWidth100 = options.spaceWidth100 ?? BRAT_SPACE_WIDTH_100;
  const scale = pointsize / 100;
  const lines = [];
  let current = [];
  let currentWidth = 0;

  for (const word of words) {
    const width = (widths100.get(word) ?? 0) * scale;

    if (width > targetWidth) return null;

    if (current.length === 0) {
      current = [word];
      currentWidth = width;
      continue;
    }

    const space = spaceWidth100 * scale;

    if (currentWidth + space + width <= targetWidth) {
      current.push(word);
      currentWidth += space + width;
    } else {
      lines.push(current);
      current = [word];
      currentWidth = width;
    }
  }

  lines.push(current);

  return lines;
}

/**
 * Finds the largest font size whose wrapped block still fits the canvas,
 * matching the reference brat generator (width 880, height 90%).
 */
export function fitBratLayout(words, widths100, options = {}) {
  const maxHeight = options.maxHeight ?? BRAT_MAX_HEIGHT;
  const maxPointsize = options.maxPointsize ?? 700;
  let lo = 8;
  let hi = maxPointsize;
  let best = null;

  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2;
    const lines = wrapBratWords(words, widths100, mid, options);
    const height = lines ? lines.length * mid * BRAT_LINE_HEIGHT : Infinity;

    if (lines && height <= maxHeight) {
      best = { pointsize: mid, lines };
      lo = mid;
    } else {
      hi = mid;
    }
  }

  if (best) return best;

  const pointsize = 8;
  const lines = wrapBratWords(words, widths100, pointsize, options) ?? [words];

  return { pointsize, lines };
}

/** Builds the ImageMagick args for a 1000×1000 brat image. */
export function buildBratImageArgs({
  style,
  words,
  widths100,
  layout,
  output,
  blur = BRAT_BLUR,
}) {
  const background = BRAT_BACKGROUNDS[style] ?? BRAT_BACKGROUNDS.green;
  const { pointsize, lines } = layout;
  const scale = pointsize / 100;
  const widths = new Map(words.map((word) => [word, (widths100.get(word) ?? 0) * scale]));
  const lineHeight = pointsize * BRAT_LINE_HEIGHT;
  const totalHeight = lines.length * lineHeight;
  // `-annotate` positions the top of the text box, not the baseline; the block
  // is trimmed and re-centered afterwards, so only a safe start is needed here.
  const startY = (BRAT_SIZE - totalHeight) / 2;
  const args = [
    '-size',
    `${BRAT_SIZE}x${BRAT_SIZE}`,
    `xc:${background}`,
    '-font',
    BRAT_FONT,
    '-pointsize',
    String(pointsize),
    '-fill',
    '#000000',
    '-stroke',
    'none',
    '-gravity',
    'NorthWest',
  ];

  lines.forEach((line, index) => {
    const y = startY + index * lineHeight;

    if (line.length === 1) {
      const x = (BRAT_SIZE - widths.get(line[0])) / 2;

      args.push('-annotate', `+${x.toFixed(1)}+${y.toFixed(1)}`, escapeAnnotate(line[0]));
      return;
    }

    const sum = line.reduce((total, word) => total + widths.get(word), 0);
    const gap = (BRAT_TARGET_WIDTH - sum) / (line.length - 1);
    let x = BRAT_MARGIN;

    for (const word of line) {
      args.push('-annotate', `+${x.toFixed(1)}+${y.toFixed(1)}`, escapeAnnotate(word));
      x += widths.get(word) + gap;
    }
  });

  args.push(
    '-trim',
    '+repage',
    '-background',
    background,
    '-gravity',
    'center',
    '-extent',
    `${BRAT_SIZE}x${BRAT_SIZE}`,
  );

  if (blur > 0) args.push('-blur', `0x${blur}`);

  args.push('-depth', '8', '-strip', output);

  return args;
}

/**
 * Creates the `brat` handler. Text is lowercased and rendered on a 1000×1000
 * canvas with the classic brat typography (narrow bold, justified lines) and a
 * Gaussian blur, then converted to a 512×512 sticker.
 */
export function createBratHandler({ config, deps = {} } = {}) {
  const magick = deps.runMagick ?? runMagick;
  const process = deps.processMedia ?? processMedia;
  const ensureImageTools = deps.ensureMagick ?? ensureMagick;
  const measureWord =
    deps.measureWord ??
    (async ({ magickPath, font, word }) => {
      const { stdout } = await magick(
        magickPath,
        [
          '-font',
          font,
          '-pointsize',
          '100',
          `label:${escapeAnnotate(word)}`,
          '-format',
          '%w',
          'info:',
        ],
        10_000,
      );
      const width = Number.parseFloat(String(stdout ?? '').trim());

      return Number.isFinite(width) && width > 0 ? width : 0;
    });

  return async function handle(commandCtx, rawArgs) {
    const { style, text } = parseBratArgs(rawArgs);

    if (!text) {
      await commandCtx.reply(
        '⚠️ Use: brat [white|green] <texto> (ex.: brat the moment).',
      );
      return;
    }

    const words = text.slice(0, BRAT_MAX_CHARS).toLowerCase().split(/\s+/).filter(Boolean);

    if (words.length === 0) {
      await commandCtx.reply('⚠️ Digite um texto para o brat.');
      return;
    }

    const workDir = await mkdtemp(join(tmpdir(), 'yui-sticker-brat-'));

    try {
      await ensureImageTools({ magickPath: config.magickPath });

      const widths100 = new Map();

      for (const word of new Set(words)) {
        widths100.set(
          word,
          await measureWord({ magickPath: config.magickPath, font: BRAT_FONT, word }),
        );
      }

      const layout = fitBratLayout(words, widths100);
      const pngPath = join(workDir, 'brat.png');

      await magick(
        config.magickPath,
        buildBratImageArgs({ style, words, widths100, layout, output: pngPath }),
        20_000,
      );

      const result = await process({
        inputPath: pngPath,
        kind: 'image',
        mode: 'contain',
        withAudio: false,
        config,
        workDir,
      });

      await commandCtx.whatsapp.sendSticker(commandCtx.chat.jid, result.webpBuffer, {
        quote: commandCtx.message,
        isAnimated: false,
      });
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/** Maps known failures to short PT-BR replies. */
export function friendlyError(error) {
  if (error instanceof FfmpegMissingError) {
    return 'O ffmpeg não está instalado no servidor. Instale ffmpeg e ffprobe para usar figurinhas.';
  }

  if (error instanceof MediaTooLargeError) {
    return 'Essa mídia ficou maior que o limite de figurinha do WhatsApp. Tente um arquivo menor.';
  }

  if (error instanceof UnsupportedMediaError) {
    return 'Formato não suportado. Envie uma foto ou vídeo.';
  }

  if (error instanceof ToolMissingError) {
    return 'O ImageMagick não está instalado no servidor. Instale o ImageMagick para converter figurinhas animadas.';
  }

  if (error?.killed || error?.signal) {
    return 'A conversão demorou demais. Tente um vídeo mais curto.';
  }

  if (error?.code === 'ENOENT') {
    return 'Não consegui acessar a mídia. Tente novamente.';
  }

  return 'Não consegui criar a figurinha. Tente novamente.';
}
