import { randomUUID } from 'node:crypto';

const RIFF_HEADER_SIZE = 12;
const CHUNK_HEADER_SIZE = 8;

/** Creates a WebP chunk (fourcc + little-endian size + payload + padding). */
export function makeChunk(fourcc, data) {
  if (typeof fourcc !== 'string' || fourcc.length !== 4) {
    throw new Error(`fourcc inválido: ${String(fourcc)}`);
  }

  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const pad = payload.length & 1;
  const out = Buffer.alloc(CHUNK_HEADER_SIZE + payload.length + pad);

  out.write(fourcc, 0, 4, 'ascii');
  out.writeUInt32LE(payload.length, 4);
  payload.copy(out, 8);

  return out;
}

/** Reads every chunk of a WebP RIFF container. */
export function readChunks(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  if (
    buf.length < RIFF_HEADER_SIZE ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('WebP inválido.');
  }

  const chunks = [];
  let offset = RIFF_HEADER_SIZE;

  while (offset + CHUNK_HEADER_SIZE <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const end = offset + CHUNK_HEADER_SIZE + size;

    if (end > buf.length) throw new Error(`WebP truncado no chunk ${fourcc}.`);

    chunks.push({ fourcc, data: buf.subarray(offset + CHUNK_HEADER_SIZE, end) });
    offset = end + (size & 1);
  }

  return chunks;
}

function writeUInt24LE(buf, offset, value) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
  buf[offset + 2] = (value >> 16) & 0xff;
}

function readUInt24LE(buf, offset) {
  return buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
}

/** Infers the canvas size from VP8X, VP8L or VP8. */
export function inferDimensions(chunks) {
  const vp8x = chunks.find((chunk) => chunk.fourcc === 'VP8X');

  if (vp8x && vp8x.data.length >= 10) {
    return {
      width: readUInt24LE(vp8x.data, 4) + 1,
      height: readUInt24LE(vp8x.data, 7) + 1,
    };
  }

  const vp8l = chunks.find((chunk) => chunk.fourcc === 'VP8L');

  if (vp8l && vp8l.data.length >= 5 && vp8l.data[0] === 0x2f) {
    const bits = vp8l.data.readUInt32LE(1);

    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }

  const vp8 = chunks.find((chunk) => chunk.fourcc === 'VP8 ');

  if (
    vp8 &&
    vp8.data.length >= 10 &&
    vp8.data[3] === 0x9d &&
    vp8.data[4] === 0x01 &&
    vp8.data[5] === 0x2a
  ) {
    return {
      width: vp8.data.readUInt16LE(6) & 0x3fff,
      height: vp8.data.readUInt16LE(8) & 0x3fff,
    };
  }

  return { width: 512, height: 512 };
}

/** True when the buffer is a RIFF/WEBP container. */
export function isWebp(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  return (
    buf.length >= RIFF_HEADER_SIZE &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  );
}

/** True when the WebP carries the ANIM + ANMF chunks. */
export function isAnimatedWebp(buffer) {
  const chunks = readChunks(buffer);

  return chunks.some((chunk) => chunk.fourcc === 'ANIM') && chunks.some((chunk) => chunk.fourcc === 'ANMF');
}

/**
 * Byte offset of the end of the first ANMF chunk, matching what zapo-js
 * expects for `firstFrameLength`. Returns null for a static WebP.
 */
export function firstFrameLength(buffer) {
  const chunks = readChunks(buffer);
  let offset = RIFF_HEADER_SIZE;

  for (const chunk of chunks) {
    const size = chunk.data.length;
    const end = offset + CHUNK_HEADER_SIZE + size + (size & 1);

    if (chunk.fourcc === 'ANMF') return end;

    offset = end;
  }

  return null;
}

/**
 * Frame count, total duration and canvas size of an animated WebP, read from
 * the ANMF chunk headers. Returns null for a static WebP.
 */
