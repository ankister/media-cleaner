import type { FastifyBaseLogger } from "fastify";
import type { DB } from "../db.js";
import { clientFor, listServers } from "../servers/registry.js";
import type { LiveSession } from "../servers/types.js";
import { recomputeLastWatched, upsertMark, upsertUser } from "../library/sync.js";
import { runEvaluation } from "../cleanup/engine.js";

/** A play counts as a "visionnage" once 10 minutes or 10 % of the item have been watched. */
export const QUALIFY_MS = 10 * 60 * 1000;
export const QUALIFY_RATIO = 0.1;
/** Do not close sessions because a server is briefly unreachable. */
const OFFLINE_GRACE_MS = 5 * 60 * 1000;

interface Active {
  serverId: number;
  serverName: string;
  historyId: number;
  session: LiveSession;
  startedAt: number;
  lastTick: number;
  watchedMs: number;
  qualified: boolean;
}

export function qualifies(watchedMs: number, durationMs: number | null) {
  return watchedMs >= QUALIFY_MS || (!!durationMs && watchedMs >= durationMs * QUALIFY_RATIO);
}

export class SessionTracker {
  private active = new Map<string, Active>();
  private lastSuccess = new Map<number, number>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  /** Rows left open by a previous run (restart, crash), resumed if the session is still playing. */
  private orphans = new Map<string, { id: number; started_at: number; watched_ms: number | null }>();

  constructor(
    private db: DB,
    private log: FastifyBaseLogger,
  ) {
    const rows = db
      .prepare("SELECT id, server_id, session_key, item_external_id, started_at, watched_ms FROM history WHERE source = 'live' AND stopped_at IS NULL")
      .all() as { id: number; server_id: number; session_key: string; item_external_id: string; started_at: number; watched_ms: number | null }[];
    for (const r of rows) this.orphans.set(`${r.server_id}:${r.session_key}:${r.item_external_id}`, r);
  }

  private closeOrphans(serverId: number | null) {
    for (const [key, r] of [...this.orphans]) {
      if (serverId !== null && !key.startsWith(`${serverId}:`)) continue;
      this.db.prepare("UPDATE history SET stopped_at = ? WHERE id = ?").run(r.started_at + (r.watched_ms ?? 0), r.id);
      this.orphans.delete(key);
    }
  }

  start(intervalSeconds: number) {
    this.stop();
    this.timer = setInterval(() => void this.tick(), intervalSeconds * 1000);
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list() {
    const types = new Map(listServers(this.db).map((s) => [s.id, s.type]));
    return [...this.active.values()].map((a) => ({
      id: `${a.serverId}:${a.session.sessionKey}`,
      serverId: a.serverId,
      serverName: a.serverName,
      serverType: types.get(a.serverId) ?? "plex",
      startedAt: a.startedAt,
      watchedMs: a.watchedMs,
      ...a.session,
    }));
  }

  /** True when someone is currently playing this movie/show on that server. */
  isPlaying(serverId: number, parentExternalId: string) {
    for (const a of this.active.values()) if (a.serverId === serverId && a.session.parentExternalId === parentExternalId) return true;
    return false;
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      for (const server of listServers(this.db, true)) {
        let sessions: LiveSession[];
        try {
          sessions = await clientFor(server).getSessions();
          this.lastSuccess.set(server.id, now);
        } catch (err) {
          this.log.warn({ server: server.name, err: (err as Error).message }, "session poll failed");
          const last = this.lastSuccess.get(server.id) ?? 0;
          if (now - last > OFFLINE_GRACE_MS) this.closeAll(server.id, now);
          continue;
        }
        this.apply(server.id, server.name, sessions, now);
      }
      // Sessions of servers that were removed or disabled.
      const ids = new Set(listServers(this.db, true).map((s) => s.id));
      for (const a of [...this.active.values()]) if (!ids.has(a.serverId)) this.close(a, now);
      for (const key of [...this.orphans.keys()]) if (!ids.has(Number(key.split(":")[0]))) this.closeOrphans(Number(key.split(":")[0]));
    } finally {
      this.ticking = false;
    }
  }

