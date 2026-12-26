import type { DB } from "../db.js";
import { getSettings } from "../settings.js";

export const DAY_MS = 24 * 3600 * 1000;

export interface EvalInput {
  addedAt: number | null;
  lastWatchedAt: number | null;
  excluded: boolean;
}

export interface EvalResult {
  eligible: boolean;
  referenceAt: number | null;
  referenceType: "added" | "watched" | null;
  daysInactive: number | null;
}

/**
 * Never watched: the clock starts at the date the item was added.
 * Watched at least once: the clock restarts at the latest play, whoever watched it and on whichever server.
 * Added again after its latest play: the servers remember the old plays, but the clock starts at the new date.
 */
export function evaluate(item: EvalInput, now: number, thresholdDays: number): EvalResult {
  const referenceAt = Math.max(item.lastWatchedAt ?? 0, item.addedAt ?? 0) || null;
  const referenceType = referenceAt === null ? null : referenceAt === item.lastWatchedAt ? "watched" : "added";
  if (referenceAt === null) return { eligible: false, referenceAt, referenceType, daysInactive: null };
  const daysInactive = Math.floor((now - referenceAt) / DAY_MS);
  return { eligible: !item.excluded && daysInactive >= thresholdDays, referenceAt, referenceType, daysInactive };
}

/** Same reference date as evaluate(), in SQL (on alias `m` = media_items). */
export const referenceAtSql = "NULLIF(MAX(COALESCE(m.last_watched_at, 0), COALESCE(m.added_at, 0)), 0)";

interface MediaRow {
  id: number;
  title: string;
  kind: string;
  year: number | null;
  added_at: number | null;
  last_watched_at: number | null;
  excluded: number;
  size_bytes: number | null;
}

interface CandidateRow {
  id: number;
  media_id: number;
  status: string;
  keep_until: number | null;
}

export interface NewCandidate {
  mediaId: number;
  title: string;
  kind: string;
  year: number | null;
  daysInactive: number;
  referenceType: "added" | "watched";
  sizeBytes: number | null;
}

const OPEN = new Set(["pending", "deleting", "failed"]);

function latestCandidates(db: DB, mediaId?: number): Map<number, CandidateRow> {
  const rows = db
    .prepare(
      `SELECT c.* FROM candidates c
       JOIN (SELECT media_id, MAX(id) AS id FROM candidates ${mediaId ? "WHERE media_id = @mediaId" : ""} GROUP BY media_id) l ON l.id = c.id`,
    )
    .all(mediaId ? { mediaId } : {}) as CandidateRow[];
  return new Map(rows.map((r) => [r.media_id, r]));
}

/** Creates pending proposals for newly eligible items and withdraws the ones that are no longer eligible. */
export function runEvaluation(db: DB, now = Date.now(), mediaId?: number): NewCandidate[] {
  const { thresholdDays } = getSettings(db);
  const items = db
    .prepare(`SELECT * FROM media_items WHERE removed_at IS NULL ${mediaId ? "AND id = @mediaId" : ""}`)
    .all(mediaId ? { mediaId } : {}) as MediaRow[];
  const latest = latestCandidates(db, mediaId);
  const created: NewCandidate[] = [];

  const insert = db.prepare(
    "INSERT INTO candidates (media_id, status, reference_at, reference_type, detected_at) VALUES (?, 'pending', ?, ?, ?)",
  );
  const updateRef = db.prepare("UPDATE candidates SET reference_at = ?, reference_type = ? WHERE id = ?");
  const withdraw = db.prepare(
    "UPDATE candidates SET status = 'dismissed', decided_at = ?, error = ? WHERE id = ? AND status IN ('pending','failed')",
  );

  db.transaction(() => {
    for (const m of items) {
      const r = evaluate({ addedAt: m.added_at, lastWatchedAt: m.last_watched_at, excluded: !!m.excluded }, now, thresholdDays);
      const c = latest.get(m.id);
      const open = c && OPEN.has(c.status);
      if (r.eligible) {
        if (open) {
          updateRef.run(r.referenceAt, r.referenceType, c.id);
          continue;
        }
        if (c?.status === "kept" && c.keep_until && c.keep_until > now) continue;
        insert.run(m.id, r.referenceAt, r.referenceType, now);
        created.push({
          mediaId: m.id,
          title: m.title,
          kind: m.kind,
          year: m.year,
          daysInactive: r.daysInactive!,
          referenceType: r.referenceType!,
          sizeBytes: m.size_bytes,
        });
      } else if (open && c.status !== "deleting") {
        withdraw.run(now, m.excluded ? "Exclu de la surveillance" : "Visionné ou ajouté récemment, ou délai modifié", c.id);
      }
    }
    // Items gone from every server can no longer be deleted by us.
    db.prepare(
      `UPDATE candidates SET status = 'dismissed', decided_at = ?, error = 'Média introuvable sur les serveurs'
       WHERE status IN ('pending','failed') AND media_id IN (SELECT id FROM media_items WHERE removed_at IS NOT NULL)`,
    ).run(now);
  })();
  return created;
}
