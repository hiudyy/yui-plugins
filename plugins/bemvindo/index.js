import { createMediaStore } from './media-store.js';
import { createWelcomeStore } from './state.js';
import {
  createWelcomeHandler,
  DEFAULT_TEXT,
  MAX_TEXT_LENGTH,
  mediaSourceOf,
} from './welcome.js';

const DEFAULT_CONFIG = Object.freeze({
  cooldownMs: 2000,
  maxMediaBytes: 16 * 1024 * 1024,
  maxTextLength: MAX_TEXT_LENGTH,
});

const RESET_WORDS = new Set(['off', 'remover', 'limpar', 'reset', 'padrao', 'padrão']);

const COMMANDS = Object.freeze([
  Object.freeze({
    name: 'bemvindo',
    aliases: Object.freeze(['bv']),
    handler: 'toggle',
    description: 'Liga ou desliga as boas-vindas no grupo.',
    tutorial:
      'Cada uso alterna as boas-vindas deste grupo. Configure o texto com {prefix}legendabv e a mídia com {prefix}midiabv.',
    usage: '{prefix}bemvindo',
    examples: Object.freeze(['{prefix}bv']),
  }),
  Object.freeze({
    name: 'legendabv',
    aliases: Object.freeze(['legendabemvindo', 'textobv']),
    handler: 'text',
    description: 'Define o texto de boas-vindas e seus placeholders.',
    tutorial:
      'Use {prefix}legendabv <texto> para salvar. Sem argumento, mostra os placeholders. Use {prefix}legendabv reset para voltar ao padrão.',
    usage: '{prefix}legendabv [texto|reset]',
    examples: Object.freeze([
      '{prefix}legendabv Bem-vindo(a) #mencao# ao #nomegp#!',
      '{prefix}legendabv reset',
    ]),
  }),
  Object.freeze({
    name: 'midiabv',
    aliases: Object.freeze(['midiabemvindo', 'fotobv']),
    handler: 'media',
    description: 'Define a imagem ou vídeo enviado junto das boas-vindas.',
    tutorial:
      'Envie uma imagem/vídeo com a legenda {prefix}midiabv ou responda a uma mídia com {prefix}midiabv. Vídeos são enviados como GIF. Use {prefix}midiabv off para remover.',
    usage: '{prefix}midiabv (responda a uma imagem/vídeo)',
    examples: Object.freeze(['{prefix}midiabv', '{prefix}midiabv off']),
  }),
]);

const PLACEHOLDER_HELP = [
  '📝 *Placeholders do texto*',
  '• #mencao# — marca quem entrou',
  '• #membros# — quantidade de membros',
  '• #nomegp# — nome do grupo',
  '• #desc# — descrição do grupo',
  '• #nome# — nome de quem entrou',
  '• #bot# — nome do bot',
  '• #data# / #hora# — data e hora',
].join('\n');

const MEDIA_HELP = [
  '🖼️ *Mídia das boas-vindas*',
  'Envie uma imagem/vídeo com a legenda do comando, ou responda a uma mídia com ele.',
  'Vídeos são enviados como GIF.',
  'Use off para remover a mídia.',
].join('\n');

function readConfig(ctx) {
  const read = (key) => {
    const value = ctx.config?.get?.(key);

    return value === undefined || value === null ? DEFAULT_CONFIG[key] : value;
  };

  return Object.freeze({
    cooldownMs: Number(read('cooldownMs')) || DEFAULT_CONFIG.cooldownMs,
    maxMediaBytes: Number(read('maxMediaBytes')) || DEFAULT_CONFIG.maxMediaBytes,
    maxTextLength: Number(read('maxTextLength')) || DEFAULT_CONFIG.maxTextLength,
  });
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;

  return `${bytes} B`;
}

function mediaLabel(media) {
  if (!media) return 'nenhuma';

  return media.type === 'video' ? 'vídeo (enviado como GIF)' : 'imagem';
}

function statusText({ store, mediaStore, groupJid }) {
  const state = store.read(groupJid);
  const media = mediaStore.info(groupJid);

  return [
    `🔔 *Boas-vindas:* ${state.enabled ? 'ativadas' : 'desativadas'}`,
    `📝 *Texto:* ${state.text ? 'personalizado' : 'padrão'}`,
    `🖼️ *Mídia:* ${mediaLabel(media)}`,
  ].join('\n');
}

function firstWord(rawArgs) {
  return String(rawArgs ?? '').trim().toLowerCase().split(/\s+/)[0];
}

async function toggle({ commandCtx, store, mediaStore, groupJid }) {
  const state = store.toggle(groupJid);
  const title = state.enabled ? '🔔 *Boas-vindas ativadas.*' : '🔕 *Boas-vindas desativadas.*';
  const hint = state.enabled
    ? '📝 Personalize com legendabv e midiabv.'
    : 'Elas voltam quando você ativar de novo.';

  await commandCtx.reply(
    `${title}\n${hint}\n\n${statusText({ store, mediaStore, groupJid })}`,
  );
}