  apply(serverId: number, serverName: string, sessions: LiveSession[], now: number) {
    const seen = new Set<string>();
    for (const s of sessions) {
      const key = `${serverId}:${s.sessionKey}`;
      seen.add(key);
      let a = this.active.get(key);
      if (a && a.session.itemExternalId !== s.itemExternalId) {
        this.close(a, now); // autoplay moved to the next episode within the same session
        a = undefined;
      }
      const orphan = !a ? this.orphans.get(`${serverId}:${s.sessionKey}:${s.itemExternalId}`) : undefined;
      if (orphan) {
        this.orphans.delete(`${serverId}:${s.sessionKey}:${s.itemExternalId}`);
        const watchedMs = orphan.watched_ms ?? 0;
        a = { serverId, serverName, historyId: orphan.id, session: s, startedAt: orphan.started_at, lastTick: now, watchedMs, qualified: qualifies(watchedMs, s.durationMs) };
        this.active.set(key, a);
        continue;
      }
      if (!a) {
        upsertUser(this.db, serverId, s.userExternalId, s.userName);
        const historyId = this.db
          .prepare(
            `INSERT INTO history (server_id, source, session_key, user_external_id, user_name, media_type, item_external_id, parent_external_id,
               title, grandparent_title, season, episode, year, thumb, player, device, platform, product, ip, play_method, started_at,
               duration_ms, watched_ms, progress)
             VALUES (?, 'live', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(
            serverId,
            s.sessionKey,
            s.userExternalId,
            s.userName,
            s.mediaType,
            s.itemExternalId,
            s.parentExternalId,
            s.title,
            s.grandparentTitle,
            s.season,
            s.episode,
            s.year,
            s.thumb,
            s.player,
            s.device,
            s.platform,
            s.product,
            s.ip,
            s.playMethod,
            now,
            s.durationMs,
            progressOf(s),
          ).lastInsertRowid as number;
        a = { serverId, serverName, historyId, session: s, startedAt: now, lastTick: now, watchedMs: 0, qualified: false };
        this.active.set(key, a);
        continue;
      }
      if (a.session.state === "playing") a.watchedMs += Math.min(now - a.lastTick, 120_000);
      a.lastTick = now;
      a.session = s;
      this.db
        .prepare("UPDATE history SET watched_ms = ?, progress = ?, play_method = ?, duration_ms = COALESCE(?, duration_ms) WHERE id = ?")
        .run(a.watchedMs, progressOf(s), s.playMethod, s.durationMs, a.historyId);
      if (!a.qualified && qualifies(a.watchedMs, s.durationMs)) {
        a.qualified = true;
        this.markWatched(a, now);
      }
    }
    for (const [key, a] of [...this.active]) if (a.serverId === serverId && !seen.has(key)) this.close(a, now);
    this.closeOrphans(serverId);
  }

  private closeAll(serverId: number, now: number) {
    for (const a of [...this.active.values()]) if (a.serverId === serverId) this.close(a, now);
  }

  private close(a: Active, now: number) {
    this.active.delete(`${a.serverId}:${a.session.sessionKey}`);
    if (a.session.state === "playing") a.watchedMs += Math.min(now - a.lastTick, 120_000);
    this.db.prepare("UPDATE history SET stopped_at = ?, watched_ms = ? WHERE id = ?").run(now, a.watchedMs, a.historyId);
    if (a.qualified || qualifies(a.watchedMs, a.session.durationMs)) this.markWatched(a, now);
  }

  /** Records the play for the cleanup engine and withdraws a pending proposal right away. */
  private markWatched(a: Active, now: number) {
    upsertMark(this.db, a.serverId, a.session.userExternalId, a.session.parentExternalId, now);
    const ref = this.db
      .prepare("SELECT media_id FROM media_refs WHERE server_id = ? AND external_id = ?")
      .get(a.serverId, a.session.parentExternalId) as { media_id: number } | undefined;
    if (ref) {
      recomputeLastWatched(this.db, ref.media_id);
      runEvaluation(this.db, now, ref.media_id);
    }
  }
}

function progressOf(s: LiveSession) {
  if (!s.durationMs || s.positionMs == null) return null;
  return Math.max(0, Math.min(100, Math.round((s.positionMs / s.durationMs) * 100)));
}
