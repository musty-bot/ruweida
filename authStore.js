import Database from 'better-sqlite3';
import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';

export async function useSqliteAuthState({ dbPath }) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS creds (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS keys (
      section TEXT NOT NULL,
      id TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (section, id)
    );
  `);

  const readJson = (row) => row ? JSON.parse(row.value, BufferJSON.reviver) : null;
  const writeJson = (name, value) => db.prepare(
    'INSERT INTO creds(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value'
  ).run(name, JSON.stringify(value, BufferJSON.replacer));

  let creds = readJson(db.prepare('SELECT value FROM creds WHERE name=?').get('creds'));
  if (!creds) {
    creds = initAuthCreds();
    writeJson('creds', creds);
  }

  const state = {
    creds,
    keys: {
      get: async (section, ids) => {
        const out = {};
        const select = db.prepare('SELECT id,value FROM keys WHERE section=? AND id=?');
        for (const id of ids) {
          const row = select.get(section, id);
          if (!row) continue;
          let value = JSON.parse(row.value, BufferJSON.reviver);
          if (value && section === 'pre-key') {
            value = proto.PreKeyRecord.fromObject(value);
          }
          out[id] = value;
        }
        return out;
      },
      set: async (entries) => {
        const transaction = db.transaction(() => {
          const upsert = db.prepare(
            'INSERT INTO keys(section,id,value) VALUES (?,?,?) ON CONFLICT(section,id) DO UPDATE SET value=excluded.value'
          );
          const remove = db.prepare('DELETE FROM keys WHERE section=? AND id=?');
          for (const [section, values] of Object.entries(entries)) {
            for (const [id, value] of Object.entries(values)) {
              if (value) upsert.run(section, id, JSON.stringify(value, BufferJSON.replacer));
              else remove.run(section, id);
            }
          }
        });
        transaction();
      }
    }
  };

  const saveCreds = () => writeJson('creds', state.creds);

  return { state, saveCreds, db };
}
