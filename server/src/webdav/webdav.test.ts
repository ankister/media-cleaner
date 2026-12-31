import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { mockWebdav } from "../../scripts/mock-webdav.js";
import { openDb } from "../db.js";
import { registerFiles } from "../routes/files.js";
import { DavClient, parseMultistatus } from "./client.js";
import { FileJobs, type Job } from "./jobs.js";

const closing: (() => void)[] = [];
afterEach(() => closing.splice(0).forEach((c) => c()));

async function dav(files: Record<string, Buffer | null>, opts: Parameters<typeof mockWebdav>[1] = {}, id = 1) {
  const m = mockWebdav(files, opts);
  await new Promise<void>((r) => m.server.listen(0, "127.0.0.1", r));
  closing.push(() => m.server.close());
  const url = `http://127.0.0.1:${(m.server.address() as AddressInfo).port}${opts.prefix ?? ""}`;
  return { ...m, url, client: new DavClient({ id, name: `S${id}`, url, username: opts.user ?? "", password: opts.password ?? "", insecure: 0 }) };
}
const finish = async (job: Job) => {
  while (job.state === "queued" || job.state === "running") await new Promise((r) => setTimeout(r, 5));
  return job;
};
const keys = (m: { tree: Map<string, unknown> }) => [...m.tree.keys()].filter(Boolean).sort();
const f = (s: string) => Buffer.from(s);

describe("listing", () => {
  it("reads names, sizes and folders whatever the prefix, encoding and namespace", () => {
    const { self, children } = parseMultistatus(`<?xml version="1.0"?><multistatus xmlns="DAV:">
      <response><href>http://nas/dav/Films/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
      <response><href>/dav/Films/Am%C3%A9lie%20%26%20co/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
      <response><href>/dav/Films/Tom&amp;Jerry%2001.mkv</href><propstat><prop><resourcetype/><getcontentlength>12</getcontentlength></prop><status>HTTP/1.1 200 OK</status></propstat><propstat><prop><getlastmodified/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response>
    </multistatus>`);
    expect(self).toMatchObject({ name: "Films", dir: true });
    expect(children).toEqual([
      { name: "Amélie & co", dir: true, size: null, modifiedAt: null },
      { name: "Tom&Jerry 01.mkv", dir: false, size: 12, modifiedAt: null },
    ]);
  });

  it("refuses a page that is not WebDAV and paths that leave the connection", async () => {
    expect(() => parseMultistatus("<html><body>Hi</body></html>")).toThrow(/WebDAV/);
    const { client } = await dav({});
    await expect(client.list("/../etc")).rejects.toThrow(/Chemin invalide/);
  });
});

describe("operations on one server", () => {
  it("moves files and folders, and never replaces an existing one", async () => {
    const m = await dav({ "/dl": null, "/dl/a #1?.mkv": f("A"), "/dl/S 100%": null, "/dl/S 100%/e.mkv": f("E"), "/dl/b.mkv": f("new"), "/films": null, "/films/b.mkv": f("old") }, { prefix: "/dav", user: "u", password: "pé" });
    const job = await finish(new FileJobs().add("move", m.client, ["/dl/a #1?.mkv", "/dl/S 100%", "/dl/b.mkv"], { client: m.client, dir: "/films" }));
    expect(job.done).toBe(3);
    expect(job.errors).toEqual([expect.stringMatching(/^b\.mkv : .*déjà ce nom/)]);
    expect(keys(m)).toEqual(["/dl", "/dl/b.mkv", "/films", "/films/S 100%", "/films/S 100%/e.mkv", "/films/a #1?.mkv", "/films/b.mkv"]);
    expect(String(m.tree.get("/films/b.mkv"))).toBe("old");
  });

  it("refuses to move a folder into itself", async () => {
    const m = await dav({ "/a": null, "/a/b": null });
    const job = await finish(new FileJobs().add("move", m.client, ["/a"], { client: m.client, dir: "/a/b" }));
    expect(job.errors[0]).toMatch(/lui-même/);
    expect(keys(m)).toEqual(["/a", "/a/b"]);
  });
});

describe("between two servers", () => {
  const files = { "/show": null, "/show/s1": null, "/show/s1/e1.mkv": f("one"), "/show/s1/empty.srt": f("") };

  it("copies everything, then deletes the original of a move", async () => {
    const a = await dav({ ...files }, {}, 1);
    const b = await dav({ "/tv": null }, {}, 2);
    const job = await finish(new FileJobs().add("move", a.client, ["/show"], { client: b.client, dir: "/tv" }));
    expect(job.errors).toEqual([]);
    expect(job.bytes).toBe(3);
    expect(keys(a)).toEqual([]);
    expect(keys(b)).toEqual(["/tv", "/tv/show", "/tv/show/s1", "/tv/show/s1/e1.mkv", "/tv/show/s1/empty.srt"]);
  });

  it("keeps the original and removes the partial copy when a file fails", async () => {
    const a = await dav({ ...files }, {}, 1);
    const b = await dav({ "/tv": null }, {}, 2);
    const list = a.client.list.bind(a.client);
    a.client.list = async (p, s) => [...(await list(p, s)), ...(p === "/show/s1" ? [{ name: "gone.mkv", dir: false, size: 5, modifiedAt: null }] : [])];
    const job = await finish(new FileJobs().add("move", a.client, ["/show"], { client: b.client, dir: "/tv" }));
    expect(job.errors[0]).toMatch(/introuvable/);
    expect(keys(a)).toHaveLength(4);
    expect(keys(b)).toEqual(["/tv"]);
  });

  it("keeps the original when both connections lead to the same folder", async () => {
    const a = await dav({ "/x": null, "/x/sub": null, "/x/f": f("1") }, {}, 1);
    const other = new DavClient({ ...a.client.server, id: 2, url: a.url.replace("127.0.0.1", "localhost") });
    const job = await finish(new FileJobs().add("move", a.client, ["/x"], { client: other, dir: "/x/sub" }));
    expect(job.errors[0]).toMatch(/pas été supprimé/);
    expect(a.tree.has("/x/f")).toBe(true);
  });
});

describe("api", () => {
  it("hides the password, uploads, downloads and does not relay a 401", async () => {
    const m = await dav({ "/d": null }, { user: "u", password: "p" });
    const app = Fastify();
    await app.register(registerFiles, { db: openDb(":memory:") });
    closing.push(() => void app.close());
    const conn = { name: "Bretzel", url: m.url, username: "u", password: "p" };
    const created = (await app.inject({ method: "POST", url: "/api/webdav", payload: conn })).json();
    expect(created.password).toBe("••••••••");
    // The masked password sent back by the form keeps the stored one.
    await app.inject({ method: "PUT", url: `/api/webdav/${created.id}`, payload: { ...created, name: "B" } });

    const file = `/api/webdav/${created.id}/file?path=${encodeURIComponent("/d/été.bin")}`;
    const body = Buffer.alloc(3 * 1024 * 1024, 7); // above Fastify's default limit
    const put = () => app.inject({ method: "PUT", url: file, payload: body, headers: { "content-type": "application/octet-stream" } });
    expect((await put()).statusCode).toBe(200);
    expect((await put()).json().error).toMatch(/déjà ce nom/);
    const got = await app.inject({ url: file });
    expect(got.rawPayload.equals(body)).toBe(true);
    expect(got.headers["content-disposition"]).toContain("%C3%A9t%C3%A9.bin");

    const bad = await app.inject({ method: "POST", url: "/api/webdav/test", payload: { ...conn, password: "x" } });
    expect(bad.statusCode).toBe(502);
    expect(bad.json().error).toMatch(/mot de passe/);
  });
});
