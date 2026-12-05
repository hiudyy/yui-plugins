/** Common top-level domains used to spot bare links without a scheme. */
const BARE_TLDS = [
  'com', 'net', 'org', 'br', 'io', 'me', 'gg', 'ly', 'co', 'app', 'dev', 'tv',
  'info', 'xyz', 'link', 'site', 'online', 'store', 'shop', 'club', 'ai', 'to',
  'cc', 'ws', 'so', 'fm', 'edu', 'gov', 'biz', 'pro', 'vip', 'art', 'blog',
  'cloud', 'digital', 'live', 'ltd', 'media', 'network', 'news', 'one', 'page',
  'press', 'pub', 'red', 'run', 'tech', 'today', 'tools', 'top', 'website', 'wiki',
  'work', 'world', 'zone', 'dog', 'uk', 'us', 'pt', 'de', 'fr', 'jp', 'cn', 'ru',
  'in', 'au', 'ca', 'es', 'it', 'nl', 'se', 'no', 'fi', 'dk', 'pl', 'ar', 'mx',
  'cl', 'be', 'ee', 'gl', 'is', 'ie', 'nz', 'za',
].join('|');

/** Hosts that are links even when pasted without a scheme. */
const KNOWN_HOSTS = [
  'chat\\.whatsapp\\.com',
  'wa\\.me',
  'whatsapp\\.com\\/channel',
  't\\.me',
  'telegram\\.me',
  'discord\\.(?:gg|com\\/invite)',
  'youtu\\.be',
  'youtube\\.com',
  'instagram\\.com',
  'tiktok\\.com',
  'facebook\\.com',
  'twitter\\.com',
  'x\\.com',
  'spotify\\.com',
  'github\\.com',
  'linktr\\.ee',
].join('|');

const SCHEME_LINK = /(?:https?:\/\/|www\.)[^\s<>"']+/i;
const KNOWN_HOST_LINK = new RegExp(`(?<![\\w@.-])(?:${KNOWN_HOSTS})\\b`, 'i');
const BARE_DOMAIN_LINK = new RegExp(
  `(?<![\\w@.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${BARE_TLDS})(?![a-z0-9-])(?:\\/[^\\s<>"']*)?`,
  'i',
);

/** WhatsApp group invite links (`chat.whatsapp.com/<code>`). */
export const GROUP_LINK = /(?:https?:\/\/)?(?:www\.)?chat\.whatsapp\.com\/[A-Za-z0-9_-]+/i;

/** WhatsApp channel links (`whatsapp.com/channel/<id>`). */
export const CHANNEL_LINK = /(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\/[A-Za-z0-9_-]+/i;

const ANY_LINK_PATTERNS = Object.freeze([SCHEME_LINK, KNOWN_HOST_LINK, BARE_DOMAIN_LINK]);

function asText(value) {
  return typeof value === 'string' ? value : '';
}

/** Whether the text contains any kind of link. */
export function hasAnyLink(text) {
  const value = asText(text);

  return value !== '' && ANY_LINK_PATTERNS.some((pattern) => pattern.test(value));
}

export function isGroupLink(text) {
  return GROUP_LINK.test(asText(text));
}

export function isChannelLink(text) {
  return CHANNEL_LINK.test(asText(text));
}

/**
 * Returns the first enabled filter that matches the text.
 * `all` covers any link; `group`/`channel` are targeted subsets.
 */
export function detectLink(text, { all = false, group = false, channel = false } = {}) {
  const value = asText(text);

  if (value === '') return null;
  if (all && hasAnyLink(value)) return 'all';
  if (group && isGroupLink(value)) return 'group';
  if (channel && isChannelLink(value)) return 'channel';

  return null;
}
