import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { PlexClient } from "../servers/plex.js";
import type { LibraryItem } from "../servers/types.js";
import { guessFromPath, identifyApply, identifyInfo, identifySearch } from "./identify.js";
import { updateRemoved, upsertItem } from "./sync.js";

const lib = { id: "L", name: "Films" };
const film = (over: Partial<LibraryItem>): LibraryItem => ({ externalId: "p", kind: "movie", title: "Film", year: 2020, addedAt: 1000, guids: [], sizeBytes: null, thumb: null, lastViewedAt: null, ...over });
const right = { externalId: "p", title: "Bon film", guids: ["imdb:tt1", "tmdb:1"] };
const wrong = { externalId: "j", title: "Mauvais film", guids: ["imdb:tt9", "tmdb:9"] };

function setup(jellyfinUrl = "http://y") {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO servers (id, type, name, url, token, last_sync_at, created_at) VALUES (1, 'plex', 'Plex', 'http://x', 't', 1, 0), (2, 'jellyfin', 'Jellyfin', ?, 't', 1, 0)").run(jellyfinUrl);
  const plex = upsertItem(db, 1, lib, film(right), 1);
  const jelly = upsertItem(db, 2, lib, film(wrong), 1);
  return { db, plex, jelly };
}
const media = (db: ReturnType<typeof openDb>, id: number) => db.prepare("SELECT * FROM media_items WHERE id = ?").get(id) as any;

describe("an identification corrected on the server", () => {
  it("attaches the film to its counterpart, and stays there", () => {
    const { db, plex, jelly } = setup();
    expect(jelly).not.toBe(plex);
    const fixed = film({ ...right, externalId: "j", guids: ["tmdb:1", "tvdb:7"] });
    expect(upsertItem(db, 2, lib, fixed, 2)).toBe(plex);
    expect(upsertItem(db, 2, lib, fixed, 3)).toBe(plex);
    updateRemoved(db, 3);
    expect(media(db, jelly).removed_at).toBe(3);
  });

  it("also repairs films corrected before this feature, whose extra ids were stored on the wrong media", () => {
    const { db, plex, jelly } = setup();
    db.prepare("INSERT INTO media_guids VALUES ('movie|tvdb:7', ?)").run(jelly);
    expect(upsertItem(db, 2, lib, film({ ...right, externalId: "j", guids: ["tmdb:1", "tvdb:7"] }), 2)).toBe(plex);
  });

  it("keeps exclusions and keeps", () => {
    const { db, plex, jelly } = setup();
    db.prepare("UPDATE media_items SET excluded = 1, exclude_reason = 'culte' WHERE id = ?").run(jelly);
    db.prepare("INSERT INTO candidates (media_id, status, reference_at, reference_type, detected_at) VALUES (?, 'pending', 1, 'added', 1)").run(plex);
    db.prepare("INSERT INTO candidates (media_id, status, reference_at, reference_type, detected_at, keep_until) VALUES (?, 'kept', 1, 'added', 1, 99)").run(jelly);
    upsertItem(db, 2, lib, film({ ...right, externalId: "j" }), 2);
    expect(media(db, plex)).toMatchObject({ excluded: 1, exclude_reason: "culte" });
    expect(db.prepare("SELECT status, keep_until FROM candidates WHERE media_id = ? ORDER BY id").all(plex)).toEqual([
      { status: "dismissed", keep_until: null },
      { status: "kept", keep_until: 99 },
    ]);
  });

  it("renames the film when no other server has it", () => {
    const { db, jelly } = setup();
    expect(upsertItem(db, 2, lib, film({ externalId: "j", title: "Rare", year: 1950, guids: ["imdb:tt5"] }), 2)).toBe(jelly);
    expect(media(db, jelly)).toMatchObject({ title: "Rare", year: 1950 });
    expect(upsertItem(db, 1, lib, film({ ...wrong, externalId: "p2" }), 2)).not.toBe(jelly);
  });

  it("separates two films merged by mistake", () => {
    const { db, plex } = setup();
    upsertItem(db, 2, lib, film({ ...right, externalId: "k" }), 1);
    const split = upsertItem(db, 2, lib, film({ externalId: "k", title: "Autre", guids: ["imdb:tt5"] }), 2);
    expect(split).not.toBe(plex);
    expect(media(db, plex).title).toBe("Bon film");
  });
});

