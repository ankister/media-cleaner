import http from "node:http";

/** Minimal in-memory WebDAV server, for the tests and the demo. A folder is `null`, a file is its content. */
export function mockWebdav(files: Record<string, Buffer | null>, opts: { user?: string; password?: string; prefix?: string } = {}) {
  const tree = new Map<string, Buffer | null>([["", null], ...Object.entries(files)]);
  const prefix = opts.prefix ?? "";
  const log: string[] = [];
  const decode = (url: string) => decodeURIComponent(new URL(url, "http://x").pathname).slice(prefix.length).replace(/\/+$/, "");
  const inside = (p: string) => [...tree.keys()].filter((k) => k === p || k.startsWith(`${p}/`));
  const parentOk = (p: string) => tree.get(p.slice(0, p.lastIndexOf("/"))) === null;
  const server = http.createServer(async (req, res) => {
    const end = (code: number, body = "") => res.writeHead(code, { "Content-Type": "application/xml" }).end(body);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (opts.user && req.headers.authorization !== `Basic ${Buffer.from(`${opts.user}:${opts.password}`).toString("base64")}`)
      return res.writeHead(401, { "WWW-Authenticate": 'Basic realm="dav"' }).end();
    const path = decode(req.url!);
    log.push(`${req.method} ${path || "/"}`);
    const exists = tree.has(path);
    switch (req.method) {
      case "PROPFIND": {
        if (!exists) return end(404);
        const shown = inside(path).filter((k) => k === path || (req.headers.depth === "1" && !k.slice(path.length + 1).includes("/")));
        const items = shown.map((k) => {
          const v = tree.get(k)!;
          const href = `${prefix}${k.split("/").map(encodeURIComponent).join("/")}${v === null ? "/" : ""}`.replace(/&/g, "&amp;") || "/";
          return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${v === null ? "<D:resourcetype><D:collection/></D:resourcetype>" : `<D:resourcetype/><D:getcontentlength>${v.length}</D:getcontentlength>`}<D:getlastmodified>Sat, 26 Dec 2026 10:00:00 GMT</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
        });
        return end(207, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${items.join("")}</D:multistatus>`);
      }
      case "MKCOL":
        if (exists) return end(405);
        if (!parentOk(path)) return end(409);
        tree.set(path, null);
        return end(201);
      case "PUT":
        if (!parentOk(path)) return end(409);
        tree.set(path, Buffer.concat(chunks));
        return end(201);
      case "GET":
        if (!tree.get(path)) return end(exists ? 405 : 404);
        return res.writeHead(200, { "Content-Length": tree.get(path)!.length }).end(tree.get(path));
      case "DELETE":
        if (!exists) return end(404);
        inside(path).forEach((k) => tree.delete(k));
        return end(204);
      case "MOVE":
      case "COPY": {
        const to = decode(String(req.headers.destination));
        if (!exists) return end(404);
        if (!parentOk(to)) return end(409);
        if (tree.has(to) && req.headers.overwrite === "F") return end(412);
        for (const k of inside(path)) {
          tree.set(to + k.slice(path.length), tree.get(k)!);
          if (req.method === "MOVE") tree.delete(k);
        }
        return end(201);
      }
    }
    end(405);
  });
  return { server, tree, log };
}
