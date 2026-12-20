import {
  createBratHandler,
  createExportHandler,
  createMetaHandler,
  createStickerHandler,
  createTakeSaveHandler,
  createTextStickerHandler,
  extractSticker,
  friendlyError,
  parseRenameArgs,
} from './media.js';

// Only sound stickers need their original message kept so a quoted `take`/
// `rename` can recover the audio WhatsApp drops from quotedMessage. The cache
// holds just the message metadata (no media bytes) for a small recent window.
const SOUND_STICKER_CACHE_SIZE = 100;

const CREATE_SECTION = 'Criar';
const MANAGE_SECTION = 'Gerenciar';

const CONVERT_COMMANDS = Object.freeze([
  Object.freeze({
    name: 'sticker',
    aliases: Object.freeze(['s', 'f']),
    section: CREATE_SECTION,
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
    section: CREATE_SECTION,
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
    section: CREATE_SECTION,
    mode: 'sound',
    description: 'Transforma vídeo em figurinha 512×512 com áudio.',
    tutorial:
      'Envie ou responda a um vídeo com {prefix}s3. O vídeo é esticado para 512×512 e o áudio é incluído quando existir. Fotos funcionam como {prefix}s.',
    usage: '{prefix}s3 (responda ou envie um vídeo)',
    examples: Object.freeze(['{prefix}s3']),
  }),
]);

const META_COMMANDS = Object.freeze([
  Object.freeze({
    name: 'rename',
    aliases: Object.freeze(['renomear']),
    section: MANAGE_SECTION,
    description: 'Troca o autor e o pacote da figurinha.',
    tutorial:
      'Responda a uma figurinha com {prefix}rename <autor>/<pacote> ou {prefix}rename <autor> <pacote>.',
    usage: '{prefix}rename <autor>/<pacote>',
    examples: Object.freeze(['{prefix}rename Yui/Yui Stickers']),
  }),
  Object.freeze({
    name: 'take',
    aliases: Object.freeze([]),
    section: MANAGE_SECTION,
    description: 'Aplica o seu autor e pacote salvos na figurinha.',
    tutorial:
      'Responda a uma figurinha com {prefix}take para usar o autor e o pacote que você salvou com {prefix}rgtake.',
    usage: '{prefix}take',
    examples: Object.freeze(['{prefix}take']),
  }),
  Object.freeze({
    name: 'rgtake',
    aliases: Object.freeze([]),
    section: MANAGE_SECTION,
    description: 'Salva o seu autor e pacote para o take.',
    tutorial:
      'Use {prefix}rgtake <autor>/<pacote> ou responda a uma figurinha com {prefix}rgtake para salvar os seus dados de take.',
    usage: '{prefix}rgtake [<autor>/<pacote>]',
    examples: Object.freeze([
      '{prefix}rgtake Yui/Yui Stickers',
      '{prefix}rgtake (responda a uma figurinha)',
    ]),
  }),
]);

const EXPORT_COMMANDS = Object.freeze([
  Object.freeze({
    name: 'toimg',
    aliases: Object.freeze(['toimage', 'figimg']),
    section: MANAGE_SECTION,
    target: 'img',
    description: 'Transforma a figurinha em imagem (primeiro frame se animada).',
    tutorial:
      'Responda a uma figurinha com {prefix}toimg. Figurinhas animadas viram o primeiro frame em PNG.',
    usage: '{prefix}toimg (responda a uma figurinha)',
    examples: Object.freeze(['{prefix}toimg']),
  }),
  Object.freeze({
    name: 'tomp4',
    aliases: Object.freeze(['tovideo', 'figvideo']),
    section: MANAGE_SECTION,
    target: 'mp4',
    description: 'Transforma a figurinha animada em vídeo (com áudio se tiver).',
    tutorial:
      'Responda a uma figurinha animada com {prefix}tomp4. Se ela tiver áudio, o vídeo sai com o áudio; figurinha estática com áudio é enviada como imagem + áudio.',
    usage: '{prefix}tomp4 (responda a uma figurinha animada)',
    examples: Object.freeze(['{prefix}tomp4']),
  }),
]);

