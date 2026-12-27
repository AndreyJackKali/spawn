// One atomic conditional write protects the guest data AND its mobility fence.
// Unresolved records must stay fenced even when a browser cookie disappears.
export function createMemoryStore(max = 2048) {
  const rows = new Map();
  return {
    async read(key) {
      return structuredClone(rows.get(key) ?? null);
    },
    async pending(after, end, limit) {
      return [...rows.keys()].filter(id => id > after && id < end && rows.get(id).deleteAfter === null)
        .sort().slice(0, limit);
    },
    async compareAndSet(key, expected, row) {
      if ((rows.get(key)?.version ?? null) !== expected) return false;
      if (expected === null && rows.size >= max) {
        for (const [id, value] of rows) {
          if (value.deleteAfter !== null && value.deleteAfter < Date.now()) rows.delete(id);
        }
        if (rows.size >= max) throw new Error('Demo session capacity reached');
      }
      rows.set(key, structuredClone(row));
      return true;
    },
  };
}

export const sessionSchema = `CREATE TABLE IF NOT EXISTS xwib_sessions (
  id TEXT PRIMARY KEY, version TEXT NOT NULL, data TEXT NOT NULL, delete_after INTEGER
)`;
const select = 'SELECT data FROM xwib_sessions WHERE id = ?';
const insert = `INSERT INTO xwib_sessions (id,version,data,delete_after)
  VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`;
const update = `UPDATE xwib_sessions SET version=?, data=?, delete_after=?
  WHERE id=? AND version=?`;
const purge = 'DELETE FROM xwib_sessions WHERE delete_after <= ?';
const scan = `SELECT id FROM xwib_sessions
  WHERE id > ? AND id < ? AND delete_after IS NULL ORDER BY id LIMIT ?`;

function params(key, expected, row) {
  const values = [row.version, JSON.stringify(row), row.deleteAfter];
  return expected === null ? [key, ...values] : [...values, key, expected];
}

// Supply a synchronous SQLite connection (e.g. node:sqlite DatabaseSync).
// Opening the database, setting permissions and scheduling cleanup belong to the host.
export function createSqliteStore(database) {
  database.exec(sessionSchema);
  const get = database.prepare(select);
  const add = database.prepare(insert);
  const replace = database.prepare(update);
  const remove = database.prepare(purge);
  const pending = database.prepare(scan);
  return {
    async read(key) {
      const data = get.get(key)?.data;
      return data ? JSON.parse(data) : null;
    },
    async compareAndSet(key, expected, row) {
      const result = (expected === null ? add : replace).run(...params(key, expected, row));
      return Number(result.changes) === 1;
    },
    async pending(after, end, limit) {
      return pending.all(after, end, limit).map(row => row.id);
    },
    purgeExpired() { return Number(remove.run(Date.now()).changes); },
  };
}

// Cloudflare D1. Apply sessionSchema as a migration before accepting visitors.
// A primary read prevents a stale replica from reporting local ownership.
export function createD1Store(database) {
  return {
    async read(key) {
      const primary = database.withSession('first-primary');
      const data = await primary.prepare(select).bind(key).first('data');
      return data === null ? null : JSON.parse(data);
    },
    async compareAndSet(key, expected, row) {
      const result = await database.prepare(expected === null ? insert : update)
        .bind(...params(key, expected, row)).run();
      return result.meta.changes === 1;
    },
    async pending(after, end, limit) {
      const primary = database.withSession('first-primary');
      const { results } = await primary.prepare(scan).bind(after, end, limit).all();
      return results.map(row => row.id);
    },
    async purgeExpired() {
      const result = await database.prepare(purge).bind(Date.now()).run();
      return result.meta.changes;
    },
  };
}
