import { storageSummary } from "../library/storage.js";
import type { FastifyInstance } from "fastify";
import type { DB } from "../db.js";
import { getSettings, maskSettings, saveSettings, type Settings } from "../settings.js";
import { clientFor, createClient, getServer, listServers } from "../servers/registry.js";
import { normalizeServerUrl, type ServerType } from "../servers/types.js";
import { isSyncRunning, lastReport, syncAll } from "../library/sync.js";
import { DAY_MS, evaluate, runEvaluation, referenceAtSql } from "../cleanup/engine.js";
import { onlyOnColumn, onlyOnSql, presenceComparable, presenceSummary } from "../library/presence.js";
import { filesFlaggedSql, filesSummary, mediaFiles } from "../library/files.js";
import { LibraryScans } from "../library/scan.js";
import { JellyfinClient } from "../servers/jellyfin.js";
import { identifyApply, identifyInfo, identifySearch } from "../library/identify.js";
import type { DeletionService } from "../cleanup/deleter.js";
import type { SessionTracker } from "../tracking/poller.js";
import { sendTo, type Channel } from "../notify/index.js";
import { nextSlot, validateSchedule, type NotifySchedule } from "../notify/schedule.js";

interface Deps {
  db: DB;
  tracker: SessionTracker;
  deleter: DeletionService;
  onSettingsChanged: (s: Settings) => void;
  runSync: () => Promise<unknown>;
}

const TOKEN_MASK = "••••••••";

function publicServer(s: any) {
  return { ...s, token: s.token ? TOKEN_MASK : "", libraries: s.libraries ? JSON.parse(s.libraries) : null, enabled: !!s.enabled };
}

function int(v: unknown, def: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
}

