import { normalizeJid } from './helpers.js';

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS {{prefix}}bans (
    group_jid TEXT NOT NULL,
    user_jid TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_jid, user_jid)
  )
`;

const INSERT_BAN = `
  INSERT OR IGNORE INTO {{prefix}}bans (group_jid, user_jid, created_at)
  VALUES (?, ?, ?)
`;

const DELETE_BAN = `
  DELETE FROM {{prefix}}bans WHERE group_jid = ? AND user_jid = ?
`;

const SELECT_BANS = `
  SELECT user_jid FROM {{prefix}}bans WHERE group_jid = ?
`;

/**
 * Persistent per-group ban list. JIDs are stored by their normalized local
 * part so a PN and a LID that refer to the same user still match.
 */
export function createBanStore({ db } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('createBanStore: db é obrigatório.');
  }

  db.exec(CREATE_TABLE);

  const insert = db.prepare(INSERT_BAN);
  const remove = db.prepare(DELETE_BAN);
  const select = db.prepare(SELECT_BANS);

  function list(groupJid) {
    return select.all(groupJid).map((row) => row.user_jid);
  }

  return Object.freeze({
    add(groupJid, userJid, now = Date.now()) {
      const target = normalizeJid(userJid);

      if (!groupJid || target === '') return false;

      insert.run(groupJid, target, now);
      return true;
    },
    remove(groupJid, userJid) {
      const target = normalizeJid(userJid);

      if (!groupJid || target === '') return false;

      return remove.run(groupJid, target).changes > 0;
    },
    list,
    isBanned(groupJid, userJids) {
      const banned = new Set(list(groupJid));
      const candidates = Array.isArray(userJids) ? userJids : [userJids];

      return candidates.some((jid) => banned.has(normalizeJid(jid)));
    },
  });
}
