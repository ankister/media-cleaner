import type { FastifyBaseLogger } from "fastify";
import type { DB } from "../db.js";
import { onlyOnCase, presenceComparable, type ServerKind } from "../library/presence.js";
import type { SyncReport } from "../library/sync.js";
import { getSettings } from "../settings.js";
import { record, sendTo, type Message } from "./index.js";

/**
 * The servers do not scan new files at the same moment: a media is only reported once a later sync,
 * at least this long after the first one, still finds it on a single server.
 */
const CONFIRM_MS = 30 * 60_000;
const MAX_PER_SERVER = 15;
const NAMES: Record<ServerKind, string> = { plex: "Plex", jellyfin: "Jellyfin" };

interface Row {
  id: number;
  kind: string;
  title: string;
  year: number | null;
  only_on: ServerKind;
  gone: number;
}

/** Remembers since when each media is on a single server; forgets it once the media is on both (or on none). */
export function trackSingleServer(db: DB, syncedAt: number) {
  db.prepare(
    `UPDATE media_items SET
       single_since = CASE WHEN p.only_on IS NULL THEN NULL WHEN p.only_on IS single_on THEN single_since ELSE @syncedAt END,
       single_notified_at = CASE WHEN p.only_on IS single_on THEN single_notified_at END,
       single_on = p.only_on
     FROM (SELECT m.id, CASE WHEN m.removed_at IS NULL THEN ${onlyOnCase} END AS only_on FROM media_items m) AS p
     WHERE p.id = media_items.id AND (p.only_on IS NOT NULL OR single_on IS NOT NULL)`,
  ).run({ syncedAt });
}

function buildMessage(rows: Row[]): Message {
  const lines: string[] = [];
  for (const on of ["plex", "jellyfin"] as const) {
    const list = rows.filter((r) => r.only_on === on);
    if (!list.length) continue;
    if (lines.length) lines.push("");
    lines.push(`**Uniquement sur ${NAMES[on]} (${list.length})**`);
    for (const r of list.slice(0, MAX_PER_SERVER))
      lines.push(`${r.kind === "show" ? "📺" : "🎬"} ${r.title}${r.year ? ` (${r.year})` : ""}${r.gone ? " · fichiers introuvables" : ""}`);
    if (list.length > MAX_PER_SERVER) lines.push(`… et ${list.length - MAX_PER_SERVER} autre(s)`);
  }
  const servers = new Set(rows.map((r) => r.only_on));
  return {
    title: rows.length === 1 ? `Média présent uniquement sur ${NAMES[rows[0].only_on]}` : `${rows.length} médias présents sur un seul serveur`,
    lines,
    level: "warning",
    path: servers.size === 1 ? `/library?filter=only_${rows[0].only_on}` : "/library?filter=single_server",
  };
}

let sending = false;

/**
 * To call after each sync. Tells Discord, without waiting for the summary, about the media found on Plex
 * or Jellyfin only. Each one is reported once, until it has been on both servers again.
 */
export async function alertSingleServer(db: DB, log: FastifyBaseLogger, report: SyncReport, send: typeof sendTo = sendTo) {
  // Several callers can share the same sync. After a failed one, the libraries may be half read.
  if (sending || report.servers.some((s) => s.error) || !presenceComparable(db)) return;
  trackSingleServer(db, report.startedAt);
  const s = getSettings(db);
  if (!s.discord.enabled || !s.discord.alertSingleServer) return;
  const rows = db
    .prepare(
      `SELECT m.id, m.kind, m.title, m.year, m.single_on AS only_on,
              NOT EXISTS (SELECT 1 FROM media_refs r WHERE r.media_id = m.id AND COALESCE(r.files_state, '') NOT IN ('missing', 'empty')) AS gone
       FROM media_items m
       WHERE m.single_on IS NOT NULL AND m.single_notified_at IS NULL AND m.single_since <= ?
       ORDER BY m.title COLLATE NOCASE`,
    )
    .all(report.startedAt - CONFIRM_MS) as Row[];
  if (!rows.length) return;

  const msg = buildMessage(rows);
  sending = true;
  try {
    await send("discord", s, msg);
    const mark = db.prepare("UPDATE media_items SET single_notified_at = ? WHERE id = ?");
    db.transaction(() => rows.forEach((r) => mark.run(Date.now(), r.id)))();
    record(db, { ...msg, lines: msg.lines.map((l) => l.replaceAll("**", "")) });
  } catch (err) {
    const message = (err as Error).message;
    log.error({ channel: "discord", err: message }, "notification failed");
    record(db, { title: "Alerte Discord non envoyée", lines: [msg.title, message, "Nouvel essai à la prochaine synchronisation."], level: "error" });
  } finally {
    sending = false;
  }
}
