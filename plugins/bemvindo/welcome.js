const MAX_UNWRAP_DEPTH = 8;
const CAPTION_LIMIT = 1024;

export const MAX_TEXT_LENGTH = 4096;

export const DEFAULT_TEXT = [
  '👋 *Bem-vindo(a)!*',
  '',
  '#mencao#',
  '🏠 Grupo: *#nomegp#*',
  '👥 Membros: *#membros#*',
  '',
  '✨ Leia a descrição: #desc#',
].join('\n');

const PLACEHOLDERS = Object.freeze([
  ['#numerodele#', (values) => values.mentions],
  ['#mencao#', (values) => values.mentions],
  ['#menção#', (values) => values.mentions],
  ['#membros#', (values) => values.memberCount],
  ['#totalmembros#', (values) => values.memberCount],
  ['#nomegp#', (values) => values.groupName],
  ['#nomedogp#', (values) => values.groupName],
  ['#grupo#', (values) => values.groupName],
  ['#desc#', (values) => values.description],
  ['#descricao#', (values) => values.description],
  ['#descrição#', (values) => values.description],
  ['#nome#', (values) => values.firstName],
  ['#bot#', (values) => values.botName],
  ['#data#', (values) => values.date],
  ['#hora#', (values) => values.time],
]);

const REPLACERS = new Map(PLACEHOLDERS.map(([key, resolve]) => [key.toLowerCase(), resolve]));

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PLACEHOLDER_PATTERN = new RegExp(
  [...REPLACERS.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|'),
  'gi',
);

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

function unwrapMessage(message) {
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

function contextInfoOf(message) {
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

function mediaOf(content) {
  const image = content?.imageMessage;

  if (image) {
    return Object.freeze({
      type: 'image',
      mimetype: typeof image.mimetype === 'string' && image.mimetype !== '' ? image.mimetype : 'image/jpeg',
      content,
    });
  }

  const video = content?.videoMessage;

  if (video) {
    return Object.freeze({
      type: 'video',
      mimetype: typeof video.mimetype === 'string' && video.mimetype !== '' ? video.mimetype : 'video/mp4',
      content,
    });
  }

  return null;
}

/** Finds the media to save: quoted message first, then the current one. */
export function mediaSourceOf(message) {
  const info = contextInfoOf(message);

  if (info?.quotedMessage) {
    const quoted = mediaOf(unwrapMessage(info.quotedMessage));

    if (quoted) return quoted;
  }

  return mediaOf(unwrapMessage(message));
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDate(now) {
  return `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`;
}

function formatTime(now) {
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** JIDs used both for the `@` tokens and the `mentions` option. */
export function mentionJids(participants = []) {
  const seen = new Set();

  for (const participant of participants) {
    const jid = participant?.phoneJid || participant?.jid;

    if (typeof jid === 'string' && jid !== '') seen.add(jid);
  }

  return Object.freeze([...seen]);
}

function displayNameOf(participant, fallbackJid) {
  const name = typeof participant?.displayName === 'string' ? participant.displayName.trim() : '';

  return name !== '' ? name : normalizeJid(fallbackJid) || 'membro';
}

/** Resolves every placeholder value for one welcome message. */
export function buildWelcomeValues({ participants = [], metadata = null, botName = 'Yui', now = new Date() } = {}) {
  const jids = mentionJids(participants);
  const labels = participants
    .map((participant) => normalizeJid(participant?.phoneJid || participant?.jid))
    .filter((user) => user !== '')
    .map((user) => `@${user}`);
  const memberCount = Array.isArray(metadata?.participants) ? metadata.participants.length : null;

  return Object.freeze({
    mentions: labels.join(', '),
    memberCount: memberCount === null ? '?' : String(memberCount),
    groupName:
      typeof metadata?.subject === 'string' && metadata.subject.trim() !== ''
        ? metadata.subject.trim()
        : 'o grupo',
    description:
      typeof metadata?.desc === 'string' && metadata.desc.trim() !== '' ? metadata.desc.trim() : 'Nenhuma',
    firstName: displayNameOf(participants[0], jids[0]),
    botName: typeof botName === 'string' && botName !== '' ? botName : 'Yui',
    date: formatDate(now),
    time: formatTime(now),
  });
}

/** Replaces the welcome placeholders; unknown ones stay untouched. */
export function renderWelcome(template, values) {
  const source = typeof template === 'string' && template.trim() !== '' ? template : DEFAULT_TEXT;

  return source.replace(PLACEHOLDER_PATTERN, (match) => {
    const resolve = REPLACERS.get(match.toLowerCase());
    const value = resolve ? resolve(values) : undefined;

    return typeof value === 'string' && value !== '' ? value : match;
  });
}

async function sendMedia({ whatsapp, groupJid, media, options }) {
  if (media.type === 'video') {
    await whatsapp.sendVideo(groupJid, media.data, { ...options, gifPlayback: true });
    return;
  }

  await whatsapp.sendImage(groupJid, media.data, options);
}

/** Sends the media with the caption, falling back to text when anything fails. */
export async function deliverWelcome({ whatsapp, logger, groupJid, text, mentions = [], media = null }) {
  const options = mentions.length > 0 ? { mentions } : {};

  if (media) {
    try {
      if (text.length <= CAPTION_LIMIT) {
        await sendMedia({ whatsapp, groupJid, media, options: { ...options, caption: text } });
        return;
      }

      await sendMedia({ whatsapp, groupJid, media, options: {} });
    } catch (error) {
      logger?.warn?.(`[bemvindo] falha ao enviar a mídia: ${error?.message ?? error}`);
    }
  }

  try {
    await whatsapp.send(groupJid, text, options);
  } catch (error) {
    logger?.warn?.(`[bemvindo] falha ao enviar as boas-vindas: ${error?.message ?? error}`);
  }
}

/** Builds the `group.participants.add` listener. */
export function createWelcomeHandler({ store, mediaStore, whatsapp, bot, logger }) {
  return async function onParticipantsAdd(data) {
    try {
      const groupJid = data?.groupJid;
      const participants = Array.isArray(data?.participants)
        ? data.participants.filter((participant) => participant?.jid || participant?.phoneJid)
        : [];

      if (!groupJid || participants.length === 0) return;

      const state = store.read(groupJid);

      if (!state.enabled) return;

      const selfJid = whatsapp.getSelfJid?.();
      const targets = participants.filter(
        (participant) => !selfJid || !isSameUser(selfJid, participant.phoneJid || participant.jid),
      );

      if (targets.length === 0) return;

      let metadata = null;

      try {
        metadata = await whatsapp.getGroupMetadata(groupJid);
      } catch (error) {
        logger?.warn?.(`[bemvindo] falha ao consultar o grupo: ${error?.message ?? error}`);
      }

      const values = buildWelcomeValues({
        participants: targets,
        metadata,
        botName: bot?.name?.() ?? 'Yui',
      });
      const text = renderWelcome(state.text, values);
      const mentions = mentionJids(targets);
      const media = mediaStore.get(groupJid);

      await deliverWelcome({ whatsapp, logger, groupJid, text, mentions, media });
    } catch (error) {
      logger?.error?.(`[bemvindo] falha ao receber novos membros: ${error?.message ?? error}`);
    }
  };
}
