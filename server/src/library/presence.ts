import type { DB } from "../db.js";

export type ServerKind = "plex" | "jellyfin";

/**
 * SQL condition (on alias `m` = media_items): the media is on an enabled server of type `on`
 * and on no enabled server of the other type. Plex and Jellyfin are expected to share the same files.
 */
export function onlyOnSql(on: ServerKind) {
  const other: ServerKind = on === "plex" ? "jellyfin" : "plex";
  const on_ = (t: ServerKind) =>
    `EXISTS (SELECT 1 FROM media_refs pr JOIN servers ps ON ps.id = pr.server_id WHERE pr.media_id = m.id AND ps.enabled = 1 AND ps.type = '${t}')`;
  return `(${on_(on)} AND NOT ${on_(other)})`;
}

export const onlyOnCase = `CASE WHEN ${onlyOnSql("plex")} THEN 'plex' WHEN ${onlyOnSql("jellyfin")} THEN 'jellyfin' END`;
export const onlyOnColumn = `${onlyOnCase} AS only_on`;

/** The comparison only means something once both a Plex and a Jellyfin server are enabled and synced. */
export function presenceComparable(db: DB) {
  const types = db
    .prepare("SELECT DISTINCT type FROM servers WHERE enabled = 1 AND last_sync_at IS NOT NULL")
    .all() as { type: string }[];
  return types.some((t) => t.type === "plex") && types.some((t) => t.type === "jellyfin");
}

export function presenceSummary(db: DB) {
  if (!presenceComparable(db)) return { comparable: false, onlyPlex: 0, onlyJellyfin: 0 };
  const count = (on: ServerKind) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM media_items m WHERE m.removed_at IS NULL AND ${onlyOnSql(on)}`).get() as { n: number }).n;
  return { comparable: true, onlyPlex: count("plex"), onlyJellyfin: count("jellyfin") };
}
