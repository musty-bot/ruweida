import Database from 'better-sqlite3';

export function openFeedDb(dbPath = 'ruweida.db') {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS statuses (
      id TEXT NOT NULL,
      source TEXT NOT NULL,
      participant TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      posted_at INTEGER,
      viewed_at INTEGER,
      reaction TEXT,
      key_json TEXT,
      PRIMARY KEY (id, source)
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_statuses_posted ON statuses(posted_at DESC);
    CREATE INDEX IF NOT EXISTS idx_statuses_source ON statuses(source);
    CREATE INDEX IF NOT EXISTS idx_statuses_participant_viewed ON statuses(participant, viewed_at);
    CREATE TABLE IF NOT EXISTS burners (
      source TEXT PRIMARY KEY,
      display_name TEXT,
      joined_at INTEGER,
      last_seen INTEGER,
      paired_at INTEGER,
      pairing_method TEXT,
      needs_repair INTEGER DEFAULT 0
    );
  `);
  return db;
}
