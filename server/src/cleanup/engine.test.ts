import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { saveSettings } from "../settings.js";
import { DAY_MS, evaluate, runEvaluation } from "./engine.js";

const NOW = Date.UTC(2026, 11, 20);

describe("evaluate", () => {
  it("uses the date added when never watched", () => {
    const r = evaluate({ addedAt: NOW - 400 * DAY_MS, lastWatchedAt: null, excluded: false }, NOW, 365);
    expect(r).toMatchObject({ eligible: true, referenceType: "added", daysInactive: 400 });
  });

  it("uses the latest play once watched", () => {
    const r = evaluate({ addedAt: NOW - 900 * DAY_MS, lastWatchedAt: NOW - 30 * DAY_MS, excluded: false }, NOW, 365);
    expect(r).toMatchObject({ eligible: false, referenceType: "watched", daysInactive: 30 });
  });

  it("restarts from the date added when the item was added again after its latest play", () => {
    const r = evaluate({ addedAt: NOW, lastWatchedAt: NOW - 1566 * DAY_MS, excluded: false }, NOW, 365);
    expect(r).toMatchObject({ eligible: false, referenceType: "added", daysInactive: 0 });
  });

  it("is eligible exactly at the threshold", () => {
    expect(evaluate({ addedAt: NOW - 365 * DAY_MS, lastWatchedAt: null, excluded: false }, NOW, 365).eligible).toBe(true);
    expect(evaluate({ addedAt: NOW - 364 * DAY_MS, lastWatchedAt: null, excluded: false }, NOW, 365).eligible).toBe(false);
  });

  it("never proposes excluded items", () => {
    expect(evaluate({ addedAt: NOW - 2000 * DAY_MS, lastWatchedAt: null, excluded: true }, NOW, 365).eligible).toBe(false);
  });

  it("ignores items without any date", () => {
    expect(evaluate({ addedAt: null, lastWatchedAt: null, excluded: false }, NOW, 365).eligible).toBe(false);
  });
});

describe("runEvaluation", () => {
  function setup() {
    const db = openDb(":memory:");
    saveSettings(db, { thresholdDays: 365 });
    const add = db.prepare(
      "INSERT INTO media_items (kind, title, added_at, last_watched_at, excluded, created_at, updated_at) VALUES ('movie', ?, ?, ?, ?, 0, 0)",
    );
    const old = add.run("Old", NOW - 500 * DAY_MS, null, 0).lastInsertRowid as number;
    const recent = add.run("Recent", NOW - 500 * DAY_MS, NOW - 10 * DAY_MS, 0).lastInsertRowid as number;
    const excluded = add.run("Excluded", NOW - 500 * DAY_MS, null, 1).lastInsertRowid as number;
    return { db, old, recent, excluded };
  }

  it("creates proposals only for eligible items, once", () => {
    const { db, old } = setup();
    const first = runEvaluation(db, NOW);
    expect(first.map((c) => c.mediaId)).toEqual([old]);
    expect(runEvaluation(db, NOW)).toEqual([]);
    const rows = db.prepare("SELECT status FROM candidates").all();
    expect(rows).toEqual([{ status: "pending" }]);
  });

  it("withdraws a proposal when the item is watched again", () => {
    const { db, old } = setup();
    runEvaluation(db, NOW);
    db.prepare("UPDATE media_items SET last_watched_at = ? WHERE id = ?").run(NOW - DAY_MS, old);
    runEvaluation(db, NOW);
    expect(db.prepare("SELECT status FROM candidates").get()).toEqual({ status: "dismissed" });
  });

  it("withdraws a proposal when the item is excluded", () => {
    const { db, old } = setup();
    runEvaluation(db, NOW);
    db.prepare("UPDATE media_items SET excluded = 1 WHERE id = ?").run(old);
    runEvaluation(db, NOW);
    expect(db.prepare("SELECT status FROM candidates").get()).toEqual({ status: "dismissed" });
  });

  it("respects a 'keep' decision until it expires", () => {
    const { db } = setup();
    runEvaluation(db, NOW);
    db.prepare("UPDATE candidates SET status = 'kept', keep_until = ?").run(NOW + 30 * DAY_MS);
    expect(runEvaluation(db, NOW + 10 * DAY_MS)).toEqual([]);
    expect(runEvaluation(db, NOW + 31 * DAY_MS)).toHaveLength(1);
  });
});
