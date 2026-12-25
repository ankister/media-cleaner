import type { DB } from "../db.js";

const DAY_MS = 86400_000;

/** Upper bound in days since the last play; `never` is handled apart. */
export const WATCH_BUCKETS = [
  { key: "lt3m", maxDays: 90 },
  { key: "lt1y", maxDays: 365 },
  { key: "lt2y", maxDays: 730 },
  { key: "gt2y", maxDays: Infinity },
] as const;

export interface StorageBucket {
  key: string;
  showBytes: number;
  movieBytes: number;
  shows: number;
  movies: number;
}

/** Disk usage of the monitored library, for the charts. Only counts media still on a server. */
export function storageSummary(db: DB, now = Date.now(), top = 15) {
  const rows = db.prepare("SELECT kind, size_bytes, last_watched_at FROM media_items WHERE removed_at IS NULL").all() as {
    kind: "movie" | "show";
    size_bytes: number | null;
    last_watched_at: number | null;
  }[];
  const totals = { showBytes: 0, movieBytes: 0, shows: 0, movies: 0, unknown: 0 };
  const empty = (key: string): StorageBucket => ({ key, showBytes: 0, movieBytes: 0, shows: 0, movies: 0 });
  const buckets = [...WATCH_BUCKETS.map((b) => empty(b.key)), empty("never")];
  for (const r of rows) {
    const bytes = r.size_bytes ?? 0;
    if (!bytes) totals.unknown++;
    const days = r.last_watched_at === null ? null : (now - r.last_watched_at) / DAY_MS;
    const bucket = days === null ? buckets[buckets.length - 1] : buckets[WATCH_BUCKETS.findIndex((b) => days < b.maxDays)];
    for (const t of [totals, bucket]) {
      if (r.kind === "show") {
        t.shows++;
        t.showBytes += bytes;
      } else {
        t.movies++;
        t.movieBytes += bytes;
      }
    }
  }
  const largest = db.prepare(
    "SELECT id, title, year, size_bytes AS bytes FROM media_items WHERE removed_at IS NULL AND kind = ? AND size_bytes > 0 ORDER BY size_bytes DESC, title COLLATE NOCASE LIMIT ?",
  );
  const pending = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(m.size_bytes), 0) AS bytes FROM candidates c JOIN media_items m ON m.id = c.media_id
       WHERE c.status IN ('pending', 'failed') AND m.removed_at IS NULL`,
    )
    .get() as { count: number; bytes: number };
  return { totals, buckets, topShows: largest.all("show", top), topMovies: largest.all("movie", top), pending };
}