export function animationInfo(buffer) {
  const chunks = readChunks(buffer);
  const frames = chunks.filter((chunk) => chunk.fourcc === 'ANMF');

  if (frames.length === 0) return null;

  let durationMs = 0;

  for (const frame of frames) {
    if (frame.data.length >= 15) durationMs += readUInt24LE(frame.data, 12);
  }

  const { width, height } = inferDimensions(chunks);

  return {
    frames: frames.length,
    durationMs,
    width,
    height,
    fps: durationMs > 0 ? (frames.length * 1000) / durationMs : 15,
  };
}

/** Builds the big-endian TIFF EXIF payload used by WhatsApp stickers. */
export function buildExif(meta) {
  const jsonBytes = Buffer.from(JSON.stringify(meta), 'utf8');
  const header = Buffer.alloc(26);

  // Big-endian TIFF header ("MM\0*") + one IFD0 entry: tag 0x5741 ("WA"),
  // UNDEFINED (7), count, offset 26.
  header[0] = 0x4d;
  header[1] = 0x4d;
  header[2] = 0x00;
  header[3] = 0x2a;
  header.writeUInt32BE(8, 4);
  header.writeUInt16BE(1, 8);
  header.writeUInt16BE(0x5741, 10);
  header.writeUInt16BE(7, 12);
  header.writeUInt32BE(jsonBytes.length, 14);
  header.writeUInt32BE(26, 18);
  header.writeUInt32BE(0, 22);

  return Buffer.concat([header, jsonBytes]);
}

