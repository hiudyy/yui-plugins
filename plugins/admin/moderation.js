import {
  findParticipant,
  formatInviteLink,
  imageSourceOf,
  isSameUser,
  normalizeJid,
  parseGroupState,
  resolveTarget,
} from './helpers.js';

const USAGE = Object.freeze({
  ban: 'ban <@membro|número|responder>',
  desban: 'desban <@membro|número|responder>',
  promover: 'promover <@membro|número|responder>',
  rebaixar: 'rebaixar <@membro|número|responder>',
  gp: 'gp a|f',
  linkgp: 'linkgp',
  nomegp: 'nomegp <novo nome>',
  descgp: 'descgp <nova descrição>',
  fotogp: 'fotogp (responda a uma imagem)',
});

const GROUP_ONLY = '⚠️ Este comando só funciona em grupos.';

function userLabel(jid) {
  return normalizeJid(jid) || 'membro';
}

function createUsage(bot) {
  return function usage(ctx, name) {
    const prefix = bot?.settings?.()?.commandPrefix ?? '!';

    return ctx.reply(`⚠️ Use: ${prefix}${USAGE[name]}`);
  };
}

function actionFailure(error) {
  const text = String(error?.message ?? '').toLowerCase();

  if (/(not-authorized|forbidden|\b403\b)/.test(text)) {
    return 'preciso ser admin do grupo para isso';
  }

  if (/(not-found|\b404\b)/.test(text)) return 'o membro não está mais no grupo';
  if (/(rate|too many|\b429\b)/.test(text)) return 'o WhatsApp pediu para esperar um pouco';

  return 'erro inesperado';
}

async function reportFailure(ctx, label, error) {
  ctx.logger?.warn?.(`[admin] ${label}: ${error?.message ?? error}`);
  await ctx.reply(`⚠️ Não consegui ${label}: ${actionFailure(error)}.`);
}

async function requireGroup(ctx) {
  if (ctx.chat?.isGroup && ctx.chat.jid) return ctx.chat.jid;

  await ctx.reply(GROUP_ONLY);
  return null;
}

function targetOf(ctx) {
  return resolveTarget({ message: ctx.message?.message, rawArgs: ctx.rawArgs });
}

async function resolveMember(ctx, name, usage) {
  const target = targetOf(ctx);

  if (!target) {
    await usage(ctx, name);
    return null;
  }

  if (isSameUser(target, ctx.sender?.jid)) {
    await ctx.reply('🚫 Você não pode usar este comando em si mesmo.');
    return null;
  }

  const self = ctx.whatsapp?.getSelfJid?.();

  if (self && isSameUser(target, self)) {
    await ctx.reply('🚫 Não posso usar este comando em mim mesma.');
    return null;
  }

  return target;
}

async function applyParticipantAction(ctx, action, target, success) {
  const groupJid = await requireGroup(ctx);

  if (!groupJid) return;

  try {
    const results = await ctx.whatsapp.groups[action](groupJid, [target]);
    const result = Array.isArray(results) ? results[0] : null;

    if (result && result.status !== 'ok') {
      await ctx.reply(`⚠️ O WhatsApp recusou a ação (código ${result.code ?? 'desconhecido'}).`);
      return;
    }

    await ctx.reply(success(userLabel(target)));
  } catch (error) {
    await reportFailure(ctx, 'executar a ação', error);
  }
}

function createBanHandler({ banStore, usage }) {
  return async function ban(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    const target = await resolveMember(ctx, 'ban', usage);

    if (!target) return;

    banStore.add(groupJid, target);

    await applyParticipantAction(
      ctx,
      'remove',
      target,
      (user) => `🚫 *${user}* foi banido do grupo.`,
    );
  };
}

function createDesbanHandler({ banStore, usage }) {
  return async function desban(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    const target = targetOf(ctx);

    if (!target) return usage(ctx, 'desban');

    const removed = banStore.remove(groupJid, target);

    await ctx.reply(
      removed
        ? `✅ *${userLabel(target)}* não está mais banido.`
        : `ℹ️ *${userLabel(target)}* não estava banido.`,
    );
  };
}

function createPromoverHandler({ usage }) {
  return async function promover(ctx) {
    const target = await resolveMember(ctx, 'promover', usage);

    if (!target) return;

    await applyParticipantAction(
      ctx,
      'promote',
      target,
      (user) => `✅ *${user}* agora é admin.`,
    );
  };
}

function createRebaixarHandler({ usage }) {
  return async function rebaixar(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    const target = await resolveMember(ctx, 'rebaixar', usage);

    if (!target) return;

    try {
      const metadata = await ctx.whatsapp.groups.metadata(groupJid);
      const participant = findParticipant(metadata, target);

      if (participant?.isSuperAdmin) {
        await ctx.reply('🚫 Não posso rebaixar o criador do grupo.');
        return;
      }
    } catch (error) {
      await reportFailure(ctx, 'consultar o grupo', error);
      return;
    }

    await applyParticipantAction(
      ctx,
      'demote',
      target,
      (user) => `✅ *${user}* não é mais admin.`,
    );
  };
}

