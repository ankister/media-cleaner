import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL
  );

  CREATE TABLE auth_sessions (
    token TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK (type IN ('plex','jellyfin')),
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    token TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    libraries TEXT,            -- JSON array of library ids to monitor, NULL = all movie/show libraries
    last_sync_at INTEGER,
    history_cursor INTEGER,    -- Plex: last imported viewedAt (unix s)
    created_at INTEGER NOT NULL
  );

  CREATE TABLE media_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('movie','show')),
    title TEXT NOT NULL,
    year INTEGER,
    added_at INTEGER,          -- ms, earliest across servers
    last_watched_at INTEGER,   -- ms, latest across servers/users
    last_watched_by TEXT,
    size_bytes INTEGER,
    excluded INTEGER NOT NULL DEFAULT 0,
    exclude_reason TEXT,
    excluded_at INTEGER,
    removed_at INTEGER,        -- set when the item disappeared from every server
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_media_kind ON media_items(kind);

  CREATE TABLE media_guids (
    guid TEXT PRIMARY KEY,
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE
  );
  CREATE INDEX idx_guids_media ON media_guids(media_id);

  CREATE TABLE media_refs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,
    library_id TEXT NOT NULL,
    library_name TEXT,
    thumb TEXT,
    added_at INTEGER,
    last_seen_at INTEGER NOT NULL,
    UNIQUE (server_id, external_id)
  );
  CREATE INDEX idx_refs_media ON media_refs(media_id);

  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,
    name TEXT NOT NULL,
    UNIQUE (server_id, external_id)
  );

  -- Latest play per (server, user, movie-or-show), whatever its origin
  CREATE TABLE watch_marks (
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    user_external_id TEXT NOT NULL,
    item_external_id TEXT NOT NULL,
    last_played_at INTEGER NOT NULL,
    PRIMARY KEY (server_id, user_external_id, item_external_id)
  );
  CREATE INDEX idx_marks_item ON watch_marks(server_id, item_external_id);

  CREATE TABLE history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('live','import')),
    session_key TEXT,
    user_external_id TEXT,
    user_name TEXT,
    media_type TEXT NOT NULL,            -- movie | episode
    item_external_id TEXT,               -- movie or episode id
    parent_external_id TEXT,             -- movie id or show id (used for cleanup)
    title TEXT NOT NULL,
    grandparent_title TEXT,
    season INTEGER,
    episode INTEGER,
    year INTEGER,
    thumb TEXT,
    player TEXT,
    device TEXT,
    platform TEXT,
    product TEXT,
    ip TEXT,
    play_method TEXT,                    -- direct play | direct stream | transcode
    started_at INTEGER NOT NULL,
    stopped_at INTEGER,
    duration_ms INTEGER,
    watched_ms INTEGER,
    progress INTEGER                     -- percent 0-100
  );
  CREATE UNIQUE INDEX idx_history_import ON history(server_id, source, user_external_id, item_external_id, started_at);
  CREATE INDEX idx_history_started ON history(started_at);

  CREATE TABLE candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending','deleting','deleted','kept','failed','dismissed')),
    reference_at INTEGER NOT NULL,
    reference_type TEXT NOT NULL CHECK (reference_type IN ('added','watched')),
    detected_at INTEGER NOT NULL,
    decided_at INTEGER,
    keep_until INTEGER,
    error TEXT
  );
  CREATE INDEX idx_candidates_media ON candidates(media_id);
  CREATE INDEX idx_candidates_status ON candidates(status);

  CREATE TABLE deletion_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    year INTEGER,
    size_bytes INTEGER,
    deleted_at INTEGER NOT NULL,
    details TEXT
  );

  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    body TEXT,
    read INTEGER NOT NULL DEFAULT 0
  );
  `,
  // v2: URLs saved without a scheme by v0.1 ("192.168.1.55:32400") are fixed by the app on read;
  // normalise the stored value too so the settings page shows the real address.
  `
  UPDATE servers SET url = 'http://' || TRIM(url) WHERE TRIM(url) NOT LIKE 'http://%' AND TRIM(url) NOT LIKE 'https://%';
  UPDATE servers SET url = RTRIM(TRIM(url), '/');
  `,
  // v3: size on disk as seen by each server; media_items.size_bytes is derived from it.
  `
  ALTER TABLE media_refs ADD COLUMN size_bytes INTEGER;
  `,
  // v4: whether the files of a Jellyfin entry still exist (see library/files.ts).
  `
  ALTER TABLE media_refs ADD COLUMN files_state TEXT;
  ALTER TABLE media_refs ADD COLUMN files_missing INTEGER;
  ALTER TABLE media_refs ADD COLUMN files_total INTEGER;
  `,
  // v5: when a media appears in (or comes back to) a library already followed, date of the sync that did
  // not have it yet. Servers can report an older date, taken from the files: added_at never goes below.
  `
  ALTER TABLE media_items ADD COLUMN absent_at INTEGER;
  `,
  // v6: WebDAV connections of the file explorer.
  `
  CREATE TABLE webdav_servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    password TEXT NOT NULL DEFAULT '',
    insecure INTEGER NOT NULL DEFAULT 0,  -- accept a self-signed certificate
    created_at INTEGER NOT NULL
  );
  `,
  // v7: media present on Plex or Jellyfin only (see notify/single-server.ts).
  `
  ALTER TABLE media_items ADD COLUMN single_on TEXT;
  ALTER TABLE media_items ADD COLUMN single_since INTEGER;       -- first sync that saw it there only
  ALTER TABLE media_items ADD COLUMN single_notified_at INTEGER;
  `,
];

export function openDb(file = path.join(config.dataDir, "media-cleaner.db")): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
