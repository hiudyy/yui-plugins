import { createMessageHandler } from './enforce.js';
import { createAntilinkStore } from './store.js';

const DEFAULT_CONFIG = Object.freeze({ cooldownMs: 2000 });

const ACTION_ALIASES = new Map([
  ['ambos', 'both'],
  ['tudo', 'both'],
  ['both', 'both'],
  ['remover', 'remove'],
  ['remove', 'remove'],
  ['apagar', 'delete'],
  ['deletar', 'delete'],
  ['delete', 'delete'],
]);

const ACTION_LABELS = Object.freeze({
  both: 'remover e apagar',
  remove: 'só remover',
  delete: 'só apagar',
});

const ACTION_REPLIES = Object.freeze({
  both: '⚙️ *Ação definida:* remover o membro e apagar a mensagem.',
  remove: '⚙️ *Ação definida:* só remover o membro.',
  delete: '⚙️ *Ação definida:* só apagar a mensagem.',
});

const MESSAGES = Object.freeze({
  all: Object.freeze({
    on: '🔗 *Antilink ativado.*',
    off: '🔗 *Antilink desativado.*',
  }),
  group: Object.freeze({
    on: '🔗 *Antilink de grupos ativado.*',
    off: '🔗 *Antilink de grupos desativado.*',
  }),
  channel: Object.freeze({
    on: '🔗 *Antilink de canais ativado.*',
    off: '🔗 *Antilink de canais desativado.*',
  }),
});

const COMMANDS = Object.freeze([
  Object.freeze({
    name: 'antilink',
    aliases: Object.freeze(['antilinkall', 'antilinkgeral']),
    field: 'all',
    menu: 'adm',
    section: 'Ativações',
    description: 'Liga ou desliga a remoção de qualquer link.',
    tutorial:
      'Sem argumento, cada uso alterna o antilink geral. Use remover, apagar ou ambos para escolher a ação deste grupo, e status para ver a configuração.',
    usage: '{prefix}antilink [remover|apagar|ambos|status]',
    examples: Object.freeze(['{prefix}antilink', '{prefix}antilink remover']),
  }),
  Object.freeze({
    name: 'antilinkgp',
    aliases: Object.freeze(['antilinkgrupo', 'antilinkgroup']),
    field: 'group',
    menu: 'adm',
    section: 'Ativações',
    description: 'Liga ou desliga a remoção de links de grupo.',
    tutorial:
      'Cada uso alterna. Quando ligado, remove quem enviar link de convite de grupo (chat.whatsapp.com).',
    usage: '{prefix}antilinkgp',
    examples: Object.freeze(['{prefix}antilinkgp']),
  }),
  Object.freeze({
    name: 'antilinkch',
    aliases: Object.freeze(['antilinkcanal', 'antilinkchannel']),
    field: 'channel',
    menu: 'adm',
    section: 'Ativações',
    description: 'Liga ou desliga a remoção de links de canal.',
    tutorial:
      'Cada uso alterna. Quando ligado, remove quem enviar link de canal (whatsapp.com/channel).',
    usage: '{prefix}antilinkch',
    examples: Object.freeze(['{prefix}antilinkch']),
  }),
]);

function filterLabel(state) {
  const active = [];

  if (state.all) active.push('todos os links');
  if (state.group) active.push('links de grupo');
  if (state.channel) active.push('links de canal');

  return active.length > 0 ? active.join(', ') : 'nenhum';
}

function stateFooter(state) {
  return [
    '',
    `📋 *Filtros:* ${filterLabel(state)}`,
    `⚙️ *Ação:* ${ACTION_LABELS[state.action]}`,
  ].join('\n');
}

function toggleReply(field, enabled, state) {
  return `${MESSAGES[field][enabled ? 'on' : 'off']}${stateFooter(state)}`;
}

function statusReply(state) {
  return `🔗 *Antilink deste grupo*${stateFooter(state)}`;
}

function actionReply(action, state) {
  return `${ACTION_REPLIES[action]}${stateFooter(state)}`;
}

function readConfig(ctx) {
  const value = ctx.config?.get?.('cooldownMs');

  return Object.freeze({
    cooldownMs: Number(value) || DEFAULT_CONFIG.cooldownMs,
  });
}

function firstArg(rawArgs) {
  return String(rawArgs ?? '').trim().toLowerCase().split(/\s+/)[0];
}

function createRunHandler({ ctx, store, command, prefix }) {
  return async function run(commandCtx) {
    const groupJid = commandCtx.chat?.jid;

    if (!groupJid) return;

    try {
      if (command.field === 'all') {
        const arg = firstArg(commandCtx.rawArgs);

        if (arg === 'status' || arg === 'estado') {
          await commandCtx.reply(statusReply(store.read(groupJid)));
          return;
        }

        const action = ACTION_ALIASES.get(arg);

        if (arg !== '' && !action) {
          await commandCtx.reply(`⚠️ Uso: ${prefix()}antilink [remover|apagar|ambos|status]`);
          return;
        }

        if (action) {
          const state = store.setAction(groupJid, action);

          await commandCtx.reply(actionReply(action, state));
          return;
        }
      }

      const state = store.toggle(groupJid, command.field);

      await commandCtx.reply(toggleReply(command.field, state[command.field], state));
    } catch (error) {
      ctx.logger?.error?.(`[antilink] ${command.name}: ${error?.message ?? error}`);
      await commandCtx.reply('⚠️ Não consegui alterar o antilink agora.');
    }
  };
}

export function createAntilinkPlugin() {
  return {
    async setup(ctx) {
      const config = readConfig(ctx);
      const store = createAntilinkStore({ db: ctx.db });
      const prefix = () => ctx.bot?.settings?.()?.commandPrefix ?? '!';
      const handler = createMessageHandler({
        store,
        whatsapp: ctx.whatsapp,
        logger: ctx.logger,
        getSettings: () => ctx.bot?.settings?.() ?? {},
      });

      ctx.events.on('message.received', handler);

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
          run: createRunHandler({ ctx, store, command, prefix }),
        });
      }
    },
  };
}

export default createAntilinkPlugin();
