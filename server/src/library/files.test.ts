import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { checkFiles, checkServerFiles, filesSummary, isInside, mediaFiles } from "./files.js";
import { LibraryScans } from "./scan.js";
import { upsertItem } from "./sync.js";
import { getServer } from "../servers/registry.js";
import { PlexClient } from "../servers/plex.js";
import type { LibraryItem, ScanTask } from "../servers/types.js";

const log = { info() {}, warn() {}, error() {} } as any;
const disk = (...present: string[]) => ({ pathExists: async (p: string) => present.includes(p), folderHasContent: async () => true });

describe("files of an entry", () => {
  const roots = ["/tv"];
  it.each([
    ["all there", ["/tv/A", "/tv/A/1.mkv", "/tv/A/2.mkv"], ["/tv/A/1.mkv", "/tv/A/2.mkv"], { state: null, missing: 0, total: 2 }],
    ["some gone", ["/tv/A", "/tv/A/1.mkv"], ["/tv/A/1.mkv", "/tv/A/2.mkv"], { state: "partial", missing: 1, total: 2 }],
    ["all gone", ["/tv/A"], ["/tv/A/1.mkv"], { state: "missing", missing: 1, total: 1 }],
    ["no episode, folder left", ["/tv/A"], [], { state: "empty", missing: 0, total: 0 }],
    ["no episode, folder gone", [], [], { state: "missing", missing: 0, total: 0 }],
  ])("show: %s", async (_, present, episodes, expected) => {
    expect(await checkFiles(disk(...present), roots, "show", "/tv/A", episodes)).toEqual(expected);
  });

  it("concludes nothing when the library folder is unusable or the path is outside of it", async () => {
    expect((await checkFiles(disk(), [], "movie", "/films/a.mkv", [])).state).toBe("unverifiable");
    expect((await checkFiles(disk(), ["/films"], "movie", "/films2/a.mkv", [])).state).toBe("unverifiable");
    expect((await checkFiles(disk(), ["/films"], "movie", null, [])).state).toBe("unverifiable");
  });

  it("handles Windows paths and trailing slashes", () => {
    expect(isInside("D:\\Films\\a.mkv", "D:\\Films\\")).toBe(true);
    expect(isInside("/films-4k/a.mkv", "/films")).toBe(false);
  });

  it("does not call a media missing when another entry still has its files", () => {
    const ref = (filesState: any) => ({ type: "jellyfin", enabled: 1, filesState, filesMissing: filesState ? 1 : 0, filesTotal: 1 });
    expect(mediaFiles([ref("missing"), ref(null)])).toEqual({ state: "partial", missing: 1, total: 2 });
    expect(mediaFiles([ref("missing"), ref("missing")])?.state).toBe("missing");
    expect(mediaFiles([ref(null)])).toBeNull();
  });
});

