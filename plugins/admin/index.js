import { createAdminHandlers } from './moderation.js';
import { createBanStore } from './storage.js';

const DEFAULT_CONFIG = Object.freeze({
  cooldownMs: 2000,
  maxNameLength: 100,
  maxDescriptionLength: 512,
});

const COMMANDS = Object.freeze([
  Object.freeze({
    name: 'ban',
    aliases: Object.freeze(['banir']),
    handler: 'ban',
    menu: 'adm',
    description: 'Remove e bane um membro do grupo.',
    tutorial:
      'Marque, responda ou digite o número de quem quer banir. O membro é removido e, se voltar, é removido de novo.',
    usage: '{prefix}ban <@membro|número|responder>',
    examples: Object.freeze(['{prefix}ban @5511999999999']),
  }),
  Object.freeze({
    name: 'desban',
    aliases: Object.freeze(['desbanir', 'unban']),
    handler: 'desban',
    menu: 'bn',
    description: 'Remove um membro da lista de banidos.',
    tutorial: 'Marque, responda ou digite o número de quem quer desbanir.',
    usage: '{prefix}desban <@membro|número|responder>',
    examples: Object.freeze(['{prefix}desban @5511999999999']),
  }),
  Object.freeze({
    name: 'promover',
    aliases: Object.freeze(['promote']),
    handler: 'promover',
    menu: 'adm',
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
  });
}

function registerBannedRejoinGuard(ctx, banStore) {
  ctx.events.on('group.participants.add', async (data) => {
    const groupJid = data?.groupJid;
    const participants = Array.isArray(data?.participants) ? data.participants : [];

    if (!groupJid || participants.length === 0) return;

    for (const participant of participants) {
      const jid = participant?.jid ?? participant?.phoneJid;
      const candidates = [participant?.jid, participant?.phoneJid].filter(Boolean);

      if (!jid || candidates.length === 0) continue;
      if (!banStore.isBanned(groupJid, candidates)) continue;

      try {
        await ctx.whatsapp.groups.remove(groupJid, [jid]);
        ctx.logger?.info?.(`[admin] banido ${jid} removido de ${groupJid}`);
      } catch (error) {
        ctx.logger?.warn?.(`[admin] falha ao remover banido: ${error?.message ?? error}`);
      }
    }
  });
}

export default {
  async setup(ctx) {
    const config = readConfig(ctx);
    const banStore = createBanStore({ db: ctx.db });
    const handlers = createAdminHandlers({ config, banStore, bot: ctx.bot });

    for (const command of COMMANDS) {
      ctx.commands.register({
        name: command.name,
        aliases: command.aliases,
        description: command.description,
        tutorial: command.tutorial,
        usage: command.usage,
        examples: command.examples,
        menu: command.menu,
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

    registerBannedRejoinGuard(ctx, banStore);
  },
};
