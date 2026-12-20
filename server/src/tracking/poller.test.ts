import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { SessionTracker, qualifies } from "./poller.js";
import type { LiveSession } from "../servers/types.js";

const log = { warn() {}, info() {}, error() {} } as any;

function session(over: Partial<LiveSession> = {}): LiveSession {
  return {
    sessionKey: "s1", userExternalId: "u1", userName: "Antoine", mediaType: "movie", itemExternalId: "m1", parentExternalId: "m1",
    title: "Film", grandparentTitle: null, season: null, episode: null, year: 2020, thumb: null, player: "TV", device: "TV",
    platform: "Android", product: "Plex", ip: null, playMethod: "direct play", state: "playing", durationMs: 100 * 60_000, positionMs: 0,
    ...over,
  };
}

function setup() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO servers (id, type, name, url, token, created_at) VALUES (1, 'plex', 'Plex', 'http://x', 't', 0)").run();
  return db;
}

describe("qualifies", () => {
  it("needs 10 minutes or 10 %", () => {
    expect(qualifies(9 * 60_000, 200 * 60_000)).toBe(false);
    expect(qualifies(10 * 60_000, 200 * 60_000)).toBe(true);
    expect(qualifies(2 * 60_000, 20 * 60_000)).toBe(true);
  });
});

describe("SessionTracker", () => {
  it("records a play and its watch mark once it qualifies", () => {
    const db = setup();
    const t = new SessionTracker(db, log);
    const t0 = 1_000_000;
    t.apply(1, "Plex", [session()], t0);
    for (let i = 1; i <= 12; i++) t.apply(1, "Plex", [session({ positionMs: i * 60_000 })], t0 + i * 60_000);
    expect(db.prepare("SELECT COUNT(*) AS n FROM watch_marks").get()).toEqual({ n: 1 });
    t.apply(1, "Plex", [], t0 + 13 * 60_000);
    const row = db.prepare("SELECT stopped_at, watched_ms FROM history").get() as any;
    expect(row.stopped_at).toBe(t0 + 13 * 60_000);
    expect(row.watched_ms).toBe(13 * 60_000);
  });

  it("does not count paused time", () => {
    const db = setup();
    const t = new SessionTracker(db, log);
    t.apply(1, "Plex", [session({ state: "paused" })], 0);
    t.apply(1, "Plex", [session({ state: "paused" })], 60_000);
    t.apply(1, "Plex", [], 120_000);
    expect((db.prepare("SELECT watched_ms FROM history").get() as any).watched_ms).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM watch_marks").get()).toEqual({ n: 0 });
  });

  it("resumes a session left open by a restart instead of duplicating it", () => {
    const db = setup();
    new SessionTracker(db, log).apply(1, "Plex", [session()], 0);
    const t2 = new SessionTracker(db, log);
    t2.apply(1, "Plex", [session()], 30_000);
    expect(db.prepare("SELECT COUNT(*) AS n FROM history").get()).toEqual({ n: 1 });
    expect(t2.list()).toHaveLength(1);
  });

  it("splits autoplayed episodes into separate plays", () => {
    const db = setup();
    const t = new SessionTracker(db, log);
    t.apply(1, "Plex", [session({ mediaType: "episode", itemExternalId: "e1", parentExternalId: "show" })], 0);
    t.apply(1, "Plex", [session({ mediaType: "episode", itemExternalId: "e2", parentExternalId: "show" })], 60_000);
    expect(db.prepare("SELECT COUNT(*) AS n FROM history").get()).toEqual({ n: 2 });
  });
});
