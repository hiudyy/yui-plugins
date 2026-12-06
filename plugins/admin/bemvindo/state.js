const KEY_PREFIX = 'bemvindo:';

function normalizeState(value) {
  const text = typeof value?.text === 'string' && value.text.trim() !== '' ? value.text : null;

  return Object.freeze({
    enabled: value?.enabled === true,
    text,
  });
}

function requireKv(db) {
  const kv = db?.kv;

  if (!kv || typeof kv.get !== 'function' || typeof kv.set !== 'function') {
    throw new TypeError('createWelcomeStore: db.kv é obrigatório.');
  }

  return kv;
}

/** Per-group welcome state persisted in the plugin KV store. */
export function createWelcomeStore({ db } = {}) {
  const kv = requireKv(db);
  const keyOf = (groupJid) => `${KEY_PREFIX}${groupJid}`;

  function read(groupJid) {
    return normalizeState(kv.get(keyOf(groupJid), null));
  }

  function write(groupJid, state) {
    const next = normalizeState(state);

    kv.set(keyOf(groupJid), { enabled: next.enabled, text: next.text });

    return next;
  }

  function toggle(groupJid) {
    const current = read(groupJid);

    return write(groupJid, { ...current, enabled: !current.enabled });
  }

  function setText(groupJid, text) {
    return write(groupJid, { ...read(groupJid), text });
  }

  function clearText(groupJid) {
    return write(groupJid, { ...read(groupJid), text: null });
  }

  return Object.freeze({ read, write, toggle, setText, clearText });
}
