const TABLE = 'welcome_media';
const MEDIA_TYPES = new Set(['image', 'video']);

function requireDb(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('createMediaStore: db é obrigatório.');
  }

  return db;
}

function validateMedia({ type, mimetype, data } = {}) {
  if (!MEDIA_TYPES.has(type)) {
    throw new TypeError('mídia: type deve ser image ou video.');
  }

  if (typeof mimetype !== 'string' || mimetype.trim() === '') {
    throw new TypeError('mídia: mimetype é obrigatório.');
  }

  if (!(data instanceof Uint8Array) || data.length === 0) {
    throw new TypeError('mídia: data deve ser um Uint8Array não vazio.');
  }
}

/**
 * Stores one welcome media per group in the plugin's own SQLite table.
 * Bytes live as BLOB so the shared KV stays small.
 */
export function createMediaStore({ db, now = Date.now } = {}) {
  const database = requireDb(db);

  database.exec(`
    CREATE TABLE IF NOT EXISTS {{prefix}}${TABLE} (
      group_jid TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      mimetype TEXT NOT NULL,
      data BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  function info(groupJid) {
    const row = database
      .prepare(
        `SELECT type, mimetype, length(data) AS size, updated_at FROM {{prefix}}${TABLE} WHERE group_jid = ?`,
      )
      .get(groupJid);

    if (!row) return null;

    return Object.freeze({
      type: row.type,
      mimetype: row.mimetype,
      size: Number(row.size),
      updatedAt: Number(row.updated_at),
    });
  }

  function get(groupJid) {
    const row = database
      .prepare(`SELECT type, mimetype, data FROM {{prefix}}${TABLE} WHERE group_jid = ?`)
      .get(groupJid);

    if (!row) return null;

    return Object.freeze({
      type: row.type,
      mimetype: row.mimetype,
      data: row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data),
    });
  }

  function set(groupJid, media) {
    validateMedia(media);

    database
      .prepare(`
        INSERT INTO {{prefix}}${TABLE} (group_jid, type, mimetype, data, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(group_jid) DO UPDATE SET
          type = excluded.type,
          mimetype = excluded.mimetype,
          data = excluded.data,
          updated_at = excluded.updated_at
      `)
      .run(groupJid, media.type, media.mimetype, media.data, now());

    return info(groupJid);
  }

  function remove(groupJid) {
    database.prepare(`DELETE FROM {{prefix}}${TABLE} WHERE group_jid = ?`).run(groupJid);
  }

  return Object.freeze({ get, info, set, remove });
}