function createGpHandler({ usage }) {
  return async function gp(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    const state = parseGroupState(ctx.rawArgs);

    if (state === 'invalid') return usage(ctx, 'gp');

    try {
      if (state === null) {
        const metadata = await ctx.whatsapp.groups.metadata(groupJid);

        await ctx.reply(
          metadata?.announce
            ? '🔒 Grupo fechado: só admins podem falar. Use *gp a* para abrir.'
            : '🔓 Grupo aberto: todos podem falar. Use *gp f* para fechar.',
        );
        return;
      }

      const setSetting = ctx.whatsapp.raw?.group?.setSetting;

      if (typeof setSetting !== 'function') {
        throw new Error('setSetting indisponível');
      }

      await setSetting.call(ctx.whatsapp.raw.group, groupJid, 'announcement', state === 'closed');

      await ctx.reply(
        state === 'closed'
          ? '🔒 Grupo fechado: só admins podem falar.'
          : '🔓 Grupo aberto: todos podem falar.',
      );
    } catch (error) {
      await reportFailure(ctx, 'alterar o grupo', error);
    }
  };
}

function createLinkHandler() {
  return async function linkgp(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    try {
      const code = await ctx.whatsapp.groups.inviteCode(groupJid);
      const link = formatInviteLink(code);

      if (!link) throw new Error('código de convite vazio');

      await ctx.reply(`🔗 Link do grupo:\n${link}`);
    } catch (error) {
      await reportFailure(ctx, 'obter o link', error);
    }
  };
}

function createNomeHandler({ config, usage }) {
  return async function nomegp(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    const name = String(ctx.rawArgs ?? '').trim();

    try {
      if (name === '') {
        const metadata = await ctx.whatsapp.groups.metadata(groupJid);

        await ctx.reply(
          `📛 Nome atual: *${metadata?.subject ?? 'sem nome'}*\nUse *nomegp <novo nome>*.`,
        );
        return;
      }

      if (name.length > config.maxNameLength) {
        await ctx.reply(`⚠️ O nome deve ter no máximo ${config.maxNameLength} caracteres.`);
        return;
      }

      await ctx.whatsapp.groups.setSubject(groupJid, name);
      await ctx.reply(`📛 Nome do grupo atualizado para *${name}*.`);
    } catch (error) {
      await reportFailure(ctx, 'alterar o nome', error);
    }
  };
}

function createDescHandler({ config }) {
  return async function descgp(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    const description = String(ctx.rawArgs ?? '').trim();

    try {
      if (description === '') {
        const metadata = await ctx.whatsapp.groups.metadata(groupJid);

        await ctx.reply(
          `📝 Descrição atual:\n${metadata?.desc?.trim() || '_sem descrição_'}\nUse *descgp <nova descrição>*.`,
        );
        return;
      }

      if (description.length > config.maxDescriptionLength) {
        await ctx.reply(
          `⚠️ A descrição deve ter no máximo ${config.maxDescriptionLength} caracteres.`,
        );
        return;
      }

      await ctx.whatsapp.groups.setDescription(groupJid, description);
      await ctx.reply('📝 Descrição do grupo atualizada.');
    } catch (error) {
      await reportFailure(ctx, 'alterar a descrição', error);
    }
  };
}

function createFotoHandler({ usage }) {
  return async function fotogp(ctx) {
    const groupJid = await requireGroup(ctx);

    if (!groupJid) return;

    const source = imageSourceOf(ctx.message?.message);

    if (!source) return usage(ctx, 'fotogp');

    try {
      const setPicture = ctx.whatsapp.raw?.profile?.setProfilePicture;

      if (typeof setPicture !== 'function') {
        throw new Error('setProfilePicture indisponível');
      }

      const bytes = await ctx.whatsapp.downloadMedia(source);

      await setPicture.call(ctx.whatsapp.raw.profile, bytes, groupJid);
      await ctx.reply('🖼️ Foto do grupo atualizada.');
    } catch (error) {
      await reportFailure(ctx, 'alterar a foto', error);
    }
  };
}

/** Builds every command handler with its dependencies injected. */
export function createAdminHandlers({ config = {}, banStore, bot } = {}) {
  if (!banStore) throw new TypeError('createAdminHandlers: banStore é obrigatório.');

  const usage = createUsage(bot);

  return Object.freeze({
    ban: createBanHandler({ banStore, usage }),
    desban: createDesbanHandler({ banStore, usage }),
    promover: createPromoverHandler({ usage }),
    rebaixar: createRebaixarHandler({ usage }),
    gp: createGpHandler({ usage }),
    linkgp: createLinkHandler(),
    nomegp: createNomeHandler({ config, usage }),
    descgp: createDescHandler({ config }),
    fotogp: createFotoHandler({ usage }),
  });
}