async function configureText({ commandCtx, store, mediaStore, groupJid, config, prefix }) {
  const raw = String(commandCtx.rawArgs ?? '').trim();

  if (raw === '') {
    const current = store.read(groupJid);

    await commandCtx.reply(
      [
        `${PLACEHOLDER_HELP}`,
        '',
        'Uso:',
        `• ${prefix()}legendabv <texto>`,
        `• ${prefix()}legendabv reset`,
        '',
        statusText({ store, mediaStore, groupJid }),
        '',
        '*Texto atual:*',
        current.text ?? DEFAULT_TEXT,
      ].join('\n'),
    );

    return;
  }

  if (RESET_WORDS.has(raw.toLowerCase())) {
    store.clearText(groupJid);
    await commandCtx.reply(
      `♻️ *Texto de boas-vindas voltou ao padrão.*\n\n${statusText({ store, mediaStore, groupJid })}`,
    );

    return;
  }

  if (raw.length > config.maxTextLength) {
    await commandCtx.reply(
      `⚠️ O texto passou de ${config.maxTextLength} caracteres. Encurte um pouco.`,
    );

    return;
  }

  store.setText(groupJid, raw);
  await commandCtx.reply(
    `✅ *Texto de boas-vindas salvo.*\n\n${raw}\n\n${statusText({ store, mediaStore, groupJid })}`,
  );
}

async function configureMedia({ commandCtx, store, mediaStore, groupJid, config, prefix }) {
  const arg = firstWord(commandCtx.rawArgs);

  if (RESET_WORDS.has(arg)) {
    mediaStore.remove(groupJid);
    await commandCtx.reply('🗑️ *Mídia das boas-vindas removida.*');

    return;
  }

  const source = mediaSourceOf(commandCtx.message?.message);

  if (!source) {
    await commandCtx.reply(
      `${MEDIA_HELP}\n\nUso: responda a uma imagem/vídeo com ${prefix()}midiabv.\n\n${statusText({ store, mediaStore, groupJid })}`,
    );

    return;
  }

  const bytes = await commandCtx.whatsapp.downloadMedia(source.content, {
    maxBytes: config.maxMediaBytes,
  });

  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    await commandCtx.reply('⚠️ Não consegui ler essa mídia. Tente outra.');

    return;
  }

  if (bytes.length > config.maxMediaBytes) {
    await commandCtx.reply(
      `⚠️ A mídia passou de ${formatBytes(config.maxMediaBytes)}. Envie uma menor.`,
    );

    return;
  }

  mediaStore.set(groupJid, { type: source.type, mimetype: source.mimetype, data: bytes });

  await commandCtx.reply(
    `✅ *Mídia das boas-vindas salva:* ${mediaLabel(source)} (${formatBytes(bytes.length)}).`,
  );
}

function createRunHandler({ ctx, store, mediaStore, command, config, prefix }) {
  return async function run(commandCtx) {
    const groupJid = commandCtx.chat?.jid;

    if (!groupJid) return;

    try {
      if (command.handler === 'toggle') {
        await toggle({ commandCtx, store, mediaStore, groupJid });
        return;
      }

      if (command.handler === 'text') {
        await configureText({ commandCtx, store, mediaStore, groupJid, config, prefix });
        return;
      }

      await configureMedia({ commandCtx, store, mediaStore, groupJid, config, prefix });
    } catch (error) {
      ctx.logger?.error?.(`[bemvindo] ${command.name}: ${error?.message ?? error}`);
      await commandCtx.reply('⚠️ Não consegui configurar as boas-vindas agora.');
    }
  };
}

/** Plugin factory; `mediaStore` is injectable for tests. */
export function createBemvindoPlugin(deps = {}) {
  return {
    async setup(ctx) {
      const config = readConfig(ctx);
      const store = createWelcomeStore({ db: ctx.db });
      const mediaStore = deps.mediaStore ?? createMediaStore({ db: ctx.db });
      const prefix = () => ctx.bot?.settings?.()?.commandPrefix ?? '!';

      ctx.events.on(
        'group.participants.add',
        createWelcomeHandler({
          store,
          mediaStore,
          whatsapp: ctx.whatsapp,
          bot: ctx.bot,
          logger: ctx.logger,
        }),
      );

      for (const command of COMMANDS) {
        ctx.commands.register({
          name: command.name,
          aliases: command.aliases,
          description: command.description,
          tutorial: command.tutorial,
          usage: command.usage,
          examples: command.examples,
          menu: 'adm',
          section: 'Ativações',
          scope: 'group',
          permission: 'group_admin',
          cooldownMs: config.cooldownMs,
          run: createRunHandler({ ctx, store, mediaStore, command, config, prefix }),
        });
      }
    },
  };
}

export default createBemvindoPlugin();
