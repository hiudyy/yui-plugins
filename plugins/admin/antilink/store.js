const KEY_PREFIX = 'antilink:';
const ACTIONS = new Set(['both', 'remove', 'delete']);
const FIELDS = new Set(['all', 'group', 'channel']);

function normalizeState(value) {
  return Object.freeze({
    all: value?.all === true,
    group: value?.group === true,
    channel: value?.channel === true,
    action: ACTIONS.has(value?.action) ? value.action : 'both',
  });
}

function requireKv(db) {
  const kv = db?.kv;

  if (!kv || typeof kv.get !== 'function' || typeof kv.set !== 'function') {
    throw new TypeError('createAntilinkStore: db.kv é obrigatório.');
  }

  return kv;
}

/** Per-group antilink state persisted in the plugin KV store. */
export function createAntilinkStore({ db } = {}) {
  const kv = requireKv(db);
  const keyOf = (groupJid) => `${KEY_PREFIX}${groupJid}`;

  function read(groupJid) {
    return normalizeState(kv.get(keyOf(groupJid), null));
  }

  function write(groupJid, state) {
    const next = normalizeState(state);

    kv.set(keyOf(groupJid), {
      all: next.all,
      group: next.group,
      channel: next.channel,
      action: next.action,
    });

    return next;
  }

  function toggle(groupJid, field) {
    if (!FIELDS.has(field)) throw new TypeError(`campo inválido: ${field}`);

    const current = read(groupJid);

    return write(groupJid, { ...current, [field]: !current[field] });
  }

  function setAction(groupJid, action) {
    if (!ACTIONS.has(action)) throw new TypeError(`ação inválida: ${action}`);

    return write(groupJid, { ...read(groupJid), action });
  }

  return Object.freeze({ read, write, toggle, setAction });
}