describe("identify through Jellyfin", () => {
  it("searches, corrects Jellyfin, then merges with Plex", async () => {
    const calls: { url: string; body: any }[] = [];
    let ids: Record<string, string> = { Imdb: "tt9" };
    let ignore = true;
    const api = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = (v: unknown) => res.end(JSON.stringify(v));
        if (req.method === "POST") calls.push({ url: req.url!, body: JSON.parse(body) });
        if (req.url === "/Users") return json([{ Id: "u", Policy: { IsAdministrator: true } }]);
        if (req.url === "/Items/RemoteSearch/Movie") return json([{ Name: "Autre", ProviderIds: { Tmdb: "4" } }, { Name: "Bon film", ProductionYear: 2020, ProviderIds: { Tmdb: "1" } }]);
        if (req.url!.startsWith("/Items/RemoteSearch/Apply/j")) {
          if (!ignore) ids = JSON.parse(body).ProviderIds;
          return res.writeHead(204).end();
        }
        json({ Items: [{ Id: "j", Name: "Bon film", ProductionYear: 2020, ProviderIds: ids }] });
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    try {
      const { db, plex, jelly } = setup(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
      const results = await identifySearch(db, jelly, { title: "Bon", year: 2020, imdb: null, tmdb: null });
      expect(results.map((r) => r.onOther)).toEqual([false, true]);
      expect(calls[0].body).toEqual({ ItemId: "j", SearchInfo: { Name: "Bon", Year: 2020, ProviderIds: {} } });
      await expect(identifyApply(db, jelly, results[1])).rejects.toThrow("n'a pas conservé");
      ignore = false;
      expect(await identifyApply(db, jelly, results[1])).toEqual({ title: "Bon film", year: 2020, linked: true });
      expect((db.prepare("SELECT media_id FROM media_refs WHERE external_id = 'j'").get() as any).media_id).toBe(plex);
      await expect(identifyApply(db, plex, results[1])).rejects.toThrow("un seul serveur");
    } finally {
      api.close();
    }
  });
});

describe("identify a show", () => {
  it("uses the series search of Jellyfin and never matches a movie with the same id", async () => {
    const calls: string[] = [];
    let ids: Record<string, string> = { Tvdb: "9" };
    const api = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const json = (v: unknown) => res.end(JSON.stringify(v));
        calls.push(`${req.method} ${req.url}`);
        if (req.url === "/Users") return json([{ Id: "u", Policy: { IsAdministrator: true } }]);
        if (req.url === "/Items/RemoteSearch/Series")
          return json([{ Name: "Film", ProviderIds: { Tmdb: "1" } }, { Name: "Bonne série", PremiereDate: "2023-04-20T00:00:00Z", ProviderIds: { Tmdb: "5" } }]);
        if (req.url!.includes("/Apply/")) {
          ids = JSON.parse(body).ProviderIds;
          return res.writeHead(204).end();
        }
        json({ Items: [{ Id: "s", Type: "Series", Name: "Bonne série", ProductionYear: 2023, ProviderIds: ids, Path: "/series/Bonne série" }] });
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    try {
      const { db } = setup(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
      const plex = upsertItem(db, 1, lib, film({ externalId: "ps", kind: "show", title: "Bonne série", year: 2023, guids: ["tmdb:5"] }), 1);
      const jelly = upsertItem(db, 2, lib, film({ externalId: "s", kind: "show", title: "Mauvaise série", guids: ["tvdb:9"], sizeBytes: 42 }), 1);
      expect((await identifyInfo(db, jelly)).suggestion).toEqual({ title: "Bonne série", year: null });
      const results = await identifySearch(db, jelly, { title: "Bonne série", year: null, imdb: null, tmdb: null });
      expect(results.map((r) => [r.year, r.onOther])).toEqual([[null, false], [2023, true]]);
      expect(await identifyApply(db, jelly, results[1])).toMatchObject({ linked: true });
      expect(db.prepare("SELECT media_id, size_bytes FROM media_refs WHERE external_id = 's'").get()).toEqual({ media_id: plex, size_bytes: 42 });
      expect(calls).toContain("POST /Items/RemoteSearch/Series");
    } finally {
      api.close();
    }
  });
});

describe("identify through Plex", () => {
  it("searches by id, waits for the new metadata, then merges with Jellyfin", async () => {
    const calls: string[] = [];
    let guid = "plex://movie/wrong";
    let polls = 0;
    let ignore = true;
    const api = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://x");
      calls.push(`${req.method} ${url.pathname}?${url.searchParams}`);
      const json = (c: unknown) => res.end(JSON.stringify({ MediaContainer: c }));
      if (url.pathname === "/library/sections") return json({ Directory: [{ key: "L", agent: "tv.plex.agents.movie", language: "fr-FR" }] });
      if (url.pathname.endsWith("/matches")) return json({ SearchResult: [{ guid: "plex://movie/right", name: "Bon film", year: 2020 }, { guid: "plex://movie/z", name: "Autre", year: 2020 }] });
      if (url.pathname.endsWith("/match")) {
        if (!ignore) guid = url.searchParams.get("guid")!;
        return res.end();
      }
      const ready = guid.endsWith("right") && ++polls > 1; // ids arrive after the match itself
      json({ Metadata: [{ ratingKey: "p", type: "movie", title: ready ? "Bon film" : "Mauvais film", year: 2020, guid, Guid: [{ id: ready ? "imdb://tt1" : "imdb://tt9" }] }] });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
      const db = openDb(":memory:");
      db.prepare("INSERT INTO servers (id, type, name, url, token, last_sync_at, created_at) VALUES (1, 'plex', 'Plex', ?, 't', 1, 0), (2, 'jellyfin', 'Jellyfin', 'http://y', 't', 1, 0)").run(url);
      const plex = upsertItem(db, 1, lib, film({ ...wrong, externalId: "p" }), 1);
      const jelly = upsertItem(db, 2, lib, film({ ...right, externalId: "j" }), 1);
      const results = await identifySearch(db, plex, { title: "x", year: 1999, imdb: "tt1", tmdb: null });
      expect(results.map((r) => r.onOther)).toEqual([true, false]);
      expect(calls.at(-1)).toBe("GET /library/metadata/p/matches?manual=1&title=imdb-tt1&year=&agent=tv.plex.agents.movie&language=fr-FR");
      await expect(new PlexClient(url, "t", 5).applyMatch("p", "movie", results[0])).rejects.toThrow("n'a pas conservé");
      ignore = false;
      expect(await identifyApply(db, plex, results[0])).toEqual({ title: "Bon film", year: 2020, linked: true });
      expect((db.prepare("SELECT media_id FROM media_refs WHERE external_id = 'p'").get() as any).media_id).toBe(jelly);
    } finally {
      api.close();
    }
  });
});

describe("title guessed from the file name", () => {
  it.each([
    ["/films/Blade Runner 2049 (2017)/Blade Runner 2049 (2017).mkv", "Blade Runner 2049", 2017],
    ["/films/Le.Bon.Film.1997.1080p.x264.mkv", "Le Bon Film", 1997],
    ["D:\\Films\\2012 (2009).mkv", "2012", 2009],
  ])("%s", (path, title, year) => expect(guessFromPath(path)).toEqual({ title, year }));
  it("reads the folder of a show, with or without a year", () => {
    expect(guessFromPath("/series/Shōgun (2024) [tvdbid-392573]", "show")).toEqual({ title: "Shōgun", year: 2024 });
    expect(guessFromPath("/series/La.Diplomate/", "show")).toEqual({ title: "La Diplomate", year: null });
  });
  it("gives up without a year", () => expect(guessFromPath("/films/film.mkv")).toBeNull());
});
