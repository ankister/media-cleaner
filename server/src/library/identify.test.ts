import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import type { LibraryItem } from "../servers/types.js";
import { guessFromPath, identifyApply, identifySearch } from "./identify.js";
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
      expect(results.map((r) => r.onPlex)).toEqual([false, true]);
      expect(calls[0].body).toEqual({ ItemId: "j", SearchInfo: { Name: "Bon", Year: 2020, ProviderIds: {} } });
      await expect(identifyApply(db, jelly, results[1])).rejects.toThrow("n'a pas conservé");
      ignore = false;
      expect(await identifyApply(db, jelly, results[1])).toEqual({ title: "Bon film", year: 2020, linked: true });
      expect((db.prepare("SELECT media_id FROM media_refs WHERE external_id = 'j'").get() as any).media_id).toBe(plex);
      await expect(identifyApply(db, plex, results[1])).rejects.toThrow("uniquement sur Jellyfin");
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
  it("gives up without a year", () => expect(guessFromPath("/films/film.mkv")).toBeNull());
});
