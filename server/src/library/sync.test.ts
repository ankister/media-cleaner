import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { applyWatchImport, recomputeLastWatched, upsertItem } from "./sync.js";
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
