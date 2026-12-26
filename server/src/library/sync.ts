import type { FastifyBaseLogger } from "fastify";
import type { DB } from "../db.js";
import { clientFor, listServers } from "../servers/registry.js";
import type { LibraryItem, ServerRow, WatchImport } from "../servers/types.js";
import { checkServerFiles } from "./files.js";
import { runEvaluation, type NewCandidate } from "../cleanup/engine.js";

/** Plex reports the owner's own lastViewedAt on each item; we keep it under this pseudo user. */
export const ITEM_LEVEL_USER = "__item__";
/** After a deletion, ignore the item on servers that have not rescanned yet. */
const DELETED_GRACE_MS = 7 * 24 * 3600 * 1000;

export function titleKey(kind: string, title: string, year: number | null) {
  const norm = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return `${kind}|title:${norm}|${year ?? ""}`;
}

/**
 * Decides which media an already known entry belongs to. Usually the one it is attached to, but the
 * identification can be corrected on the server afterwards: the entry must then join the matching film
 * of the other server (or leave the one it was wrongly merged with).
 * Returns undefined when a new media has to be created.
 */
function reassociate(
  db: DB,
  ref: { id: number; media_id: number },
  item: LibraryItem,
  strongGuids: string[],
  weakGuid: string,
  now: number,
): number | undefined {
  const current = ref.media_id;
  if (!strongGuids.length) return current;
  const owner = db.prepare("SELECT media_id FROM media_guids WHERE guid = ?");
  const ownerOf = (g: string) => (owner.get(g) as { media_id: number } | undefined)?.media_id;
  const hasRefs = db.prepare("SELECT 1 FROM media_refs WHERE media_id = ? AND id <> ?");
  const hits = [...new Set(strongGuids.map(ownerOf))].filter((id) => id !== undefined);
  const alone = !hasRefs.get(current, ref.id);
  const others = hits.filter((id) => id !== current);
  const live = others.find((id) => hasRefs.get(id, ref.id));

  // Same identification as before. An entry left alone still joins a media sharing one of its ids.
  if (hits.includes(current) && !(alone && live)) return current;

  const target = live ?? others[0] ?? ownerOf(weakGuid);
  if (target === current) return current;
  if (!target) {
    if (!alone) return undefined;
    // Nothing else matches: the media keeps its history but takes its new identity.
    db.prepare("DELETE FROM media_guids WHERE media_id = ?").run(current);
    db.prepare("UPDATE media_items SET title = ?, year = ? WHERE id = ?").run(item.title, item.year, current);
    return current;
  }
  if (alone) {
    const move = db.prepare("UPDATE media_guids SET media_id = ? WHERE guid = ? AND media_id = ?");
    for (const g of [...strongGuids, weakGuid]) move.run(target, g, current);
    carryProtection(db, current, target, now);
  }
  return target;
}

function notBefore(addedAt: number | null, absentAt: number | null) {
  return absentAt === null ? addedAt : Math.max(addedAt ?? 0, absentAt);
}

/** No server has it any more. An entry Jellyfin kept although its files are gone does not count. */
function isGone(db: DB, mediaId: number) {
  return !db.prepare("SELECT 1 FROM media_refs WHERE media_id = ? AND COALESCE(files_state, '') NOT IN ('missing', 'empty')").get(mediaId);
}

/** An exclusion or a "keep" decided on the absorbed media must keep protecting the files. */
function carryProtection(db: DB, from: number, to: number, now: number) {
  db.prepare(
    `UPDATE media_items SET excluded = 1, exclude_reason = f.exclude_reason, excluded_at = f.excluded_at
     FROM (SELECT exclude_reason, excluded_at FROM media_items WHERE id = @from AND excluded = 1) AS f
     WHERE media_items.id = @to AND media_items.excluded = 0`,
  ).run({ from, to });
  const latest = db.prepare("SELECT * FROM candidates WHERE media_id = ? ORDER BY id DESC LIMIT 1");
  const kept = latest.get(from) as any;
  if (kept?.status !== "kept" || !(kept.keep_until > now)) return;
  const cur = latest.get(to) as any;
  if (cur?.status === "deleting" || (cur?.status === "kept" && cur.keep_until >= kept.keep_until)) return;
  db.prepare("UPDATE candidates SET status = 'dismissed', decided_at = ?, error = 'Gardé' WHERE media_id = ? AND status IN ('pending','failed')").run(now, to);
  db.prepare(
    "INSERT INTO candidates (media_id, status, reference_at, reference_type, detected_at, decided_at, keep_until) VALUES (?, 'kept', ?, ?, ?, ?, ?)",
  ).run(to, kept.reference_at, kept.reference_type, kept.detected_at, kept.decided_at, kept.keep_until);
}

