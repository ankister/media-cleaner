import type { DB } from "../db.js";
import { JellyfinClient } from "./jellyfin.js";
import { PlexClient } from "./plex.js";
import type { MediaServerClient, ServerRow, ServerType } from "./types.js";

export function createClient(type: ServerType, url: string, token: string): MediaServerClient {
  return type === "plex" ? new PlexClient(url, token) : new JellyfinClient(url, token);
}

const cache = new Map<string, MediaServerClient>();

export function clientFor(row: ServerRow): MediaServerClient {
  const key = `${row.id}|${row.type}|${row.url}|${row.token}`;
  let c = cache.get(key);
  if (!c) {
    c = createClient(row.type, row.url, row.token);
    cache.set(key, c);
  }
  return c;
}

export function listServers(db: DB, enabledOnly = false): ServerRow[] {
  return db.prepare(`SELECT * FROM servers ${enabledOnly ? "WHERE enabled = 1" : ""} ORDER BY id`).all() as ServerRow[];
}

export function getServer(db: DB, id: number): ServerRow | undefined {
  return db.prepare("SELECT * FROM servers WHERE id = ?").get(id) as ServerRow | undefined;
}
