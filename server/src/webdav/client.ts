import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { XMLParser } from "fast-xml-parser";

export interface DavServer {
  id: number;
  name: string;
  url: string;
  username: string;
  password: string;
  insecure: number;
}

export interface DavEntry {
  name: string;
  dir: boolean;
  size: number | null;
  modifiedAt: number | null;
}

interface RequestOptions {
  headers?: Record<string, string>;
  body?: string | Readable;
  signal?: AbortSignal;
  /** Longest silence accepted from the server. */
  idleMs?: number;
}

const LIST_IDLE_MS = 60_000;
export const TRANSFER_IDLE_MS = 10 * 60_000;
/** Moving between two disks is a full copy on the server's side, which stays silent until the end. */
const OPERATION_IDLE_MS = 12 * 3600_000;

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';

export class DavError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Cleans "/a//b/" into ["a", "b"]. Paths never leave the address of the connection. */
export function splitPath(path: unknown): string[] {
  if (typeof path !== "string") throw new DavError("Chemin invalide");
  const parts = path.split("/").filter(Boolean);
  if (parts.some((p) => p === "." || p === ".." || p.includes("\0"))) throw new DavError("Chemin invalide");
  return parts;
}

export const joinPath = (dir: string, name: string) => `/${[...splitPath(dir), name].join("/")}`;
export const baseName = (path: string) => splitPath(path).at(-1) ?? "";
export const parentPath = (path: string) => `/${splitPath(path).slice(0, -1).join("/")}`;

export function checkName(name: unknown): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (!n || n === "." || n === ".." || /[/\0]/.test(n)) throw new DavError("Nom invalide : il ne doit pas être vide ni contenir de « / »");
  return n;
}

