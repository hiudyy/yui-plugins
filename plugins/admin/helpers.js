const MAX_UNWRAP_DEPTH = 8;
const PHONE_PATTERN = /^\d{10,15}$/;

const OPEN_VALUES = new Set(['a', 'abre', 'abrir', 'aberto', 'on', '1']);
const CLOSED_VALUES = new Set(['f', 'fecha', 'fechar', 'fechado', 'off', '0']);

/** Reduces a JID (PN, LID or device-suffixed) to its stable local part. */
export function normalizeJid(value) {
  return String(value ?? '')
    .split('@')[0]
    .split(':')[0]
    .trim();
}

/** Compares two JIDs by their normalized local part. */
export function isSameUser(left, right) {
  const a = normalizeJid(left);
  const b = normalizeJid(right);

  return a !== '' && a === b;
}

/** Unwraps ephemeral/view-once/document-with-caption containers. */
export function unwrapMessage(message) {
  let current = message;
  let depth = 0;

  while (current && depth < MAX_UNWRAP_DEPTH) {
    const inner =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.documentWithCaptionMessage?.message;

    if (!inner) break;

    current = inner;
    depth += 1;
  }

  return current;
}

/** Returns the `contextInfo` that carries mentions and quoted messages. */
export function contextInfoOf(message) {
  const inner = unwrapMessage(message) ?? {};

  return (
    inner.extendedTextMessage?.contextInfo ??
    inner.imageMessage?.contextInfo ??
    inner.videoMessage?.contextInfo ??
    inner.audioMessage?.contextInfo ??
    inner.documentMessage?.contextInfo ??
    null
  );
}

function jidFromArgument(rawArgs) {
  const value = String(rawArgs ?? '').trim().split(/\s+/)[0];

  if (!value) return null;

  if (value.includes('@')) {
    const [user, server] = value.split('@');

    return user && server ? `${user}@${server}` : null;
  }

  const digits = value.replace(/\D/g, '');

  return PHONE_PATTERN.test(digits) ? `${digits}@s.whatsapp.net` : null;
}

/**
 * Resolves the command target: mention first, then the quoted message author,
 * then a phone number/JID typed as the first argument.
 */
export function resolveTarget({ message, rawArgs }) {
  const info = contextInfoOf(message);
  const mention = info?.mentionedJid?.find((jid) => typeof jid === 'string' && jid !== '');
  const quoted = info?.quotedMessage ? info.participant : null;

  return mention ?? quoted ?? jidFromArgument(rawArgs) ?? null;
}

/**
 * Parses the `a`/`f` argument of `gp`.
 * Returns `null` for no argument, `'open'`/`'closed'` for a valid one and
 * `'invalid'` otherwise.
 */
export function parseGroupState(rawArgs) {
  const value = String(rawArgs ?? '').trim().toLowerCase();

  if (value === '') return null;
  if (OPEN_VALUES.has(value)) return 'open';
  if (CLOSED_VALUES.has(value)) return 'closed';

  return 'invalid';
}

/** Builds a chat.whatsapp.com link from an invite code. */
export function formatInviteLink(code) {
  const value = String(code ?? '').trim();

  return value === '' ? null : `https://chat.whatsapp.com/${value}`;
}

/** Picks the image to use in `fotogp` (quoted first, then the current message). */
export function imageSourceOf(message) {
  const info = contextInfoOf(message);

  if (info?.quotedMessage) {
    const quoted = unwrapMessage(info.quotedMessage);

    if (quoted?.imageMessage) return quoted;
  }

  const current = unwrapMessage(message);

  return current?.imageMessage ? current : null;
}

/** Finds a participant by JID or phone number in group metadata. */
export function findParticipant(metadata, jid) {
  const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];
  const target = normalizeJid(jid);

  if (target === '') return null;

  return (
    participants.find(
      (participant) =>
        normalizeJid(participant?.jid) === target ||
        normalizeJid(participant?.phoneJid) === target ||
        normalizeJid(participant?.phoneNumber) === target,
    ) ?? null
  );
}

/** Shortens text to `max` characters (no ellipsis; used for limits). */
export function truncate(text, max) {
  const value = String(text ?? '');

  return value.length <= max ? value : value.slice(0, max);
}
