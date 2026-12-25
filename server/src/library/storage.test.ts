import { expect, it } from "vitest";
import { openDb } from "../db.js";
import { storageSummary } from "./storage.js";

it("groups disk usage by kind and by last play", () => {
  const db = openDb(":memory:");
  const now = 2000 * 86400_000;
  const add = db.prepare("INSERT INTO media_items (kind, title, size_bytes, last_watched_at, removed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)");
  const ago = (d: number) => now - d * 86400_000;
  add.run("show", "Récente", 100, ago(3), null);
  add.run("show", "Vieille", 300, ago(800), null);
  add.run("movie", "Pile un an", 40, ago(365), null);
  add.run("movie", "Jamais vu", 20, null, null);
  add.run("movie", "Sans taille", null, ago(100), null);
  add.run("movie", "Supprimé", 999, ago(3), now);
  db.prepare("INSERT INTO candidates (media_id, status, reference_at, reference_type, detected_at) VALUES (2, 'pending', 0, 'watched', 0)").run();

  const s = storageSummary(db, now);
  expect(s.totals).toEqual({ showBytes: 400, movieBytes: 60, shows: 2, movies: 3, unknown: 1 });
  expect(s.buckets).toEqual([
    { key: "lt3m", showBytes: 100, movieBytes: 0, shows: 1, movies: 0 },
    { key: "lt1y", showBytes: 0, movieBytes: 0, shows: 0, movies: 1 },
    { key: "lt2y", showBytes: 0, movieBytes: 40, shows: 0, movies: 1 },
    { key: "gt2y", showBytes: 300, movieBytes: 0, shows: 1, movies: 0 },
    { key: "never", showBytes: 0, movieBytes: 20, shows: 0, movies: 1 },
  ]);
  expect(s.topShows.map((r: any) => r.title)).toEqual(["Vieille", "Récente"]);
  expect(s.topMovies.map((r: any) => r.title)).toEqual(["Pile un an", "Jamais vu"]);
  expect(s.pending).toEqual({ count: 1, bytes: 300 });
});