export function registerApi(app: FastifyInstance, deps: Deps) {
  const { db, tracker, deleter } = deps;
  const scans = new LibraryScans(app.log);

  app.get("/api/health", async () => ({ ok: true, version: process.env.APP_VERSION ?? "dev" }));

  // ---------- Servers ----------
  app.get("/api/servers", async () => listServers(db).map(publicServer));

  app.post<{ Body: { type: ServerType; url: string; token: string } }>("/api/servers/test", async (req, reply) => {
    const { type, url, token, id } = req.body as any;
    const realToken = token === TOKEN_MASK && id ? getServer(db, id)?.token : token;
    if (!["plex", "jellyfin"].includes(type) || !url || !realToken) return reply.code(400).send({ error: "Type, URL et token requis" });
    try {
      const client = createClient(type, normalizeServerUrl(url), realToken);
      const info = await client.testConnection();
      const libraries = await client.getLibraries();
      return { ok: true, ...info, libraries };
    } catch (err) {
      return reply.code(400).send({ error: `Connexion impossible : ${(err as Error).message}` });
    }
  });

  app.post<{ Body: any }>("/api/servers", async (req, reply) => {
    const { type, name, url, token, enabled = true, libraries = null } = (req.body ?? {}) as any;
    if (!["plex", "jellyfin"].includes(type) || !url || !token) return reply.code(400).send({ error: "Type, URL et token requis" });
    let cleanUrl: string;
    try {
      cleanUrl = normalizeServerUrl(url);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const r = db
      .prepare("INSERT INTO servers (type, name, url, token, enabled, libraries, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(type, name || (type === "plex" ? "Plex" : "Jellyfin"), cleanUrl, token.trim(), enabled ? 1 : 0, libraries ? JSON.stringify(libraries) : null, Date.now());
    return publicServer(getServer(db, Number(r.lastInsertRowid)));
  });

  app.put<{ Params: { id: string }; Body: any }>("/api/servers/:id", async (req, reply) => {
    const cur = getServer(db, Number(req.params.id));
    if (!cur) return reply.code(404).send({ error: "Serveur introuvable" });
    const b = (req.body ?? {}) as any;
    const token = !b.token || b.token === TOKEN_MASK ? cur.token : String(b.token).trim();
    const libraries = b.libraries === undefined ? cur.libraries : b.libraries ? JSON.stringify(b.libraries) : null;
    let cleanUrl: string;
    try {
      cleanUrl = normalizeServerUrl(b.url ?? cur.url);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    db.prepare("UPDATE servers SET name = ?, url = ?, token = ?, enabled = ?, libraries = ? WHERE id = ?").run(
      b.name ?? cur.name,
      cleanUrl,
      token,
      b.enabled === undefined ? cur.enabled : b.enabled ? 1 : 0,
      libraries,
      cur.id,
    );
    return publicServer(getServer(db, cur.id));
  });

  app.delete<{ Params: { id: string } }>("/api/servers/:id", async (req) => {
    db.prepare("DELETE FROM servers WHERE id = ?").run(Number(req.params.id));
    db.prepare("UPDATE media_items SET removed_at = ? WHERE removed_at IS NULL AND id NOT IN (SELECT media_id FROM media_refs)").run(Date.now());
    return { ok: true };
  });

  // Checks every call the import relies on and reports what is already stored, to explain an empty history.
  app.get<{ Params: { id: string } }>("/api/servers/:id/diagnostics", async (req, reply) => {
    const s = getServer(db, Number(req.params.id));
    if (!s) return reply.code(404).send({ error: "Serveur introuvable" });
    const checks = await clientFor(s).diagnose();
    const stored = db
      .prepare("SELECT source, COUNT(*) AS n, MIN(started_at) AS first, MAX(started_at) AS last FROM history WHERE server_id = ? GROUP BY source")
      .all(s.id);
    const marks = (db.prepare("SELECT COUNT(*) AS n FROM watch_marks WHERE server_id = ?").get(s.id) as { n: number }).n;
    const report = lastReport?.servers.find((x) => x.id === s.id) ?? null;
    return {
      version: process.env.APP_VERSION ?? "dev",
      server: { name: s.name, type: s.type, url: s.url, lastSyncAt: s.last_sync_at, historyCursor: s.history_cursor },
      checks,
      stored,
      marks,
      lastSync: report,
    };
  });

  // Forgets the import cursor so the whole history is read again (duplicates are ignored).
  app.post<{ Params: { id: string } }>("/api/servers/:id/reimport", async (req, reply) => {
    const s = getServer(db, Number(req.params.id));
    if (!s) return reply.code(404).send({ error: "Serveur introuvable" });
    db.prepare("UPDATE servers SET history_cursor = NULL WHERE id = ?").run(s.id);
    void deps.runSync();
    return { started: true };
  });

  app.get<{ Params: { id: string } }>("/api/servers/:id/libraries", async (req, reply) => {
    const s = getServer(db, Number(req.params.id));
    if (!s) return reply.code(404).send({ error: "Serveur introuvable" });
    try {
      return await clientFor(s).getLibraries();
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  // Jellyfin's own full scan: it is the one that drops the entries whose files are gone.
  app.post<{ Params: { id: string } }>("/api/servers/:id/scan", async (req, reply) => {
    const s = getServer(db, Number(req.params.id));
    const client = s && clientFor(s);
    if (!s || !(client instanceof JellyfinClient)) return reply.code(404).send({ error: "Serveur Jellyfin introuvable" });
    try {
      await scans.start(s.id, client, async () => {
        // A sync already running may have read Jellyfin before the end of the scan.
        if (isSyncRunning()) await syncAll(db, app.log);
        await deps.runSync();
      });
      return { started: true };
    } catch (err) {
      return reply.code(502).send({ error: `Analyse impossible : ${(err as Error).message}` });
    }
  });

  app.get("/api/files", async () => filesSummary(db).map((s) => ({ ...s, scan: scans.get(s.id) })));

  // ---------- Images (proxied so tokens never reach the browser) ----------
  app.get<{ Querystring: { server: string; thumb: string; h?: string } }>("/api/image", async (req, reply) => {
    const s = getServer(db, Number(req.query.server));
    if (!s || !req.query.thumb) return reply.code(404).send();
    if (s.type === "plex" && !req.query.thumb.startsWith("/library/")) return reply.code(400).send();
    if (s.type === "jellyfin" && !/^[a-f0-9-]{16,64}$/i.test(req.query.thumb)) return reply.code(400).send();
    try {
      const res = await fetch(clientFor(s).imageUrl(req.query.thumb, int(req.query.h, 450, 60, 900)), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return reply.code(res.status).send();
      reply.header("Content-Type", res.headers.get("content-type") ?? "image/jpeg");
      reply.header("Cache-Control", "private, max-age=86400");
      return reply.send(Buffer.from(await res.arrayBuffer()));
    } catch {
      return reply.code(502).send();
    }
  });

  // ---------- Live activity ----------
  app.get("/api/sessions", async () => tracker.list());

  app.get<{ Querystring: Record<string, string> }>("/api/history", async (req) => {
    const q = req.query;
    const page = int(q.page, 1, 1);
    const size = int(q.size, 50, 1, 200);
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (q.q) {
      where.push("(h.title LIKE @q OR h.grandparent_title LIKE @q OR h.user_name LIKE @q)");
      params.q = `%${q.q}%`;
    }
    if (q.user) {
      where.push("h.user_name = @user");
      params.user = q.user;
    }
    if (q.server) {
      where.push("h.server_id = @server");
      params.server = Number(q.server);
    }
    if (q.source) {
      where.push("h.source = @source");
      params.source = q.source;
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM history h ${w}`).get(params) as { n: number }).n;
    const rows = db
      .prepare(
        `SELECT h.*, s.name AS server_name, s.type AS server_type FROM history h JOIN servers s ON s.id = h.server_id ${w}
         ORDER BY h.started_at DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...params, limit: size, offset: (page - 1) * size });
    return { total, page, size, rows };
  });

  app.get("/api/users", async () =>
    db.prepare("SELECT DISTINCT user_name AS name FROM history WHERE user_name IS NOT NULL ORDER BY user_name COLLATE NOCASE").all(),
  );

  app.get<{ Querystring: { days?: string } }>("/api/stats", async (req) => {
    const days = int(req.query.days, 30, 1, 3650);
    const since = Date.now() - days * DAY_MS;
    const p = { since };
    const totals = db
      .prepare(
        `SELECT COUNT(*) AS plays, COALESCE(SUM(watched_ms), 0) AS watchedMs, COUNT(DISTINCT user_name) AS users,
                COUNT(DISTINCT COALESCE(parent_external_id, item_external_id)) AS titles
         FROM history WHERE started_at >= @since`,
      )
      .get(p);
    // Grouped in JS so the container's TZ is honoured without needing tzdata for SQLite.
    const dayFmt = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });
    const byDay = new Map<string, { day: string; plays: number; movies: number; episodes: number }>();
    for (const r of db.prepare("SELECT started_at, media_type FROM history WHERE started_at >= @since").all(p) as { started_at: number; media_type: string }[]) {
      const day = dayFmt.format(r.started_at);
      const d = byDay.get(day) ?? { day, plays: 0, movies: 0, episodes: 0 };
      d.plays++;
      if (r.media_type === "movie") d.movies++;
      else d.episodes++;
      byDay.set(day, d);
    }
    const perDay = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    const topUsers = db
      .prepare(
        `SELECT user_name AS name, COUNT(*) AS plays, COALESCE(SUM(watched_ms), 0) AS watchedMs FROM history
         WHERE started_at >= @since GROUP BY user_name ORDER BY plays DESC LIMIT 10`,
      )
      .all(p);
    const topMovies = db
      .prepare(
        `SELECT title AS name, year, MAX(server_id) AS serverId, MAX(thumb) AS thumb, COUNT(*) AS plays FROM history
         WHERE started_at >= @since AND media_type = 'movie' GROUP BY title, year ORDER BY plays DESC LIMIT 10`,
      )
      .all(p);
    const topShows = db
      .prepare(
        `SELECT grandparent_title AS name, MAX(server_id) AS serverId, MAX(thumb) AS thumb, COUNT(*) AS plays FROM history
         WHERE started_at >= @since AND media_type = 'episode' GROUP BY grandparent_title ORDER BY plays DESC LIMIT 10`,
      )
      .all(p);
    const platforms = db
      .prepare(
        `SELECT COALESCE(platform, 'Inconnu') AS name, COUNT(*) AS plays FROM history
         WHERE started_at >= @since AND source = 'live' GROUP BY name ORDER BY plays DESC LIMIT 10`,
      )
      .all(p);
    const playMethods = db
      .prepare(
        `SELECT COALESCE(play_method, 'inconnu') AS name, COUNT(*) AS plays FROM history
         WHERE started_at >= @since AND source = 'live' GROUP BY name ORDER BY plays DESC`,
      )
      .all(p);
    const servers = db
      .prepare(
        `SELECT s.name, COUNT(*) AS plays FROM history h JOIN servers s ON s.id = h.server_id
         WHERE h.started_at >= @since GROUP BY s.id ORDER BY plays DESC`,
      )
      .all(p);
    const library = db
      .prepare(
        `SELECT
           SUM(CASE WHEN kind = 'movie' THEN 1 ELSE 0 END) AS movies,
           SUM(CASE WHEN kind = 'show' THEN 1 ELSE 0 END) AS shows,
           SUM(excluded) AS excluded,
           (SELECT COUNT(*) FROM candidates WHERE status = 'pending') AS pending,
           (SELECT COALESCE(SUM(size_bytes), 0) FROM deletion_log) AS freedBytes
         FROM media_items WHERE removed_at IS NULL`,
      )
      .get();
    return { days, totals, perDay, topUsers, topMovies, topShows, platforms, playMethods, servers, library, presence: presenceSummary(db) };
  });

  app.get("/api/storage", async () => storageSummary(db));

  // ---------- Library ----------
  const mediaSelect = `
    SELECT m.*, c.id AS candidate_id, c.status AS candidate_status, c.keep_until, c.error, ${onlyOnColumn},
      (SELECT json_group_array(json_object('serverId', r.server_id, 'server', s.name, 'type', s.type, 'library', r.library_name, 'thumb', r.thumb,
             'enabled', s.enabled, 'filesState', r.files_state, 'filesMissing', r.files_missing, 'filesTotal', r.files_total))
         FROM media_refs r JOIN servers s ON s.id = r.server_id WHERE r.media_id = m.id) AS refs
    FROM media_items m
    LEFT JOIN candidates c ON c.id = (SELECT MAX(id) FROM candidates WHERE media_id = m.id)`;

  function decorate(rows: any[]) {
    const { thresholdDays } = getSettings(db);
    const now = Date.now();
    const comparable = presenceComparable(db);
    return rows.map((r) => {
      const e = evaluate({ addedAt: r.added_at, lastWatchedAt: r.last_watched_at, excluded: !!r.excluded }, now, thresholdDays);
      const refs = JSON.parse(r.refs ?? "[]");
      return {
        ...r,
        excluded: !!r.excluded,
        refs,
        files: mediaFiles(refs),
        only_on: comparable ? (r.only_on ?? null) : null,
        daysInactive: e.daysInactive,
        referenceType: e.referenceType,
        daysLeft: e.daysInactive === null || r.excluded ? null : Math.max(0, thresholdDays - e.daysInactive),
      };
    });
  }

  app.get<{ Querystring: Record<string, string> }>("/api/media", async (req) => {
    const q = req.query;
    const page = int(q.page, 1, 1);
    const size = int(q.size, 48, 1, 200);
    const where = ["m.removed_at IS NULL"];
    const params: Record<string, unknown> = {};
    if (q.q) {
      where.push("m.title LIKE @q");
      params.q = `%${q.q}%`;
    }
    if (q.kind === "movie" || q.kind === "show") {
      where.push("m.kind = @kind");
      params.kind = q.kind;
    }
    if (q.filter === "excluded") where.push("m.excluded = 1");
    if (q.filter === "never") where.push("m.last_watched_at IS NULL");
    if (q.filter === "watched") where.push("m.last_watched_at IS NOT NULL");
    if (q.filter === "pending") where.push("c.status = 'pending'");
    if (q.filter === "files") where.push(filesFlaggedSql);
    if (["only_plex", "only_jellyfin", "single_server"].includes(q.filter)) {
      // Meaningless until both a Plex and a Jellyfin server are enabled and synced.
      if (!presenceComparable(db)) where.push("0");
      else if (q.filter === "only_plex") where.push(onlyOnSql("plex"));
      else if (q.filter === "only_jellyfin") where.push(onlyOnSql("jellyfin"));
      else where.push(`(${onlyOnSql("plex")} OR ${onlyOnSql("jellyfin")})`);
    }
    const sorts: Record<string, string> = {
      inactive: `${referenceAtSql} ASC`,
      recent: `${referenceAtSql} DESC`,
      title: "m.title COLLATE NOCASE ASC",
      added: "m.added_at DESC",
      size: "NULLIF(m.size_bytes, 0) DESC NULLS LAST, m.title COLLATE NOCASE ASC",
      size_asc: "NULLIF(m.size_bytes, 0) ASC NULLS LAST, m.title COLLATE NOCASE ASC",
    };
    const order = sorts[q.sort] ?? sorts.inactive;
    const w = `WHERE ${where.join(" AND ")}`;
    const { n: total, bytes: totalBytes } = db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(m.size_bytes), 0) AS bytes FROM media_items m LEFT JOIN candidates c ON c.id = (SELECT MAX(id) FROM candidates WHERE media_id = m.id) ${w}`)
      .get(params) as { n: number; bytes: number };
    const rows = db.prepare(`${mediaSelect} ${w} ORDER BY ${order} LIMIT @limit OFFSET @offset`).all({ ...params, limit: size, offset: (page - 1) * size });
    return { total, totalBytes, page, size, rows: decorate(rows) };
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>("/api/media/:id/exclude", async (req) => {
    const id = Number(req.params.id);
    db.prepare("UPDATE media_items SET excluded = 1, exclude_reason = ?, excluded_at = ? WHERE id = ?").run(req.body?.reason ?? null, Date.now(), id);
    runEvaluation(db, Date.now(), id);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/media/:id/exclude", async (req) => {
    const id = Number(req.params.id);
    db.prepare("UPDATE media_items SET excluded = 0, exclude_reason = NULL, excluded_at = NULL WHERE id = ?").run(id);
    return { ok: true };
  });

  // ---------- Identification of the media found on a single server ----------
  const text = (v: unknown, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const year = (v: unknown) => (Number.isInteger(v) && Number(v) >= 1870 && Number(v) <= 2100 ? Number(v) : null);

  app.get<{ Params: { id: string } }>("/api/media/:id/identify", async (req, reply) => {
    try {
      return await identifyInfo(db, Number(req.params.id));
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  app.post<{ Params: { id: string }; Body: any }>("/api/media/:id/identify/search", async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const query = { title: text(b.title) ?? "", year: year(b.year), imdb: text(b.imdb, 20), tmdb: text(b.tmdb, 20) };
    if (query.imdb && !/^tt\d+$/.test(query.imdb)) return reply.code(400).send({ error: "Un identifiant IMDb ressemble à tt0119116" });
    if (query.tmdb && !/^\d+$/.test(query.tmdb)) return reply.code(400).send({ error: "Un identifiant TMDB est un nombre" });
    if (!query.title && !query.imdb && !query.tmdb) return reply.code(400).send({ error: "Indiquez un titre ou un identifiant" });
    try {
      return await identifySearch(db, Number(req.params.id), query);
    } catch (err) {
      return reply.code(502).send({ error: `Recherche impossible : ${(err as Error).message}` });
    }
  });

  app.post<{ Params: { id: string }; Body: any }>("/api/media/:id/identify/apply", async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const title = text(b.title);
    const providerIds = Object.fromEntries(Object.entries(b.providerIds ?? {}).filter(([, v]) => text(v, 100))) as Record<string, string>;
    const guid = text(b.guid);
    if (!title || (!guid && !Object.keys(providerIds).length)) return reply.code(400).send({ error: "Résultat invalide" });
    try {
      return await identifyApply(db, Number(req.params.id), {
        title,
        year: year(b.year),
        overview: text(b.overview, 5000),
        imageUrl: text(b.imageUrl, 1000),
        provider: text(b.provider),
        providerIds,
        guid,
      });
    } catch (err) {
      const e = err as Error;
      const message = e.name === "TimeoutError" ? "Le serveur met trop de temps à répondre. La correction peut encore aboutir : lancez une synchronisation dans quelques minutes" : e.message;
      return reply.code(502).send({ error: `Identification impossible : ${message}` });
    }
  });

  // ---------- Cleanup ----------
  app.get<{ Querystring: { status?: string } }>("/api/candidates", async (req) => {
    const status = req.query.status ?? "pending";
    const statuses = status === "open" ? ["pending", "failed", "deleting"] : [status];
    const rows = db
      .prepare(
        `SELECT c.id AS candidate_id, c.status AS candidate_status, c.detected_at, c.decided_at, c.keep_until, c.error, m.*, ${onlyOnColumn},
          (SELECT json_group_array(json_object('serverId', r.server_id, 'server', s.name, 'type', s.type, 'library', r.library_name, 'thumb', r.thumb,
             'enabled', s.enabled, 'filesState', r.files_state, 'filesMissing', r.files_missing, 'filesTotal', r.files_total))
             FROM media_refs r JOIN servers s ON s.id = r.server_id WHERE r.media_id = m.id) AS refs
         FROM candidates c JOIN media_items m ON m.id = c.media_id
         WHERE c.status IN (${statuses.map(() => "?").join(",")})
         ORDER BY ${referenceAtSql} ASC LIMIT 1000`,
      )
      .all(...statuses);
    return decorate(rows);
  });

  app.post<{ Body: { ids: number[] } }>("/api/candidates/approve", async (req, reply) => {
    const ids = (req.body?.ids ?? []).map(Number).filter(Number.isFinite);
    if (!ids.length) return reply.code(400).send({ error: "Aucune proposition sélectionnée" });
    return deleter.approveMany(ids);
  });

  app.post<{ Body: { ids: number[]; days?: number } }>("/api/candidates/keep", async (req, reply) => {
    const ids = (req.body?.ids ?? []).map(Number).filter(Number.isFinite);
    if (!ids.length) return reply.code(400).send({ error: "Aucune proposition sélectionnée" });
    const days = int(req.body?.days, getSettings(db).thresholdDays, 1, 3650);
    const now = Date.now();
    const stmt = db.prepare("UPDATE candidates SET status = 'kept', decided_at = ?, keep_until = ? WHERE id = ? AND status IN ('pending','failed')");
    db.transaction(() => ids.forEach((id) => stmt.run(now, now + days * DAY_MS, id)))();
    return { ok: true };
  });

  app.get("/api/deletions", async () => db.prepare("SELECT * FROM deletion_log ORDER BY deleted_at DESC LIMIT 500").all());

  // ---------- Jobs ----------
  app.post("/api/jobs/sync", async () => {
    void deps.runSync();
    return { started: true };
  });
  app.get("/api/jobs/status", async () => ({ running: isSyncRunning(), lastReport }));

  // ---------- Settings ----------
  app.get("/api/settings", async () => maskSettings(getSettings(db)));
  app.put<{ Body: Partial<Settings> }>("/api/settings", async (req, reply) => {
    try {
      const before = getSettings(db);
      const s = saveSettings(db, req.body ?? {});
      deps.onSettingsChanged(s);
      if (before.thresholdDays !== s.thresholdDays) runEvaluation(db);
      return maskSettings(s);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.post<{ Body: { channel: Channel; settings?: Partial<Settings> } }>("/api/notifications/test", async (req, reply) => {
    const channel = req.body?.channel;
    if (!["discord", "telegram", "email"].includes(channel)) return reply.code(400).send({ error: "Canal inconnu" });
    try {
      await sendTo(channel, getSettings(db), {
        title: "Test de notification",
        lines: ["Si vous lisez ce message, les notifications Media Cleaner fonctionnent."],
        level: "success",
        path: "/",
      });
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // Computed here because the time zone that counts is the container's, not the browser's.
  app.get<{ Querystring: Record<string, string> }>("/api/notifications/next", async (req, reply) => {
    const q = req.query;
    const schedule = { mode: q.mode, day: Number(q.day), weekday: Number(q.weekday), hour: Number(q.hour) } as NotifySchedule;
    try {
      validateSchedule(schedule);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const at = nextSlot(schedule, Date.now());
    const fmt = new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
    return { at, label: at && fmt.format(at), timeZone: fmt.resolvedOptions().timeZone };
  });

  // ---------- In-app notifications ----------
  app.get("/api/notifications", async () => ({
    unread: (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE read = 0").get() as { n: number }).n,
    rows: db.prepare("SELECT * FROM notifications ORDER BY id DESC LIMIT 50").all(),
  }));
  app.post("/api/notifications/read", async () => {
    db.prepare("UPDATE notifications SET read = 1 WHERE read = 0").run();
    return { ok: true };
  });
}