const TEXT_COMMANDS = Object.freeze([
  Object.freeze({
    name: 'ttp',
    aliases: Object.freeze([]),
    section: CREATE_SECTION,
    animated: false,
    description: 'Cria uma figurinha com o texto que você escrever.',
    tutorial:
      'Use {prefix}ttp <texto> para gerar uma figurinha com o texto em uma cor e fonte aleatórias.',
    usage: '{prefix}ttp <texto>',
    examples: Object.freeze(['{prefix}ttp Olá mundo']),
  }),
  Object.freeze({
    name: 'attp',
    aliases: Object.freeze([]),
    section: CREATE_SECTION,
    animated: true,
    description: 'Cria uma figurinha animada com o texto que você escrever.',
    tutorial:
      'Use {prefix}attp <texto> para gerar uma figurinha animada com o texto mudando de cor.',
    usage: '{prefix}attp <texto>',
    examples: Object.freeze(['{prefix}attp Olá mundo']),
  }),
]);

const BRAT_COMMANDS = Object.freeze([
  Object.freeze({
    name: 'brat',
    aliases: Object.freeze(['bratgen']),
    section: CREATE_SECTION,
    description: 'Cria uma figurinha no estilo brat com o texto digitado.',
    tutorial:
      'Use {prefix}brat <texto> para o fundo branco (padrão) ou {prefix}brat green <texto> para o estilo verde clássico.',
    usage: '{prefix}brat [white|green] <texto>',
    examples: Object.freeze([
      '{prefix}brat the moment',
      '{prefix}brat green the moment',
    ]),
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
    magickPath: stringConfig(ctx, 'magickPath', 'magick'),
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

function senderKey(commandCtx) {
  const jid = commandCtx?.sender?.jid || commandCtx?.sender?.altJid;

  return typeof jid === 'string' && jid !== '' ? jid : 'global';
}

/** Reads the take saved by the command sender, falling back to config defaults. */
function readTake(ctx, commandCtx) {
  const saved = ctx.db?.kv?.get(`take:${senderKey(commandCtx)}`);

  if (saved && typeof saved === 'object' && saved.author && saved.pack) {
    return { author: String(saved.author), pack: String(saved.pack) };
  }

  return {
    author: stringConfig(ctx, 'publisher', 'Yui'),
    pack: stringConfig(ctx, 'packName', 'Yui Stickers'),
  };
}

/** Saves the take for the command sender only. */
function writeTake(ctx, commandCtx, { author, pack }) {
  ctx.db.kv.set(`take:${senderKey(commandCtx)}`, { author, pack });
}

/** Uses the host resolver when available; falls back to the configured path. */
async function resolveTool(ctx, name, configured) {
  if (typeof ctx.binaries?.resolve !== 'function') return configured;

  try {
    return await ctx.binaries.resolve(name, { configured, download: true });
  } catch (error) {
    ctx.logger?.warn?.(`[sticker] ${name} indisponível: ${error?.message ?? error}`);
    return configured;
  }
}

/**
 * Builds the sticker plugin. `deps` is injectable so tests can replace the
 * ffmpeg pipeline and the WhatsApp download/upload calls.
 */
export function createStickerPlugin(deps = {}) {
  return {
    async setup(ctx) {
      const rawConfig = readConfig(ctx);
      const config = Object.freeze({
        ...rawConfig,
        ffmpegPath: await resolveTool(ctx, 'ffmpeg', rawConfig.ffmpegPath),
        ffprobePath: await resolveTool(ctx, 'ffprobe', rawConfig.ffprobePath),
        magickPath: await resolveTool(ctx, 'magick', rawConfig.magickPath),
      });
      const handler = createStickerHandler({ config, deps });

      // WhatsApp drops audioMessage from quotedMessage, so a quoted sound
      // sticker arrives without its audio. Keep recent sound stickers (message
      // metadata only, no bytes) and recover the original by the stanzaId.
      const recent = new Map();
      const remember = (event) => {
        const id = event?.key?.id;

        if (!id) return;

        const sticker = extractSticker(event);

        if (!sticker || sticker.fromQuote || !sticker.audio) return;

        recent.delete(id);
        recent.set(id, { message: event.message });

        if (recent.size > SOUND_STICKER_CACHE_SIZE) {
          recent.delete(recent.keys().next().value);
        }
      };
      const resolveOriginal = (id) => (id ? recent.get(id) ?? null : null);

      ctx.events?.on?.('message.received', (data) => remember(data?.raw ?? data));

      const metaHandler = createMetaHandler({ config, deps, resolveOriginal });
      const saveTake = createTakeSaveHandler({ config, deps });
      const exportHandler = createExportHandler({ config, deps, resolveOriginal });
      const textHandler = createTextStickerHandler({ config, deps });
      const bratHandler = createBratHandler({ config, deps });

      for (const command of CONVERT_COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: 'fig',
          section: command.section,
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

      for (const command of META_COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: 'fig',
          section: command.section,
          scope: 'both',
          permission: command.permission ?? 'everyone',
          cooldownMs: config.cooldownMs,
          async run(commandCtx) {
            try {
              if (command.name === 'rename') {
                const parsed = parseRenameArgs(commandCtx.rawArgs ?? '');

                if (!parsed) {
                  await commandCtx.reply(
                    '⚠️ Use: rename <autor>/<pacote> ou rename <autor> <pacote>.',
                  );
                  return;
                }

                await metaHandler(commandCtx, parsed);
                return;
              }

              if (command.name === 'take') {
                await metaHandler(commandCtx, readTake(ctx, commandCtx));
                return;
              }

              const parsed = parseRenameArgs(commandCtx.rawArgs ?? '');

              if (parsed) {
                writeTake(ctx, commandCtx, parsed);
                await commandCtx.reply(
                  `✅ Take salvo: *${parsed.pack}* por *${parsed.author}*.`,
                );
                return;
              }

              const result = await saveTake(commandCtx);

              if (result.ok) {
                writeTake(ctx, commandCtx, { author: result.author, pack: result.pack });
                await commandCtx.reply(
                  `✅ Take salvo: *${result.pack}* por *${result.author}*.`,
                );
                return;
              }

              if (result.reason === 'no-sticker') {
                const current = readTake(ctx, commandCtx);

                await commandCtx.reply(
                  `🔖 Take atual: *${current.pack}* por *${current.author}*.\n` +
                    'Use: rgtake <autor>/<pacote> ou responda a uma figurinha com rgtake.',
                );
                return;
              }

              if (result.reason === 'sound') {
                await commandCtx.reply(
                  '⚠️ Figurinha com áudio ainda não é suportada nesses comandos.',
                );
                return;
              }

              await commandCtx.reply('⚠️ Essa figurinha não tem autor e pacote no EXIF.');
            } catch (error) {
              ctx.logger?.error?.(
                `[sticker] ${command.name}: ${error?.message ?? error}`,
              );
              await commandCtx.reply(`⚠️ ${friendlyError(error)}`);
            }
          },
        });
      }

      for (const command of EXPORT_COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: 'fig',
          section: command.section,
          scope: 'both',
          permission: 'everyone',
          cooldownMs: config.cooldownMs,
          async run(commandCtx) {
            try {
              await exportHandler(commandCtx, command.target);
            } catch (error) {
              ctx.logger?.error?.(
                `[sticker] ${command.name}: ${error?.message ?? error}`,
              );
              await commandCtx.reply(`⚠️ ${friendlyError(error)}`);
            }
          },
        });
      }

      for (const command of TEXT_COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: 'fig',
          section: command.section,
          scope: 'both',
          permission: 'everyone',
          cooldownMs: config.cooldownMs,
          async run(commandCtx) {
            try {
              await textHandler(commandCtx, {
                text: commandCtx.rawArgs ?? '',
                animated: command.animated,
              });
            } catch (error) {
              ctx.logger?.error?.(
                `[sticker] ${command.name}: ${error?.message ?? error}`,
              );
              await commandCtx.reply(`⚠️ ${friendlyError(error)}`);
            }
          },
        });
      }

      for (const command of BRAT_COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: 'fig',
          section: command.section,
          scope: 'both',
          permission: 'everyone',
          cooldownMs: config.cooldownMs,
          async run(commandCtx) {
            try {
              await bratHandler(commandCtx, commandCtx.rawArgs ?? '');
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
