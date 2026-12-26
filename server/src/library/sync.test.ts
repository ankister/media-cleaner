import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { applyWatchImport, recomputeLastWatched, recomputeSizes, syncAll, upsertItem } from "./sync.js";
import { normalizePlexGuid } from "../servers/plex.js";
import { normalizeJellyfinGuids } from "../servers/jellyfin.js";
import type { LibraryItem } from "../servers/types.js";

function item(over: Partial<LibraryItem>): LibraryItem {
  return { externalId: "1", kind: "movie", title: "Film", year: 2020, addedAt: 1000, guids: [], sizeBytes: null, thumb: null, lastViewedAt: null, ...over };
}

function setup() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO servers (id, type, name, url, token, created_at) VALUES (1, 'plex', 'Plex', 'x', 't', 0), (2, 'jellyfin', 'Jellyfin', 'y', 't', 0)").run();
  return db;
}
const lib = { id: "L", name: "Films" };

describe("guid normalisation", () => {
  it("handles Plex new and legacy agents", () => {
    expect(normalizePlexGuid("imdb://tt0111161")).toBe("imdb:tt0111161");
    expect(normalizePlexGuid("com.plexapp.agents.themoviedb://278?lang=fr")).toBe("tmdb:278");
    expect(normalizePlexGuid("plex://movie/5d776")).toBeNull();
  });
  it("handles Jellyfin provider ids", () => {
    expect(normalizeJellyfinGuids({ Imdb: "tt1", Tmdb: "2", TvdbSlug: "x" })).toEqual(["imdb:tt1", "tmdb:2"]);
  });
});

describe("cross-server merge", () => {
  it("merges the same movie from Plex and Jellyfin by provider id", () => {
    const db = setup();
    const a = upsertItem(db, 1, lib, item({ externalId: "100", guids: ["imdb:tt1"], addedAt: 5000 }), 1);
    const b = upsertItem(db, 2, lib, item({ externalId: "abc", title: "Le Film", guids: ["imdb:tt1"], addedAt: 3000 }), 1);
    expect(b).toBe(a);
    expect((db.prepare("SELECT added_at FROM media_items WHERE id = ?").get(a) as any).added_at).toBe(3000);
  });

  it("falls back to title + year, ignoring accents and case", () => {
    const db = setup();
    const a = upsertItem(db, 1, lib, item({ externalId: "100", title: "Amélie" }), 1);
    const b = upsertItem(db, 2, lib, item({ externalId: "abc", title: "amelie" }), 1);
    expect(b).toBe(a);
  });

  it("never merges a movie with a show that shares a TMDB id", () => {
    const db = setup();
    const a = upsertItem(db, 1, lib, item({ externalId: "100", guids: ["tmdb:278"] }), 1);
    const b = upsertItem(db, 2, lib, item({ externalId: "abc", kind: "show", title: "Autre", guids: ["tmdb:278"] }), 1);
    expect(b).not.toBe(a);
  });

  it("takes the latest play across servers and users", () => {
    const db = setup();
    const id = upsertItem(db, 1, lib, item({ externalId: "100", guids: ["imdb:tt1"] }), 1);
    upsertItem(db, 2, lib, item({ externalId: "abc", guids: ["imdb:tt1"] }), 1);
    applyWatchImport(db, 1, { marks: [{ userExternalId: "1", userName: "Antoine", itemExternalId: "100", playedAt: 2000 }], plays: [] });
    applyWatchImport(db, 2, { marks: [{ userExternalId: "u2", userName: "Camille", itemExternalId: "abc", playedAt: 9000 }], plays: [] });
    recomputeLastWatched(db);
    expect(db.prepare("SELECT last_watched_at, last_watched_by FROM media_items WHERE id = ?").get(id)).toEqual({ last_watched_at: 9000, last_watched_by: "Camille" });
  });
});