describe("check of a server", () => {
  it("only tests what Plex does not have, and never blames an unmounted disk", async () => {
    const tested: string[] = [];
    let content: unknown[] = [{ Name: "x" }];
    const api = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const url = new URL(req.url!, "http://x");
        const json = (v: unknown) => res.end(JSON.stringify(v));
        if (url.pathname === "/Users") return json([{ Id: "u", Policy: { IsAdministrator: true } }]);
        if (url.pathname === "/Library/VirtualFolders") return json([{ ItemId: "L", Locations: ["/films"] }]);
        if (url.pathname === "/Environment/DirectoryContents") return json(content);
        if (url.pathname === "/Environment/ValidatePath") {
          const { Path } = JSON.parse(body);
          tested.push(Path);
          return res.writeHead(Path === "/films/gone.mkv" ? 404 : 204).end();
        }
        json({ Items: url.searchParams.get("Ids")!.split(",").map((Id) => ({ Id, Path: `/films/${Id}.mkv` })) });
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    try {
      const db = openDb(":memory:");
      db.prepare("INSERT INTO servers (id, type, name, url, token, created_at) VALUES (1, 'plex', 'Plex', 'http://x', 't', 0), (2, 'jellyfin', 'Jellyfin', ?, 't', 0)").run(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
      const add = (server: number, externalId: string, title: string) =>
        upsertItem(db, server, { id: "L", name: "Films" }, { externalId, kind: "movie", title, year: 2020, addedAt: 1, guids: [], sizeBytes: null, thumb: null, lastViewedAt: null } satisfies LibraryItem, 1);
      add(1, "p", "Partout");
      add(2, "both", "Partout");
      add(2, "gone", "Disparu");
      add(2, "here", "Présent");
      const states = () => db.prepare("SELECT external_id AS id, files_state AS s FROM media_refs WHERE server_id = 2 ORDER BY id").all();
      await checkServerFiles(db, getServer(db, 2)!, log);
      expect(tested.sort()).toEqual(["/films", "/films/gone.mkv", "/films/here.mkv"]);
      expect(states()).toEqual([{ id: "both", s: null }, { id: "gone", s: "missing" }, { id: "here", s: null }]);
      expect(filesSummary(db)).toEqual([{ id: 2, name: "Jellyfin", missing: 1, partial: 0, empty: 0, unverifiable: 0 }]);
      content = [];
      await checkServerFiles(db, getServer(db, 2)!, log);
      expect(filesSummary(db)[0]).toMatchObject({ missing: 0, unverifiable: 2 });
    } finally {
      api.close();
    }
  });
});

describe("entries deleted from Jellyfin during a sync", () => {
  /** Shows "before" (gone when the check starts), "during" (gone right after) and "here". `broken`: answers 400 but still exists. */
  async function check(broken: boolean) {
    let lookups = 0;
    const api = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://x");
      const json = (v: unknown) => res.end(JSON.stringify(v));
      if (url.pathname === "/Users") return json([{ Id: "u", Policy: { IsAdministrator: true } }]);
      if (url.pathname === "/Library/VirtualFolders") return json([{ ItemId: "L", Locations: ["/tv"] }]);
      if (url.pathname === "/Environment/DirectoryContents") return json([{ Name: "x" }]);
      if (url.pathname === "/Environment/ValidatePath") return res.writeHead(204).end();
      const parent = url.searchParams.get("ParentId");
      if (parent === "here") return json({ Items: [{ Id: "e", Path: "/tv/here/1.mkv" }] });
      if (parent) return res.writeHead(400).end("Error processing request.");
      const existing = lookups++ && !broken ? ["here"] : ["here", "during"];
      json({ Items: url.searchParams.get("Ids")!.split(",").filter((id) => existing.includes(id)).map((Id) => ({ Id, Path: `/tv/${Id}` })) });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    try {
      const db = openDb(":memory:");
      db.prepare("INSERT INTO servers (id, type, name, url, token, created_at) VALUES (2, 'jellyfin', 'Jellyfin', ?, 't', 0)").run(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
      for (const id of ["before", "during", "here"])
        upsertItem(db, 2, { id: "L", name: "Séries" }, { externalId: id, kind: "show", title: id, year: 2020, addedAt: 1, guids: [], sizeBytes: null, thumb: null, lastViewedAt: null } satisfies LibraryItem, 1);
      await checkServerFiles(db, getServer(db, 2)!, log);
      return db.prepare("SELECT external_id AS id, files_state AS s, files_total AS n FROM media_refs ORDER BY id").all();
    } finally {
      api.close();
    }
  }

  it("skips them and still checks the others", async () => {
    expect(await check(false)).toEqual([{ id: "before", s: null, n: null }, { id: "during", s: null, n: null }, { id: "here", s: null, n: 1 }]);
  });
  it("still reports a 400 about an entry that exists", async () => {
    await expect(check(true)).rejects.toThrow("HTTP 400");
  });
});

describe("library scan", () => {
  const task = (over: Partial<ScanTask>): ScanTask => ({ running: false, progress: null, lastEnd: "a", lastStatus: "Completed", lastError: null, ...over });
  async function run(steps: ScanTask[], startTimeoutMs = 1000) {
    let started = 0;
    let synced = 0;
    const scans = new LibraryScans(log, 1, startTimeoutMs);
    const client = { scanTask: async () => (steps.length > 1 ? steps.shift()! : steps[0]), startScan: async () => void started++ };
    const { finished } = await scans.start(2, client, async () => synced++);
    await expect(scans.start(2, client, async () => {})).rejects.toThrow("déjà en cours");
    await finished;
    return { started, synced, ...scans.get(2)! };
  }

  it("waits for the end, then syncs", async () => {
    expect(await run([task({}), task({}), task({ running: true, progress: 40 }), task({}), task({ lastEnd: "b" })])).toMatchObject({ started: 1, synced: 1, state: "done" });
  });
  it("follows a scan already running instead of restarting it", async () => {
    expect(await run([task({ running: true }), task({ lastEnd: "b" })])).toMatchObject({ started: 0, synced: 1, state: "done" });
  });
  it("scans each Plex library and waits until none is being scanned", async () => {
    const refreshed: string[] = [];
    // Looks at the libraries: before, startScan, then one per poll. Shows were already being scanned.
    const looks = [["2"], ["2"], ["1", "2"], ["1"], [], []];
    const api = http.createServer((req, res) => {
      const m = req.url!.match(/sections\/(\d)\/refresh$/);
      if (m) return refreshed.push(m[1]), res.end();
      const now = looks.length > 1 ? looks.shift()! : looks[0];
      const Directory = [["1", "movie"], ["2", "show"], ["3", "artist"]].map(([key, type]) => ({ key, type, title: key, refreshing: now.includes(key) }));
      res.end(JSON.stringify({ MediaContainer: { Directory } }));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    try {
      let synced = 0;
      const scans = new LibraryScans(log, 1);
      const { finished } = await scans.start(1, new PlexClient(`http://127.0.0.1:${(api.address() as AddressInfo).port}`, "t"), async () => synced++);
      await finished;
      expect(refreshed).toEqual(["1"]);
      expect(looks).toHaveLength(1);
      expect({ synced, ...scans.get(1)! }).toMatchObject({ synced: 1, state: "done" });
      // Over before the first look: still ends, without an error.
      await (await scans.start(1, { scansPerLibrary: true, scanTask: async () => task({ lastEnd: null }), startScan: async () => {} }, async () => synced++)).finished;
      expect({ synced, ...scans.get(1)! }).toMatchObject({ synced: 2, state: "done" });
    } finally {
      api.close();
    }
  });
  it("reports a failed scan and a scan that never starts", async () => {
    expect(await run([task({}), task({ lastEnd: "b", lastStatus: "Failed", lastError: "SQLite Error" })])).toMatchObject({ synced: 0, state: "error", error: expect.stringContaining("SQLite Error") });
    expect(await run([task({})], 20)).toMatchObject({ synced: 0, state: "error", error: "Jellyfin n'a pas démarré l'analyse" });
  });
});
