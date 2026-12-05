import { spawn } from 'node:child_process';

const PHOTO_SIZE = 640;
const PHOTO_QUALITY = 85;
const MAGICK_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/** Runs ImageMagick reading the image from stdin and writing the result to stdout. */
export function runMagick({ magickPath = 'magick', args, input, timeoutMs = MAGICK_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(magickPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const output = [];
    const errors = [];
    let size = 0;
    let settled = false;

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(new Error('tempo esgotado ao processar a imagem'));
    }, timeoutMs);

    function settle(error, value) {
      if (settled) return;

      settled = true;
      clearTimeout(timer);

      if (error) reject(error);
      else resolve(value);
    }

    child.stdout.on('data', (chunk) => {
      size += chunk.length;

      if (size > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        settle(new Error('imagem processada grande demais'));
        return;
      }

      output.push(chunk);
    });

    child.stderr.on('data', (chunk) => errors.push(chunk));
    child.on('error', (error) => settle(error));
    child.on('close', (code) => {
      if (code === 0) {
        settle(null, Buffer.concat(output));
        return;
      }

      const detail = Buffer.concat(errors).toString('utf8').trim();

      settle(new Error(detail || `magick saiu com código ${code}`));
    });

    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * WhatsApp rejects non-JPEG/oversized profile pictures (406 not-acceptable),
 * so every group photo is cropped to a 640×640 JPEG before upload.
 */
export function createPhotoNormalizer({ magickPath = 'magick', size = PHOTO_SIZE } = {}) {
  return async function normalizePhoto(bytes) {
    if (!bytes || bytes.length === 0) {
      throw new Error('imagem vazia');
    }

    return runMagick({
      magickPath,
      args: [
        '-',
        '-auto-orient',
        '-resize',
        `${size}x${size}^`,
        '-gravity',
        'center',
        '-extent',
        `${size}x${size}`,
        '-strip',
        '-quality',
        String(PHOTO_QUALITY),
        'jpg:-',
      ],
      input: Buffer.from(bytes),
    });
  };
}
