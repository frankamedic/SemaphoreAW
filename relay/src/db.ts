import { Database } from "bun:sqlite";
import { resolve } from "node:path";

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS conversations (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL CHECK (type IN ('direct','group')),
  peer_uuid    TEXT,
  peer_number  TEXT,
  group_id     TEXT,
  title        TEXT NOT NULL DEFAULT '',
  last_ts      INTEGER NOT NULL DEFAULT 0,
  last_preview TEXT NOT NULL DEFAULT '',
  unread_count INTEGER NOT NULL DEFAULT 0,
  muted        INTEGER NOT NULL DEFAULT 0,
  seq          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS conversations_seq ON conversations(seq);
CREATE INDEX IF NOT EXISTS conversations_peer_uuid ON conversations(peer_uuid);
CREATE INDEX IF NOT EXISTS conversations_peer_number ON conversations(peer_number);
CREATE INDEX IF NOT EXISTS conversations_group ON conversations(group_id);

CREATE TABLE IF NOT EXISTS messages (
  id           TEXT PRIMARY KEY,
  conv_id      TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  author       TEXT NOT NULL,
  author_name  TEXT,
  outgoing     INTEGER NOT NULL DEFAULT 0,
  body         TEXT NOT NULL DEFAULT '',
  quote_ts     INTEGER,
  quote_author TEXT,
  quote_text   TEXT,
  status       TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  edited       INTEGER NOT NULL DEFAULT 0,
  expires_in   INTEGER,
  expires_at   INTEGER,
  client_id    TEXT,
  seq          INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conv_ts ON messages(conv_id, ts);
CREATE INDEX IF NOT EXISTS messages_seq ON messages(seq);
CREATE INDEX IF NOT EXISTS messages_expires ON messages(expires_at) WHERE expires_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS messages_client_id ON messages(client_id) WHERE client_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS attachments (
  id          TEXT PRIMARY KEY,
  msg_id      TEXT NOT NULL,
  idx         INTEGER NOT NULL DEFAULT 0,
  mime        TEXT,
  filename    TEXT,
  size        INTEGER,
  width       INTEGER,
  height      INTEGER,
  is_voice    INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  local_path  TEXT,
  fetched_at  INTEGER
);
CREATE INDEX IF NOT EXISTS attachments_msg ON attachments(msg_id);

CREATE TABLE IF NOT EXISTS reactions (
  msg_id  TEXT NOT NULL,
  author  TEXT NOT NULL,
  emoji   TEXT NOT NULL,
  ts      INTEGER NOT NULL,
  PRIMARY KEY (msg_id, author)
);

CREATE TABLE IF NOT EXISTS tombstones (
  kind TEXT NOT NULL CHECK (kind IN ('conversation','message')),
  id   TEXT NOT NULL,
  seq  INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS tombstones_seq ON tombstones(seq);

CREATE TABLE IF NOT EXISTS contacts (
  key          TEXT PRIMARY KEY,
  uuid         TEXT,
  number       TEXT,
  name         TEXT,
  username     TEXT,
  is_contact   INTEGER NOT NULL DEFAULT 1,
  blocked      INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS contacts_uuid ON contacts(uuid);
CREATE INDEX IF NOT EXISTS contacts_number ON contacts(number);

CREATE TABLE IF NOT EXISTS groups (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL DEFAULT '',
  member_count INTEGER NOT NULL DEFAULT 0,
  is_member    INTEGER NOT NULL DEFAULT 1,
  blocked      INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  token      TEXT PRIMARY KEY,
  env        TEXT NOT NULL CHECK (env IN ('sandbox','production')),
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
`;

export function openDb(dataDir: string, filename = "semaphore.db"): Database {
  const path = filename === ":memory:" ? ":memory:" : resolve(dataDir, filename);
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  const row = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | null;
  if (!row) {
    db.query("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    db.query("INSERT OR IGNORE INTO meta(key, value) VALUES ('seq', '0')").run();
    db.query("INSERT OR IGNORE INTO meta(key, value) VALUES ('tombstone_floor', '0')").run();
  }
  return db;
}

export function getMeta(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string | null } | null;
  return row?.value ?? null;
}

export function setMeta(db: Database, key: string, value: string | null) {
  db.query("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** Monotonic change counter used as the watch's sync cursor. */
export function nextSeq(db: Database): number {
  const row = db.query("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq' RETURNING CAST(value AS INTEGER) AS seq").get() as { seq: number };
  return row.seq;
}

export function currentSeq(db: Database): number {
  return Number(getMeta(db, "seq") ?? 0);
}