// Entities are decoded here: the parser caps their number, which a folder full of "&amp;" would reach.
function decodeEntities(s: string) {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (all, hex, dec, name) => {
    if (name) return named[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

function hrefSegments(href: string) {
  const path = href.replace(/^https?:\/\/[^/]*/i, "").replace(/[?#].*$/, "");
  return path.split("/").filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false,
  processEntities: false,
  isArray: (name) => name === "response" || name === "propstat",
});

/** Reads a PROPFIND answer. `self` is the requested item, `children` what it contains. */
export function parseMultistatus(xml: string): { self: DavEntry | null; children: DavEntry[] } {
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch {
    doc = null;
  }
  if (!doc || !("multistatus" in doc)) throw new DavError("La réponse n'est pas du WebDAV : vérifiez l'adresse");
  const entries = ((doc.multistatus?.response ?? []) as any[]).map((r) => {
    const href = decodeEntities(String(r.href ?? "")).trim();
    const props = Object.assign({}, ...(r.propstat ?? []).filter((p: any) => !p.status || / 2\d\d/.test(p.status)).map((p: any) => p.prop || {}));
    const segments = hrefSegments(href);
    const dir = (typeof props.resourcetype === "object" && "collection" in props.resourcetype) || href.endsWith("/");
    const size = props.getcontentlength === undefined || props.getcontentlength === "" ? NaN : Number(props.getcontentlength);
    const modified = Date.parse(props.getlastmodified ?? "");
    return {
      depth: segments.length,
      entry: { name: segments.at(-1) ?? "", dir, size: dir || !Number.isFinite(size) ? null : size, modifiedAt: Number.isFinite(modified) ? modified : null },
    };
  });
  // The folder itself is part of the answer, one level above its content. Its address is not compared
  // with the requested one: a reverse proxy may have rewritten it.
  const top = Math.min(...entries.map((e) => e.depth));
  return {
    self: entries.find((e) => e.depth === top)?.entry ?? null,
    children: entries.filter((e) => e.depth === top + 1).map((e) => e.entry),
  };
}

export class DavClient {
  private readonly base: URL;

  constructor(readonly server: DavServer) {
    this.base = new URL(server.url);
  }

  url(path: string, dir = false) {
    const parts = splitPath(path).map(encodeURIComponent);
    const root = this.base.pathname.replace(/\/+$/, "");
    return `${this.base.origin}${root}/${parts.join("/")}${dir && parts.length ? "/" : ""}`;
  }

  request(method: string, url: string, opts: RequestOptions = {}): Promise<http.IncomingMessage> {
    // node:http rather than fetch, which gives up after 5 minutes without an answer.
    const secure = url.startsWith("https:");
    const headers: Record<string, string> = { "User-Agent": "MediaCleaner", ...opts.headers };
    if (this.server.username) headers.Authorization = `Basic ${Buffer.from(`${this.server.username}:${this.server.password}`).toString("base64")}`;
    if (typeof opts.body === "string") headers["Content-Length"] = String(Buffer.byteLength(opts.body));
    return new Promise((resolve, reject) => {
      const req = (secure ? https : http).request(url, {
        method,
        headers,
        signal: opts.signal,
        ...(secure && this.server.insecure ? { rejectUnauthorized: false } : {}),
      });
      req.setTimeout(opts.idleMs ?? LIST_IDLE_MS, () => req.destroy(new DavError("Le serveur WebDAV ne répond pas")));
      req.on("socket", (s) => s.setKeepAlive(true, 30_000));
      req.on("response", resolve);
      req.on("error", (err) => reject(opts.signal?.aborted ? new DavError("Opération annulée") : networkError(err)));
      if (opts.body && typeof opts.body !== "string") {
        const body = opts.body;
        if (body.destroyed) return void req.destroy(new DavError("Envoi interrompu"));
        body.on("error", (err) => req.destroy(err));
        body.on("close", () => {
          if (!body.readableEnded) req.destroy(new DavError("Envoi interrompu"));
        });
        body.pipe(req);
      } else req.end(opts.body);
    });
  }

  /** Sends a request and reads the whole answer. */
  private async call(method: string, url: string, opts: RequestOptions = {}) {
    const res = await this.request(method, url, opts);
    const chunks: Buffer[] = [];
    try {
      for await (const c of res) chunks.push(c as Buffer);
    } catch (err) {
      throw opts.signal?.aborted ? new DavError("Opération annulée") : networkError(err as Error);
    }
    return { status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") };
  }

  private propfind(path: string, dir: boolean, depth: "0" | "1", signal?: AbortSignal) {
    return this.call("PROPFIND", this.url(path, dir), {
      headers: { Depth: depth, "Content-Type": "application/xml; charset=utf-8" },
      body: PROPFIND_BODY,
      signal,
    });
  }

  async list(path: string, signal?: AbortSignal): Promise<DavEntry[]> {
    const r = await this.propfind(path, true, "1", signal);
    if (r.status !== 207) throw statusError(r.status, r.headers);
    const { self, children } = parseMultistatus(r.body);
    if (self && !self.dir) throw new DavError("Ce n'est pas un dossier");
    return children;
  }

  /** null when nothing exists at this path. */
  async stat(path: string, signal?: AbortSignal): Promise<{ dir: boolean; size: number | null } | null> {
    let r = await this.propfind(path, false, "0", signal);
    // Some servers only answer for a folder when its address ends with a slash.
    if ([301, 302, 307, 308].includes(r.status)) r = await this.propfind(path, true, "0", signal);
    if (r.status === 404) return null;
    if (r.status !== 207) throw statusError(r.status, r.headers);
    const { self } = parseMultistatus(r.body);
    if (!self) throw new DavError("Réponse illisible du serveur WebDAV");
    return { dir: self.dir, size: self.size };
  }

  async mkdir(path: string, signal?: AbortSignal) {
    const r = await this.call("MKCOL", this.url(path, true), { signal });
    if (r.status === 405) throw new DavError("Un élément porte déjà ce nom", 405);
    if (!ok(r.status)) throw statusError(r.status, r.headers);
  }

  /** Server-side copy or move. Never replaces an existing item. */
  async transfer(method: "MOVE" | "COPY", from: string, to: string, dir: boolean) {
    const r = await this.call(method, this.url(from, dir), {
      headers: { Destination: this.url(to, dir), Overwrite: "F", Depth: "infinity" },
      idleMs: OPERATION_IDLE_MS,
    });
    if (r.status === 207) throw new DavError("Opération incomplète : le serveur a refusé une partie des fichiers", 207);
    if (!ok(r.status)) throw statusError(r.status, r.headers);
  }

  async remove(path: string, dir: boolean) {
    if (!splitPath(path).length) throw new DavError("Le dossier racine ne peut pas être supprimé");
    const r = await this.call("DELETE", this.url(path, dir), { idleMs: OPERATION_IDLE_MS });
    if (r.status === 207) throw new DavError("Suppression incomplète : le serveur a refusé une partie des fichiers", 207);
    if (!ok(r.status)) throw statusError(r.status, r.headers);
  }

  async read(path: string, opts: { range?: string; signal?: AbortSignal } = {}) {
    const res = await this.request("GET", this.url(path), {
      headers: opts.range ? { Range: opts.range } : {},
      signal: opts.signal,
      idleMs: TRANSFER_IDLE_MS,
    });
    if (res.statusCode !== 200 && res.statusCode !== 206) {
      res.resume();
      throw statusError(res.statusCode ?? 0, res.headers);
    }
    return res;
  }

  async write(path: string, body: Readable, size: number | null, signal?: AbortSignal) {
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
    if (size !== null) headers["Content-Length"] = String(size);
    const r = await this.call("PUT", this.url(path), { headers, body, signal, idleMs: TRANSFER_IDLE_MS });
    if (!ok(r.status)) throw statusError(r.status, r.headers);
  }
}

const ok = (status: number) => status >= 200 && status < 300;

function networkError(err: Error): Error {
  if (err instanceof DavError) return err;
  const code = (err as NodeJS.ErrnoException).code ?? "";
  const messages: Record<string, string> = {
    ECONNREFUSED: "connexion refusée, vérifiez l'adresse et le port",
    ENOTFOUND: "nom de serveur introuvable",
    EAI_AGAIN: "nom de serveur introuvable",
    EHOSTUNREACH: "serveur injoignable",
    ETIMEDOUT: "serveur injoignable",
    ECONNRESET: "connexion coupée par le serveur",
    EPROTO: "erreur SSL, essayez http:// au lieu de https://",
  };
  if (/SELF_SIGNED|UNABLE_TO_VERIFY|CERT_|ALTNAME/.test(code))
    return new DavError("Certificat HTTPS non reconnu : activez « Accepter un certificat auto-signé » si c'est votre serveur");
  return new DavError(`Serveur WebDAV : ${messages[code] ?? err.message}`);
}

function statusError(status: number, headers: http.IncomingHttpHeaders): DavError {
  const messages: Record<number, string> = {
    403: "Accès refusé par le serveur WebDAV",
    404: "Dossier ou fichier introuvable",
    405: "Le serveur n'autorise pas cette opération à cette adresse",
    409: "Le dossier de destination n'existe pas",
    412: "Un élément porte déjà ce nom à cet endroit",
    413: "Fichier trop gros pour le serveur WebDAV",
    423: "Élément verrouillé sur le serveur",
    502: "Le serveur (ou son reverse proxy) refuse cette destination",
    504: "Le reverse proxy a coupé l'attente : l'opération peut encore aboutir sur le serveur, actualisez dans quelques minutes",
    507: "Plus assez d'espace sur le serveur",
  };
  let message = messages[status] ?? `Le serveur WebDAV a répondu par une erreur ${status}`;
  if (status === 401)
    message = /digest/i.test(headers["www-authenticate"] ?? "") && !/basic/i.test(headers["www-authenticate"] ?? "")
      ? "Ce serveur exige l'authentification Digest, qui n'est pas prise en charge : activez Basic"
      : "Identifiant ou mot de passe WebDAV refusé";
  if (status >= 300 && status < 400) message = `Le serveur redirige vers ${headers.location ?? "une autre adresse"} : utilisez cette adresse dans la connexion`;
  return new DavError(message, status);
}