/** Reads the WhatsApp EXIF metadata from a WebP (used by tests/diagnostics). */
export function parseExif(buffer) {
  const chunks = readChunks(buffer);
  const exif = chunks.find((chunk) => chunk.fourcc === 'EXIF');

  if (!exif || exif.data.length <= 26) return null;

  const payload = exif.data;

  if (payload[0] === 0x4d && payload[1] === 0x4d && payload.readUInt16BE(10) === 0x5741) {
    const length = payload.readUInt32BE(14);
    const offset = payload.readUInt32BE(18);

    if (offset + length <= payload.length) {
      try {
        return JSON.parse(payload.subarray(offset, offset + length).toString('utf8'));
      } catch {
        // Falls through to the heuristic below for unusual TIFF layouts.
      }
    }
  }

  const start = payload.indexOf(0x7b);

  if (start >= 0) {
    try {
      const text = payload.subarray(start).toString('utf8').replace(/\0+$/g, '').trim();

      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Rewrites the pack name/publisher in the WhatsApp EXIF, preserving the
 * other metadata (pack id, emojis, sound hash) when present.
 */
export function renameExif(buffer, { packName, publisher, emojis, soundSha256 } = {}) {
  const meta = parseExif(buffer) ?? {};
  const next = { ...meta };

  if (typeof packName === 'string' && packName.trim() !== '') {
    next['sticker-pack-name'] = packName.trim().slice(0, 128);
  }

  if (typeof publisher === 'string' && publisher.trim() !== '') {
    next['sticker-pack-publisher'] = publisher.trim().slice(0, 128);
  }

  if (!next['sticker-pack-id']) next['sticker-pack-id'] = randomUUID();

  if (typeof soundSha256 === 'string' && soundSha256 !== '') {
    next['sound-sha256'] = soundSha256;
  }

  if (
    Array.isArray(emojis) &&
    emojis.length > 0 &&
    (!Array.isArray(next.emojis) || next.emojis.length === 0)
  ) {
    next.emojis = emojis;
  }

  return injectExif(buffer, next);
}

function rebuildRiff(chunks) {
  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(RIFF_HEADER_SIZE);

  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([riff, body]);
}

/**
 * Injects (or replaces) the WhatsApp EXIF chunk.
 *
 * `forceAnimatedDurationMs` turns a static frame into a one-frame animated
 * WebP, which WhatsApp requires for a static sound sticker.
 */
export function injectExif(buffer, meta, { forceAnimatedDurationMs = 0 } = {}) {
  const chunks = readChunks(buffer);
  const exif = buildExif(meta);
  const { width, height } = inferDimensions(chunks);
  const vp8xChunk = chunks.find((chunk) => chunk.fourcc === 'VP8X');
  const oldFlags = vp8xChunk ? vp8xChunk.data[0] : 0;
  const hasAnim =
    chunks.some((chunk) => chunk.fourcc === 'ANIM') && chunks.some((chunk) => chunk.fourcc === 'ANMF');
  const hasAlpha = Boolean(
    (vp8xChunk && (vp8xChunk.data[0] & 0x10)) ||
      chunks.some((chunk) => chunk.fourcc === 'ALPH' || chunk.fourcc === 'VP8L'),
  );

  const vp8x = Buffer.alloc(10);
  vp8x[0] = oldFlags | 0x08 | (hasAnim ? 0x02 : 0) | (hasAlpha ? 0x10 : 0);
  writeUInt24LE(vp8x, 4, Math.max(0, width - 1));
  writeUInt24LE(vp8x, 7, Math.max(0, height - 1));

  const xmpChunks = chunks.filter((chunk) => chunk.fourcc === 'XMP ');
  const rest = chunks.filter(
    (chunk) => !['VP8X', 'EXIF', 'XMP '].includes(chunk.fourcc),
  );

  if (hasAnim) {
    return rebuildRiff([
      makeChunk('VP8X', vp8x),
      ...rest.map((chunk) => makeChunk(chunk.fourcc, chunk.data)),
      makeChunk('EXIF', exif),
      ...xmpChunks.map((chunk) => makeChunk(chunk.fourcc, chunk.data)),
    ]);
  }

  const frameChunks = chunks.filter(
    (chunk) => chunk.fourcc === 'ALPH' || chunk.fourcc === 'VP8 ' || chunk.fourcc === 'VP8L',
  );

  if (frameChunks.length === 0) {
    throw new Error('WebP sem bitstream de imagem.');
  }

  if (forceAnimatedDurationMs > 0) {
    const framePayload = Buffer.concat(
      frameChunks.map((chunk) => makeChunk(chunk.fourcc, chunk.data)),
    );
    const anim = Buffer.alloc(6);
    const anmf = Buffer.alloc(16);

    writeUInt24LE(anmf, 0, 0);
    writeUInt24LE(anmf, 3, 0);
    writeUInt24LE(anmf, 6, Math.max(0, width - 1));
    writeUInt24LE(anmf, 9, Math.max(0, height - 1));
    writeUInt24LE(anmf, 12, Math.max(100, Math.min(0xffffff, Math.round(forceAnimatedDurationMs))));
    anmf[15] = 0x02;

    return rebuildRiff([
      makeChunk('VP8X', vp8x),
      makeChunk('ANIM', anim),
      makeChunk('ANMF', Buffer.concat([anmf, framePayload])),
      makeChunk('EXIF', exif),
    ]);
  }

  return rebuildRiff([
    makeChunk('VP8X', vp8x),
    ...frameChunks.map((chunk) => makeChunk(chunk.fourcc, chunk.data)),
    makeChunk('EXIF', exif),
  ]);
}

/** Metadata helper for sound stickers. */
export function buildSoundStickerMeta({ packName, publisher, emojis, soundSha256 }) {
  const meta = {
    'sticker-pack-id': randomUUID(),
    'sticker-pack-name': String(packName || 'Yui Stickers').slice(0, 128),
    'sticker-pack-publisher': String(publisher || 'Yui').slice(0, 128),
    emojis: Array.isArray(emojis) && emojis.length > 0 ? emojis : ['🔊'],
  };

  if (soundSha256) meta['sound-sha256'] = soundSha256;

  return meta;
}