describe("media added again", () => {
  const show = (over: Partial<LibraryItem> = {}) => item({ externalId: "w", kind: "show", title: "Westworld", guids: ["tvdb:1"], ...over });
  const added = (db: ReturnType<typeof setup>, id: number) => (db.prepare("SELECT added_at FROM media_items WHERE id = ?").get(id) as any).added_at;

  it("forgets the previous date once gone from every server, even if a server reports an old one", () => {
    const db = setup();
    const id = upsertItem(db, 1, lib, show({ addedAt: 1000 }), 1);
    db.prepare("DELETE FROM media_refs").run();
    expect(upsertItem(db, 1, lib, show({ externalId: "w2", addedAt: 2000 }), 9000, 8000)).toBe(id);
    expect(added(db, id)).toBe(8000);
    // Same old date at the next sync, then from the other server.
    upsertItem(db, 1, lib, show({ externalId: "w2", addedAt: 2000 }), 9500, 9000);
    upsertItem(db, 2, lib, show({ externalId: "j", addedAt: 1500 }), 9500, 9000);
    expect(added(db, id)).toBe(8000);
  });

  it("keeps the server's date when it is more recent than the previous sync", () => {
    const db = setup();
    expect(added(db, upsertItem(db, 1, lib, show({ addedAt: 8500 }), 9000, 8000))).toBe(8500);
  });

  it("trusts the server on the first sync of a library", () => {
    const db = setup();
    expect(added(db, upsertItem(db, 1, lib, show({ addedAt: 2000 }), 9000, null))).toBe(2000);
  });

  it("does not restart when the media was still on a server, or its entry is replaced", () => {
    const db = setup();
    const id = upsertItem(db, 1, lib, show({ addedAt: 1000 }), 1);
    upsertItem(db, 2, lib, show({ externalId: "j", addedAt: 9000 }), 9000, 8000);
    upsertItem(db, 1, lib, show({ externalId: "w2", addedAt: 9000 }), 9000, 8000);
    expect(added(db, id)).toBe(1000);
  });

  it("ignores an entry Jellyfin kept without its files", () => {
    const db = setup();
    const id = upsertItem(db, 2, lib, show({ externalId: "j", addedAt: 1000 }), 1);
    db.prepare("UPDATE media_refs SET files_state = 'missing'").run();
    upsertItem(db, 1, lib, show({ addedAt: 8500 }), 9000, 8000);
    upsertItem(db, 2, lib, show({ externalId: "j", addedAt: 1000 }), 9000, 8000);
    expect(added(db, id)).toBe(8000);
  });
});

describe("sizes", () => {
  const size = (db: ReturnType<typeof setup>, id: number) => (db.prepare("SELECT size_bytes FROM media_items WHERE id = ?").get(id) as any).size_bytes;

  it("counts files shared by both servers once, and adds up two entries of the same server", () => {
    const db = setup();
    const g = { guids: ["imdb:tt1"] };
    const id = upsertItem(db, 1, lib, item({ externalId: "hd", ...g, sizeBytes: 10 }), 1);
    upsertItem(db, 1, { id: "4K", name: "4K" }, item({ externalId: "uhd", ...g, sizeBytes: 50 }), 1);
    upsertItem(db, 2, lib, item({ externalId: "abc", ...g, sizeBytes: 60 }), 1);
    recomputeSizes(db);
    expect(size(db, id)).toBe(60);
  });

  it("sums the episodes of each show, shrinks after a cleanup, and survives a failing episode listing", async () => {
    let mode: "full" | "less" | "down" = "full";
    const ep = (show: string, file: string, bytes: number) => ({ type: "episode", grandparentRatingKey: show, Media: [{ Part: [{ file, size: bytes }] }] });
    const api = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://x");
      let Metadata: unknown[] = [];
      let Directory: unknown[] | undefined;
      if (url.pathname === "/library/sections") Directory = [{ key: "2", type: "show", title: "Séries" }];
      else if (url.searchParams.get("type") === "4") {
        if (mode === "down") return void res.writeHead(500).end();
        // e2 and e3 live in the same file
        Metadata = [ep("s1", "/a/1.mkv", 100), ep("s2", "/b/1.mkv", 7)];
        if (mode === "full") Metadata.push(ep("s1", "/a/2-3.mkv", 30), ep("s1", "/a/2-3.mkv", 30));
      } else if (url.pathname.endsWith("/all") && url.pathname.startsWith("/library")) Metadata = [{ ratingKey: "s1", type: "show", title: "A" }, { ratingKey: "s2", type: "show", title: "B" }];
      res.end(JSON.stringify({ MediaContainer: { Metadata, Directory } }));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    try {
      const db = openDb(":memory:");
      db.prepare("INSERT INTO servers (id, type, name, url, token, created_at) VALUES (1, 'plex', 'Plex', ?, 't', 0)").run(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
      const log = { info() {}, warn() {}, error() {} } as any;
      const sizes = () => db.prepare("SELECT title, size_bytes AS size FROM media_items ORDER BY title").all();
      const report = await syncAll(db, log);
      expect(report.servers[0].error).toBeUndefined();
      expect(sizes()).toEqual([{ title: "A", size: 130 }, { title: "B", size: 7 }]);
      mode = "less";
      await syncAll(db, log);
      expect(sizes()).toEqual([{ title: "A", size: 100 }, { title: "B", size: 7 }]);
      mode = "down";
      expect((await syncAll(db, log)).servers[0].error).toBeUndefined();
      expect(sizes()).toEqual([{ title: "A", size: 100 }, { title: "B", size: 7 }]);
    } finally {
      api.close();
    }
  });
});
