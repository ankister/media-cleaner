import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { upsertItem } from "./sync.js";
import { presenceSummary } from "./presence.js";
import type { LibraryItem } from "../servers/types.js";

function item(over: Partial<LibraryItem>): LibraryItem {
  return { externalId: "1", kind: "movie", title: "Film", year: 2020, addedAt: 1000, guids: [], sizeBytes: null, thumb: null, lastViewedAt: null, ...over };
}
const lib = { id: "L", name: "Films" };

function setup() {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO servers (id, type, name, url, token, last_sync_at, created_at) VALUES (1, 'plex', 'Plex', 'x', 't', 1, 0), (2, 'jellyfin', 'Jellyfin', 'y', 't', 1, 0)",
  ).run();
  upsertItem(db, 1, lib, item({ externalId: "p1", title: "Partout", guids: ["imdb:tt1"] }), 1);
  upsertItem(db, 2, lib, item({ externalId: "j1", title: "Partout", guids: ["imdb:tt1"] }), 1);
  upsertItem(db, 1, lib, item({ externalId: "p2", title: "Seulement Plex", guids: ["imdb:tt2"] }), 1);
  upsertItem(db, 2, lib, item({ externalId: "j3", title: "Seulement Jellyfin", kind: "show", guids: ["tvdb:3"] }), 1);
  upsertItem(db, 2, lib, item({ externalId: "j4", title: "Autre Jellyfin", guids: ["imdb:tt4"] }), 1);
  return db;
}

describe("presence on a single server", () => {
  it("counts items missing from the other server", () => {
    expect(presenceSummary(setup())).toEqual({ comparable: true, onlyPlex: 1, onlyJellyfin: 2 });
  });

  it("is not comparable with a single server type", () => {
    const db = setup();
    db.prepare("UPDATE servers SET enabled = 0 WHERE type = 'jellyfin'").run();
    expect(presenceSummary(db)).toEqual({ comparable: false, onlyPlex: 0, onlyJellyfin: 0 });
  });

  it("waits for both servers to be synced", () => {
    const db = setup();
    db.prepare("UPDATE servers SET last_sync_at = NULL WHERE type = 'plex'").run();
    expect(presenceSummary(db).comparable).toBe(false);
  });
});
