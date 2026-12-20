import { createAdminHandlers } from './moderation.js';
import { createPhotoNormalizer } from './photo.js';
import { createAntilinkFeature } from './antilink/index.js';
import { createBemvindoFeature } from './bemvindo/index.js';

const DEFAULT_CONFIG = Object.freeze({
  cooldownMs: 2000,
  maxNameLength: 100,
  maxDescriptionLength: 512,
  magickPath: 'magick',
});

const COMMANDS = Object.freeze([
  Object.freeze({
    name: 'ban',
    aliases: Object.freeze(['banir']),
    handler: 'ban',
    menu: 'adm',
    section: 'Membros',
    description: 'Remove um membro do grupo.',
    tutorial: 'Marque, responda ou digite o número de quem quer remover do grupo.',
    usage: '{prefix}ban <@membro|número|responder>',
    examples: Object.freeze(['{prefix}ban @5511999999999']),
  }),
  Object.freeze({
    name: 'promover',
    aliases: Object.freeze(['promote']),
    handler: 'promover',
    menu: 'adm',
    section: 'Membros',
    description: 'Torna um membro admin do grupo.',
    tutorial: 'Marque, responda ou digite o número de quem quer promover.',
    usage: '{prefix}promover <@membro|número|responder>',
    examples: Object.freeze(['{prefix}promover @5511999999999']),
  }),
  Object.freeze({
    name: 'rebaixar',
    aliases: Object.freeze(['demote']),
    handler: 'rebaixar',
    menu: 'adm',
    section: 'Membros',
    description: 'Remove o admin de um membro do grupo.',
    tutorial:
      'Marque, responda ou digite o número de quem quer rebaixar. O criador do grupo não pode ser rebaixado.',
    usage: '{prefix}rebaixar <@membro|número|responder>',
    examples: Object.freeze(['{prefix}rebaixar @5511999999999']),
  }),
  Object.freeze({
    name: 'gp',
    aliases: Object.freeze(['grupo']),
    handler: 'gp',
    menu: 'adm',
    section: 'Grupo',
    description: 'Abre ou fecha o grupo.',
    tutorial:
      'Use {prefix}gp a para abrir e {prefix}gp f para fechar o grupo. Sem argumento, mostra o estado atual.',
    usage: '{prefix}gp a|f',
    examples: Object.freeze(['{prefix}gp f', '{prefix}gp a']),
  }),
  Object.freeze({
    name: 'linkgp',
    aliases: Object.freeze(['link', 'convite']),
    handler: 'linkgp',
    menu: 'adm',
    section: 'Grupo',
    description: 'Mostra o link de convite do grupo.',
    tutorial: 'Envie {prefix}linkgp para receber o link do grupo.',
    usage: '{prefix}linkgp',
    examples: Object.freeze(['{prefix}linkgp']),
  }),
  Object.freeze({
    name: 'nomegp',
    aliases: Object.freeze(['nomedogrupo']),
    handler: 'nomegp',
    menu: 'adm',
    section: 'Grupo',
    description: 'Altera o nome do grupo.',
    tutorial:
      'Use {prefix}nomegp <novo nome>. Sem argumento, mostra o nome atual.',
    usage: '{prefix}nomegp <novo nome>',
    examples: Object.freeze(['{prefix}nomegp Meu grupo']),
  }),
  Object.freeze({
    name: 'descgp',
    aliases: Object.freeze(['descricaogp']),
    handler: 'descgp',
    menu: 'adm',
    section: 'Grupo',
    description: 'Altera a descrição do grupo.',
    tutorial:
      'Use {prefix}descgp <nova descrição>. Sem argumento, mostra a descrição atual.',
    usage: '{prefix}descgp <nova descrição>',
    examples: Object.freeze(['{prefix}descgp Regras do grupo']),
  }),
  Object.freeze({
    name: 'fotogp',
    aliases: Object.freeze(['fotodogrupo']),
    handler: 'fotogp',
    menu: 'adm',
    section: 'Grupo',
    description: 'Altera a foto do grupo.',
    tutorial: 'Responda a uma imagem com {prefix}fotogp para usá-la como foto do grupo.',
    usage: '{prefix}fotogp (responda a uma imagem)',
    examples: Object.freeze(['{prefix}fotogp']),
  }),
]);

function readConfig(ctx) {
  const read = (key) => {
    const value = ctx.config?.get?.(key);

    return value === undefined || value === null ? DEFAULT_CONFIG[key] : value;
  };

  return Object.freeze({
    cooldownMs: Number(read('cooldownMs')) || DEFAULT_CONFIG.cooldownMs,
    maxNameLength: Number(read('maxNameLength')) || DEFAULT_CONFIG.maxNameLength,
    maxDescriptionLength:
      Number(read('maxDescriptionLength')) || DEFAULT_CONFIG.maxDescriptionLength,
    magickPath: String(read('magickPath') ?? '') || DEFAULT_CONFIG.magickPath,
  });
}

/** Uses the host resolver when available; falls back to the configured path. */
async function resolveMagick(ctx, configured) {
  if (typeof ctx.binaries?.resolve !== 'function') return configured;

  try {
    return await ctx.binaries.resolve('magick', { configured, download: true });
  } catch (error) {
    ctx.logger?.warn?.(`[admin] ImageMagick indisponível: ${error?.message ?? error}`);
    return configured;
  }
}

/** Plugin factory; `normalizePhoto` and `mediaStore` are injectable for tests. */
export function createAdminPlugin({ normalizePhoto, mediaStore } = {}) {
  return {
    async setup(ctx) {
      const config = readConfig(ctx);
      const magickPath = normalizePhoto ? config.magickPath : await resolveMagick(ctx, config.magickPath);
      const photo = normalizePhoto ?? createPhotoNormalizer({ magickPath });
      const handlers = createAdminHandlers({ config, bot: ctx.bot, normalizePhoto: photo });

      for (const command of COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: command.menu,
          section: command.section,
          scope: 'group',
          permission: 'group_admin',
          cooldownMs: config.cooldownMs,
          async run(commandCtx) {
            try {
              await handlers[command.handler](commandCtx);
            } catch (error) {
              ctx.logger?.error?.(`[admin] ${command.name}: ${error?.message ?? error}`);
              await commandCtx.reply(`⚠️ Não consegui executar *${command.name}*.`);
            }
          },
        });
      }

      createAntilinkFeature(ctx);
      createBemvindoFeature(ctx, { mediaStore });
    },
  };
}

export default createAdminPlugin();
