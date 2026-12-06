import { detectLink } from './links.js';

/** Reduces a JID (PN, LID or device-suffixed) to its stable local part. */
export function normalizeJid(value) {
  return String(value ?? '')
    .split('@')[0]
    .split(':')[0]
    .trim();
}

export function isSameUser(left, right) {
  const a = normalizeJid(left);

  return a !== '' && a === normalizeJid(right);
}

/** Whether the text starts with the bot command prefix. */
export function isCommandText(text, prefix) {
  if (typeof prefix !== 'string' || prefix === '') return false;

  return String(text ?? '').trimStart().startsWith(prefix);
}

function participantMatches(participant, target) {
  return [
    participant?.jid,
    participant?.lid,
    participant?.lidJid,
    participant?.phoneNumber,
    participant?.phoneJid,
  ]
    .filter((jid) => typeof jid === 'string' && jid !== '')
    .some((jid) => normalizeJid(jid) === target);
}

function participantIsAdmin(participant) {
  return (
    participant?.isAdmin === true ||
    participant?.isSuperAdmin === true ||
    participant?.admin === 'admin' ||
    participant?.admin === 'superadmin' ||
    participant?.type === 'admin' ||
    participant?.type === 'superadmin'
  );
}

/**
 * Resolves whether the sender is an admin/creator.
 * Fails safe: when metadata is unavailable, treats the sender as admin so the
 * plugin never removes someone it cannot verify.
 */
export async function senderIsAdmin({ whatsapp, groupJid, senderJid, logger }) {
  const target = normalizeJid(senderJid);

  if (target === '') return true;

  try {
    const metadata = await whatsapp.getGroupMetadata(groupJid);
    const participants = Array.isArray(metadata?.participants) ? metadata.participants : null;

    if (!participants) return true;

    const participant = participants.find((item) => participantMatches(item, target));

    return participant ? participantIsAdmin(participant) : false;
  } catch (error) {
    logger?.warn?.(`[antilink] falha ao consultar admins: ${error?.message ?? error}`);
    return true;
  }
}

function isOwner(senderJid, settings) {
  const owners = Array.isArray(settings?.ownerJids) ? settings.ownerJids : [];

  return owners.some((jid) => isSameUser(jid, senderJid));
}

/** Every JID variant the sender may have in the event (PN, LID, alt). */
function senderCandidates(data) {
  return [
    data?.sender?.jid,
    data?.raw?.key?.participant,
    data?.raw?.key?.participantAlt,
    data?.raw?.key?.participantPn,
  ].filter((jid) => typeof jid === 'string' && jid !== '');
}

async function revokeMessage({ whatsapp, logger, groupJid, event }) {
  try {
    await whatsapp.revoke(groupJid, event);
    return true;
  } catch (error) {
    logger?.warn?.(`[antilink] falha ao apagar a mensagem: ${error?.message ?? error}`);
    return false;
  }
}

async function removeMember({ whatsapp, logger, groupJid, senderJid }) {
  try {
    const results = await whatsapp.groups.remove(groupJid, [senderJid]);
    const result = Array.isArray(results) ? results[0] : null;

    if (result && result.status && result.status !== 'ok') {
      logger?.warn?.(
        `[antilink] WhatsApp recusou remover ${senderJid}: ${result.status} (${result.code ?? '?'})`,
      );
      return false;
    }

    return true;
  } catch (error) {
    logger?.warn?.(`[antilink] falha ao remover ${senderJid}: ${error?.message ?? error}`);
    return false;
  }
}

async function notify({ whatsapp, logger, groupJid, senderJid, action }) {
  const removed = action === 'remove';
  const text = removed
    ? `🚫 @${normalizeJid(senderJid)} foi removido por enviar link.`
    : '🔗 Link removido.';
  const options = removed ? { mentions: [senderJid] } : undefined;

  try {
    await whatsapp.send(groupJid, text, options);
  } catch (error) {
    logger?.warn?.(`[antilink] falha ao avisar o grupo: ${error?.message ?? error}`);
  }
}

/**
 * Applies the per-group action and reports what actually happened.
 * @returns {'remove'|'delete'|null}
 */
export async function punish({ whatsapp, logger, groupJid, senderJid, event, action = 'both' }) {
  const remove = action === 'both' || action === 'remove';
  const deleteMessage = action === 'both' || action === 'delete';

  if (!remove && !deleteMessage) return null;

  const deleted = deleteMessage ? await revokeMessage({ whatsapp, logger, groupJid, event }) : false;

  if (!remove) return deleted ? 'delete' : null;

  const removed = await removeMember({ whatsapp, logger, groupJid, senderJid });

  if (!removed) return deleted ? 'delete' : null;

  return 'remove';
}

/** Builds the `message.received` listener. */
export function createMessageHandler({ store, whatsapp, logger, getSettings }) {
  return async function onMessage(data) {
    if (!data?.isGroup || data.fromMe === true) return;

    const groupJid = data.chat?.jid;
    const senderJid = data.sender?.jid;

    if (!groupJid || !senderJid) return;

    const state = store.read(groupJid);

    if (!state.all && !state.group && !state.channel) return;

    const text = typeof data.text === 'string' ? data.text : '';

    if (text === '') return;

    const settings = getSettings?.() ?? {};

    if (isCommandText(text, settings.commandPrefix)) return;
    if (!detectLink(text, state)) return;

    const candidates = senderCandidates(data);
    const selfJid = whatsapp.getSelfJid?.();

    if (selfJid && candidates.some((jid) => isSameUser(selfJid, jid))) return;
    if (candidates.some((jid) => isOwner(jid, settings))) return;
    if (await senderIsAdmin({ whatsapp, groupJid, senderJid, logger })) return;

    const performed = await punish({
      whatsapp,
      logger,
      groupJid,
      senderJid,
      event: data.raw,
      action: state.action,
    });

    if (performed) await notify({ whatsapp, logger, groupJid, senderJid, action: performed });
  };
}
