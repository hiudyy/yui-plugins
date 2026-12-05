import { createStickerHandler, friendlyError } from './media.js';

const COMMANDS = Object.freeze([
  Object.freeze({
    name: 'sticker',
    aliases: Object.freeze(['s', 'f']),
    mode: 'stretch',
    description: 'Transforma foto ou vídeo em figurinha 512×512.',
    tutorial:
      'Envie ou responda a uma foto/vídeo com {prefix}s. A mídia é esticada para preencher o quadrado 512×512, mostrando todo o conteúdo.',
    usage: '{prefix}s (responda ou envie uma foto/vídeo)',
    examples: Object.freeze(['{prefix}s']),
  }),
  Object.freeze({
    name: 'sticker2',
    aliases: Object.freeze(['s2', 'f2']),
    mode: 'contain',
    description: 'Transforma foto ou vídeo em figurinha 512×512 sem cortar.',
    tutorial:
      'Envie ou responda a uma foto/vídeo com {prefix}s2. A proporção original é mantida e o espaço vazio do quadrado fica transparente.',
    usage: '{prefix}s2 (responda ou envie uma foto/vídeo)',
    examples: Object.freeze(['{prefix}s2']),
  }),
  Object.freeze({
    name: 'sticker3',
    aliases: Object.freeze(['s3', 'f3', 'sa', 'saudio']),
    mode: 'sound',
    description: 'Transforma vídeo em figurinha 512×512 com áudio.',
    tutorial:
      'Envie ou responda a um vídeo com {prefix}s3. O vídeo é esticado para 512×512 e o áudio é incluído quando existir. Fotos funcionam como {prefix}s.',
    usage: '{prefix}s3 (responda ou envie um vídeo)',
    examples: Object.freeze(['{prefix}s3']),
  }),
]);

function numberConfig(ctx, key, fallback, { allowZero = false } = {}) {
  const value = Number(ctx.config.get(key));
  const valid = Number.isFinite(value) && (allowZero ? value >= 0 : value > 0);

  return valid ? value : fallback;
}

function stringConfig(ctx, key, fallback) {
  const value = ctx.config.get(key);

  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function readConfig(ctx) {
  return Object.freeze({
    cooldownMs: numberConfig(ctx, 'cooldownMs', 1000, { allowZero: true }),
    ffmpegPath: stringConfig(ctx, 'ffmpegPath', 'ffmpeg'),
    ffprobePath: stringConfig(ctx, 'ffprobePath', 'ffprobe'),
    maxDurationSec: numberConfig(ctx, 'maxDurationSec', 10),
    maxStaticBytes: numberConfig(ctx, 'maxStaticBytes', 100_000),
    maxAnimatedBytes: numberConfig(ctx, 'maxAnimatedBytes', 500_000),
    maxSoundBytes: numberConfig(ctx, 'maxSoundBytes', 950_000),
    maxMediaBytes: numberConfig(ctx, 'maxMediaBytes', 64 * 1024 * 1024),
    packName: stringConfig(ctx, 'packName', 'Yui Stickers'),
    publisher: stringConfig(ctx, 'publisher', 'Yui'),
    emojis: stringConfig(ctx, 'emojis', '🔊'),
  });
}

/**
 * Builds the sticker plugin. `deps` is injectable so tests can replace the
 * ffmpeg pipeline and the WhatsApp download/upload calls.
 */
export function createStickerPlugin(deps = {}) {
  return {
    async setup(ctx) {
      const config = readConfig(ctx);
      const handler = createStickerHandler({ config, deps });

      for (const command of COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: 'fig',
          scope: 'both',
          permission: 'everyone',
          cooldownMs: config.cooldownMs,
          async run(commandCtx) {
            try {
              await handler(commandCtx, command.mode);
            } catch (error) {
              ctx.logger?.error?.(
                `[sticker] ${command.name}: ${error?.message ?? error}`,
              );
              await commandCtx.reply(`⚠️ ${friendlyError(error)}`);
            }
          },
        });
      }
    },
  };
}

export default createStickerPlugin();