/**
 * `absentAt`: date of the previous sync, when this library was already followed at that time. A media that
 * no server had then has been added since, whatever date the server reports.
 */
export function upsertItem(
  db: DB,
  serverId: number,
  lib: { id: string; name: string },
  item: LibraryItem,
  now: number,
  absentAt: number | null = null,
): number {
  const ref = db.prepare("SELECT id, media_id FROM media_refs WHERE server_id = ? AND external_id = ?").get(serverId, item.externalId) as
    | { id: number; media_id: number }
    | undefined;
  const strongGuids = item.guids.map((g) => `${item.kind}|${g}`);
  const weakGuid = titleKey(item.kind, item.title, item.year);

  let mediaId = ref ? reassociate(db, ref, item, strongGuids, weakGuid, now) : undefined;
  if (!mediaId) {
    const find = db.prepare("SELECT media_id FROM media_guids WHERE guid = ?");
    for (const g of [...strongGuids, weakGuid]) {
      const hit = find.get(g) as { media_id: number } | undefined;
      if (hit) {
        mediaId = hit.media_id;
        break;
      }
    }
  }
  if (!mediaId) {
    // An entry already known that changes identity is not an arrival.
    const absent = ref ? null : absentAt;
    mediaId = db
      .prepare(
        "INSERT INTO media_items (kind, title, year, added_at, absent_at, size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(item.kind, item.title, item.year, notBefore(item.addedAt, absent), absent, item.sizeBytes, now, now).lastInsertRowid as number;
  } else {
    // Back after having disappeared from every server: the previous dates no longer apply.
    if (!ref && isGone(db, mediaId)) db.prepare("UPDATE media_items SET added_at = NULL, absent_at = ? WHERE id = ?").run(absentAt, mediaId);
    const { absent_at } = db.prepare("SELECT absent_at FROM media_items WHERE id = ?").get(mediaId) as { absent_at: number | null };
    db.prepare(
      `UPDATE media_items SET
         added_at = CASE WHEN added_at IS NULL OR (@added IS NOT NULL AND @added < added_at) THEN @added ELSE added_at END,
         year = COALESCE(year, @year),
         updated_at = @now
       WHERE id = @id`,
    ).run({ added: notBefore(item.addedAt, absent_at), year: item.year, now, id: mediaId });
  }

  const addGuid = db.prepare("INSERT OR IGNORE INTO media_guids (guid, media_id) VALUES (?, ?)");
  for (const g of [...strongGuids, weakGuid]) addGuid.run(g, mediaId);

  if (ref) {
    db.prepare(
      "UPDATE media_refs SET media_id = ?, library_id = ?, library_name = ?, thumb = ?, added_at = ?, size_bytes = COALESCE(?, size_bytes), last_seen_at = ? WHERE id = ?",
    ).run(mediaId, lib.id, lib.name, item.thumb, item.addedAt, item.sizeBytes, now, ref.id);
  } else {
    db.prepare(
      "INSERT INTO media_refs (media_id, server_id, external_id, library_id, library_name, thumb, added_at, size_bytes, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(mediaId, serverId, item.externalId, lib.id, lib.name, item.thumb, item.addedAt, item.sizeBytes, now);
  }
  if (item.lastViewedAt) upsertMark(db, serverId, ITEM_LEVEL_USER, item.externalId, item.lastViewedAt);
  return mediaId;
}

/**
 * Disk usage of each media. Plex and Jellyfin read the same files, so servers are not added up:
 * entries of one server are summed (e.g. HD and 4K libraries), then the largest server total is kept.
 */
export function recomputeSizes(db: DB) {
  db.prepare(
    `WITH per_server AS (SELECT media_id, SUM(size_bytes) AS total FROM media_refs GROUP BY media_id, server_id),
          sizes AS (SELECT media_id, MAX(total) AS total FROM per_server GROUP BY media_id)
     UPDATE media_items SET size_bytes = sizes.total FROM sizes WHERE sizes.media_id = media_items.id AND sizes.total IS NOT NULL`,
  ).run();
}

export function upsertMark(db: DB, serverId: number, userId: string, itemId: string, playedAt: number) {
  db.prepare(
    `INSERT INTO watch_marks (server_id, user_external_id, item_external_id, last_played_at) VALUES (?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET last_played_at = MAX(last_played_at, excluded.last_played_at)`,
  ).run(serverId, userId, itemId, playedAt);
}

export function upsertUser(db: DB, serverId: number, externalId: string, name: string) {
  db.prepare("INSERT INTO users (server_id, external_id, name) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name").run(
    serverId,
    externalId,
    name,
  );
}

export function applyWatchImport(db: DB, serverId: number, data: WatchImport) {
  const insertPlay = db.prepare(
    `INSERT OR IGNORE INTO history (server_id, source, user_external_id, user_name, media_type, item_external_id, parent_external_id,
       title, grandparent_title, season, episode, year, thumb, device, player, platform, play_method, watched_ms, started_at, stopped_at)
     VALUES (?, 'import', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    const seen = new Set<string>();
    for (const m of data.marks) {
      if (!seen.has(m.userExternalId)) {
        upsertUser(db, serverId, m.userExternalId, m.userName);
        seen.add(m.userExternalId);
      }
      upsertMark(db, serverId, m.userExternalId, m.itemExternalId, m.playedAt);
    }
    for (const p of data.plays) {
      insertPlay.run(
        serverId,
        p.userExternalId,
        p.userName,
        p.mediaType,
        p.episodeExternalId ?? p.itemExternalId,
        p.itemExternalId,
        p.title,
        p.grandparentTitle,
        p.season,
        p.episode,
        p.year,
        p.thumb,
        p.device,
        p.player ?? null,
        p.platform ?? null,
        p.playMethod ?? null,
        p.watchedMs ?? null,
        p.playedAt,
        p.playedAt + (p.watchedMs ?? 0),
      );
    }
  })();
}

/** Recomputes last_watched_at / last_watched_by from every server's watch marks. */
export function recomputeLastWatched(db: DB, mediaId?: number) {
  const rows = db
    .prepare(
      `SELECT r.media_id, w.last_played_at, COALESCE(u.name, CASE WHEN w.user_external_id = '${ITEM_LEVEL_USER}' THEN s.name END) AS who
       FROM media_refs r
       JOIN watch_marks w ON w.server_id = r.server_id AND w.item_external_id = r.external_id
       JOIN servers s ON s.id = r.server_id
       LEFT JOIN users u ON u.server_id = w.server_id AND u.external_id = w.user_external_id
       ${mediaId ? "WHERE r.media_id = @mediaId" : ""}`,
    )
    .all(mediaId ? { mediaId } : {}) as { media_id: number; last_played_at: number; who: string | null }[];
  const best = new Map<number, { at: number; who: string | null }>();
  for (const r of rows) {
    const cur = best.get(r.media_id);
    if (!cur || r.last_played_at > cur.at) best.set(r.media_id, { at: r.last_played_at, who: r.who });
  }
  db.transaction(() => {
    if (mediaId) {
      const b = best.get(mediaId);
      db.prepare("UPDATE media_items SET last_watched_at = ?, last_watched_by = ? WHERE id = ?").run(b?.at ?? null, b?.who ?? null, mediaId);
      return;
    }
    db.prepare("UPDATE media_items SET last_watched_at = NULL, last_watched_by = NULL").run();
    const upd = db.prepare("UPDATE media_items SET last_watched_at = ?, last_watched_by = ? WHERE id = ?");
    for (const [id, b] of best) upd.run(b.at, b.who, id);
  })();
}

export function updateRemoved(db: DB, now: number) {
  db.prepare(
    `UPDATE media_items SET removed_at = CASE
       WHEN NOT EXISTS (SELECT 1 FROM media_refs r WHERE r.media_id = media_items.id) THEN COALESCE(removed_at, @now)
       WHEN EXISTS (SELECT 1 FROM candidates c WHERE c.media_id = media_items.id AND c.status = 'deleted' AND c.decided_at > @grace) THEN removed_at
       ELSE NULL END`,
  ).run({ now, grace: now - DELETED_GRACE_MS });
}

export interface SyncReport {
  startedAt: number;
  finishedAt: number;
  servers: { id: number; name: string; items: number; marks: number; plays: number; error?: string; historyError?: string; filesError?: string }[];
  newCandidates: NewCandidate[];
}

async function syncLibraries(db: DB, server: ServerRow, now: number, log: FastifyBaseLogger) {
  const client = clientFor(server);
  const selected: string[] | null = server.libraries ? JSON.parse(server.libraries) : null;
  const libraries = (await client.getLibraries()).filter((l) => !selected || selected.includes(l.id));
  let count = 0;
  for (const lib of libraries) {
    const items = await client.getItems(lib);
    if (lib.kind === "show") {
      // Sizes are informative only: a failure keeps the previous ones and must not fail the sync.
      try {
        const sizes = await client.getShowSizes(lib);
        for (const item of items) item.sizeBytes = sizes.get(item.externalId) ?? 0;
      } catch (err) {
        log.warn({ err, server: server.name, library: lib.name }, "show sizes unavailable");
      }
    }
    db.transaction(() => {
      const followed = db.prepare("SELECT 1 FROM media_refs WHERE server_id = ? AND library_id = ? LIMIT 1").get(server.id, lib.id);
      const absentAt = followed ? server.last_sync_at : null;
      for (const item of items) upsertItem(db, server.id, lib, item, now, absentAt);
      db.prepare("DELETE FROM media_refs WHERE server_id = ? AND library_id = ? AND last_seen_at < ?").run(server.id, lib.id, now);
    })();
    count += items.length;
    log.info({ server: server.name, library: lib.name, items: items.length }, "library synced");
  }
  // Libraries no longer monitored (or removed from the server).
  const ids = libraries.map((l) => l.id);
  db.prepare(`DELETE FROM media_refs WHERE server_id = ? AND library_id NOT IN (${ids.map(() => "?").join(",") || "''"})`).run(
    server.id,
    ...ids,
  );
  recomputeSizes(db);
  return count;
}

/** Imports the watch history. Independent from the library step so one failing does not hide the other. */
async function syncHistory(db: DB, server: ServerRow, log: FastifyBaseLogger) {
  const watch = await clientFor(server).getWatchData(server.history_cursor);
  const before = (db.prepare("SELECT COUNT(*) AS n FROM history WHERE server_id = ? AND source = 'import'").get(server.id) as { n: number }).n;
  applyWatchImport(db, server.id, watch);
  const after = (db.prepare("SELECT COUNT(*) AS n FROM history WHERE server_id = ? AND source = 'import'").get(server.id) as { n: number }).n;
  db.prepare("UPDATE servers SET history_cursor = COALESCE(?, history_cursor) WHERE id = ?").run(watch.cursor ?? null, server.id);
  log.info({ server: server.name, marks: watch.marks.length, newPlays: after - before }, "history imported");
  return { marks: watch.marks.length, plays: after - before };
}

let running: Promise<SyncReport> | null = null;
let correction: Promise<unknown> = Promise.resolve();

/**
 * Runs a correction of the library that must not overlap a sync, which could write back
 * what it read before the correction. A sync requested meanwhile waits for its end.
 */
export function withoutSync<T>(fn: () => Promise<T>): Promise<T> {
  if (running) return Promise.reject(new Error("Une synchronisation est en cours, réessayez dans un instant"));
  const p = correction.then(fn);
  correction = p.catch(() => {});
  return p;
}
export let lastReport: SyncReport | null = null;

export function isSyncRunning() {
  return running !== null;
}

/** Full cycle: libraries, watch history, then cleanup evaluation. Concurrent calls share the same run. */
export function syncAll(db: DB, log: FastifyBaseLogger): Promise<SyncReport> {
  if (running) return running;
  running = (async () => {
    await correction;
    const now = Date.now();
    const report: SyncReport = { startedAt: now, finishedAt: 0, servers: [], newCandidates: [] };
    for (const server of listServers(db, true)) {
      const entry: SyncReport["servers"][number] = { id: server.id, name: server.name, items: 0, marks: 0, plays: 0 };
      try {
        entry.items = await syncLibraries(db, server, now, log);
      } catch (err) {
        log.error({ err, server: server.name }, "library sync failed");
        entry.error = (err as Error).message;
      }
      try {
        Object.assign(entry, await syncHistory(db, server, log));
      } catch (err) {
        log.error({ err, server: server.name }, "history import failed");
        entry.historyError = (err as Error).message;
      }
      if (!entry.error) db.prepare("UPDATE servers SET last_sync_at = ? WHERE id = ?").run(now, server.id);
      report.servers.push(entry);
    }
    updateRemoved(db, now);
    recomputeLastWatched(db);
    // Once every server is read: the check relies on what Plex has. Informative only, like the sizes.
    for (const server of listServers(db, true)) {
      const entry = report.servers.find((s) => s.id === server.id);
      if (!entry || entry.error) continue;
      try {
        await checkServerFiles(db, server, log);
      } catch (err) {
        log.warn({ err, server: server.name }, "files check failed");
        entry.filesError = (err as Error).message;
      }
    }
    // Do not evaluate on partial data: a failed server could hide recent plays.
    if (report.servers.length > 0 && report.servers.every((s) => !s.error && !s.historyError)) report.newCandidates = runEvaluation(db, now);
    report.finishedAt = Date.now();
    lastReport = report;
    return report;
  })().finally(() => {
    running = null;
  });
  return running;
}
