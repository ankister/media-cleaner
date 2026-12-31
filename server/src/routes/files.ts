import type { FastifyInstance } from "fastify";
import type { Readable } from "node:stream";
import type { DB } from "../db.js";
import { normalizeServerUrl } from "../servers/types.js";
import { baseName, checkName, DavClient, DavError, joinPath, parentPath, splitPath, type DavServer } from "../webdav/client.js";
import { FileJobs, type JobKind } from "../webdav/jobs.js";

const MASK = "••••••••";
const publicDav = (s: DavServer) => ({ id: s.id, name: s.name, url: s.url, username: s.username, password: s.password ? MASK : "", insecure: !!s.insecure });

/** File explorer over WebDAV. */
export async function registerFiles(app: FastifyInstance, { db }: { db: DB }) {
  const jobs = new FileJobs((err, job) => app.log.warn({ err, kind: job.kind }, "webdav operation failed"));

  // Uploads are passed on as they arrive, whatever their size. Scoped to the routes of this plugin.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));

  app.setErrorHandler((err, req, reply) => {
    // Never the WebDAV server's own 401: the browser would think the session is over.
    if (err instanceof DavError) return reply.code(err.status ? 502 : 400).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, "files error");
    return reply.code(status).send({ error: (err as Error).message });
  });

  const get = (id: unknown) => {
    const s = db.prepare("SELECT * FROM webdav_servers WHERE id = ?").get(Number(id)) as DavServer | undefined;
    if (!s) throw new DavError("Connexion WebDAV introuvable");
    return s;
  };
  const client = (id: unknown) => new DavClient(get(id));

  const read = (body: any, current?: DavServer): DavServer => {
    const b = body ?? {};
    let url: string;
    try {
      url = normalizeServerUrl(b.url);
    } catch (err) {
      throw new DavError((err as Error).message.replace(":32400", "/dav"));
    }
    return {
      id: current?.id ?? 0,
      name: String(b.name ?? "").trim() || new URL(url).hostname,
      url,
      username: String(b.username ?? "").trim(),
      password: b.password === MASK && current ? current.password : String(b.password ?? ""),
      insecure: b.insecure ? 1 : 0,
    };
  };

  // ---------- Connections ----------
  app.get("/api/webdav", async () => (db.prepare("SELECT * FROM webdav_servers ORDER BY id").all() as DavServer[]).map(publicDav));

  app.post<{ Body: any }>("/api/webdav/test", async (req) => {
    const id = (req.body as any)?.id;
    const s = read(req.body, id ? get(id) : undefined);
    const entries = await new DavClient(s).list("/");
    return { ok: true, count: entries.length };
  });

  app.post<{ Body: any }>("/api/webdav", async (req) => {
    const s = read(req.body);
    const r = db
      .prepare("INSERT INTO webdav_servers (name, url, username, password, insecure, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(s.name, s.url, s.username, s.password, s.insecure, Date.now());
    return publicDav(get(r.lastInsertRowid));
  });

  app.put<{ Params: { id: string }; Body: any }>("/api/webdav/:id", async (req) => {
    const s = read(req.body, get(req.params.id));
    db.prepare("UPDATE webdav_servers SET name = ?, url = ?, username = ?, password = ?, insecure = ? WHERE id = ?").run(s.name, s.url, s.username, s.password, s.insecure, s.id);
    return publicDav(s);
  });

  app.delete<{ Params: { id: string } }>("/api/webdav/:id", async (req) => {
    db.prepare("DELETE FROM webdav_servers WHERE id = ?").run(Number(req.params.id));
    return { ok: true };
  });

  // ---------- Browsing ----------
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/webdav/:id/list", async (req) => client(req.params.id).list(req.query.path ?? "/"));

  app.post<{ Params: { id: string }; Body: { path: string; name: string } }>("/api/webdav/:id/mkdir", async (req) => {
    const { path, name } = req.body ?? {};
    await client(req.params.id).mkdir(joinPath(path, checkName(name)));
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: { path: string; name: string } }>("/api/webdav/:id/rename", async (req) => {
    const c = client(req.params.id);
    const { path, name } = req.body ?? {};
    if (!splitPath(path).length) throw new DavError("Le dossier racine ne peut pas être renommé");
    const to = joinPath(parentPath(path), checkName(name));
    const item = await c.stat(path);
    if (!item) throw new DavError("Dossier ou fichier introuvable");
    if (await c.stat(to)) throw new DavError("Un élément porte déjà ce nom");
    await c.transfer("MOVE", path, to, item.dir);
    return { ok: true };
  });

  // ---------- Content ----------
  app.get<{ Params: { id: string }; Querystring: { path: string } }>("/api/webdav/:id/file", async (req, reply) => {
    const abort = new AbortController();
    reply.raw.on("close", () => abort.abort());
    const res = await client(req.params.id).read(req.query.path, { range: req.headers.range, signal: abort.signal });
    reply.code(res.statusCode!);
    for (const h of ["content-length", "content-range", "accept-ranges", "last-modified", "etag"]) if (res.headers[h]) reply.header(h, res.headers[h]);
    // Always a download: a file must never be displayed as a page of Media Cleaner.
    reply.header("Content-Type", "application/octet-stream");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(baseName(req.query.path)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`);
    return reply.send(res);
  });

  app.put<{ Params: { id: string }; Querystring: { path: string }; Body: Readable }>("/api/webdav/:id/file", { bodyLimit: Number.MAX_SAFE_INTEGER }, async (req) => {
    const c = client(req.params.id);
    const path = joinPath(parentPath(req.query.path), checkName(baseName(req.query.path)));
    if (await c.stat(path)) throw new DavError("Un élément porte déjà ce nom à cet endroit");
    const length = Number(req.headers["content-length"] ?? NaN);
    try {
      await c.write(path, req.body, Number.isFinite(length) ? length : null);
    } catch (err) {
      await c.remove(path, false).catch(() => {}); // partial file: nothing was there before
      throw err;
    }
    return { ok: true };
  });

  // ---------- Operations ----------
  app.get("/api/webdav/jobs", async () => jobs.list());

  app.post<{ Body: { kind: JobKind; source: number; paths: string[]; target?: number; dir?: string } }>("/api/webdav/jobs", async (req) => {
    const { kind, source, paths, target, dir } = req.body ?? ({} as any);
    if (!["move", "copy", "delete"].includes(kind)) throw new DavError("Opération inconnue");
    if (!Array.isArray(paths) || !paths.length) throw new DavError("Aucun élément sélectionné");
    if (paths.some((p) => !splitPath(p).length)) throw new DavError("Le dossier racine ne peut pas être modifié");
    if (kind !== "delete") splitPath(dir);
    return jobs.add(kind, client(source), paths, kind === "delete" ? null : { client: client(target), dir: dir! });
  });

  app.post<{ Params: { id: string } }>("/api/webdav/jobs/:id/cancel", async (req) => ({ ok: jobs.cancel(Number(req.params.id)) }));

  app.delete<{ Params: { id: string } }>("/api/webdav/jobs/:id", async (req) => {
    jobs.dismiss(Number(req.params.id));
    return { ok: true };
  });
}
