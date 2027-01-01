import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../db.js";
import { getSettings, saveSettings, type Settings } from "../settings.js";
import { DiscordDigest } from "./digest.js";
import { notify, SYNC_ERROR_TITLE, type Message } from "./index.js";
import { nextSlot, previousSlot, type NotifySchedule } from "./schedule.js";

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const monthly: NotifySchedule = { mode: "monthly", day: 1, weekday: 1, hour: 9 };
const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;

describe("schedule", () => {
  it("monthly: the 1st at the chosen hour, across a new year", () => {
    expect(nextSlot(monthly, at(2026, 12, 28))).toBe(at(2027, 1, 1, 9));
    expect(previousSlot(monthly, at(2027, 1, 1, 8, 59))).toBe(at(2026, 12, 1, 9));
    expect(previousSlot(monthly, at(2027, 1, 1, 9))).toBe(at(2027, 1, 1, 9));
    expect(nextSlot(monthly, at(2027, 1, 1, 9))).toBe(at(2027, 2, 1, 9));
  });

  it("monthly: uses the last day of shorter months", () => {
    const s = { ...monthly, day: 31 };
    expect(nextSlot(s, at(2027, 2, 3))).toBe(at(2027, 2, 28, 9));
    expect(nextSlot(s, at(2027, 2, 28, 10))).toBe(at(2027, 3, 31, 9));
    expect(previousSlot(s, at(2027, 3, 30))).toBe(at(2027, 2, 28, 9));
  });

  it("weekly, daily and immediate", () => {
    const weekly = { ...monthly, mode: "weekly" as const }; // Monday; 2026-12-28 is a Monday
    expect(nextSlot(weekly, at(2026, 12, 28, 8))).toBe(at(2026, 12, 28, 9));
    expect(nextSlot(weekly, at(2026, 12, 28, 9))).toBe(at(2027, 1, 4, 9));
    expect(previousSlot(weekly, at(2026, 12, 27))).toBe(at(2026, 12, 21, 9));
    const daily = { ...monthly, mode: "daily" as const };
    expect(nextSlot(daily, at(2026, 12, 31, 10))).toBe(at(2027, 1, 1, 9));
    expect(nextSlot({ ...monthly, mode: "immediate" }, 0)).toBeNull();
  });
});

describe("DiscordDigest", () => {
  function setup() {
    const db = openDb(":memory:");
    saveSettings(db, { discord: { enabled: true, webhookUrl: "http://discord.invalid" } } as Partial<Settings>);
    const id = db
      .prepare("INSERT INTO media_items (kind, title, year, added_at, size_bytes, created_at, updated_at) VALUES ('movie', 'Vieux film', 2010, 0, ?, 0, 0)")
      .run(2 * 1024 ** 3).lastInsertRowid;
    db.prepare("INSERT INTO candidates (media_id, status, reference_at, reference_type, detected_at) VALUES (?, 'pending', ?, 'added', ?)").run(
      id,
      at(2025, 12, 1),
      at(2026, 12, 29),
    );
    const sent: Message[] = [];
    const send = vi.fn(async (_c: unknown, _s: unknown, m: Message) => void sent.push(m));
    return { db, sent, send, digest: new DiscordDigest(db, log, send) };
  }

  it("defaults to the 1st of the month, also for settings saved before the option existed", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify({ discord: { enabled: true, webhookUrl: "x" } }));
    expect(getSettings(db).discord).toEqual({ enabled: true, webhookUrl: "x", alertSingleServer: true, schedule: monthly });
  });

  it("sends nothing before the 1st, then a single summary", async () => {
    const { digest, sent } = setup();
    for (const t of [at(2026, 12, 28), at(2026, 12, 31, 23), at(2027, 1, 1, 8, 59)]) await digest.check(t);
    expect(sent).toHaveLength(0);
    for (const t of [at(2027, 1, 1, 9), at(2027, 1, 1, 9, 1), at(2027, 1, 31)]) await digest.check(t);
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toContain("1 média(s) à valider");
    expect(sent[0].lines.join("\n")).toContain("🎬 Vieux film (2010) · 396 j · 2.0 Go");
    await digest.check(at(2027, 2, 1, 9));
    expect(sent).toHaveLength(2);
  });

  it("catches up when the app was stopped at the planned time, even after a restart", async () => {
    const { db, digest, sent, send } = setup();
    await digest.check(at(2026, 12, 28));
    await new DiscordDigest(db, log, send).check(at(2027, 1, 3));
    expect(sent).toHaveLength(1);
  });

  it("does not send at once when the new schedule has a slot in the past", async () => {
    const { db, digest, sent } = setup();
    await digest.check(at(2026, 12, 28));
    saveSettings(db, { discord: { schedule: { day: 15 } } } as any);
    digest.settingsChanged(at(2026, 12, 29));
    await digest.check(at(2026, 12, 29, 1));
    expect(sent).toHaveLength(0);
    await digest.check(at(2027, 1, 15, 9));
    expect(sent).toHaveLength(1);
  });

  it("sends nothing when there is nothing to report, or when disabled", async () => {
    const { db, digest, sent } = setup();
    db.prepare("DELETE FROM candidates").run();
    await digest.check(at(2026, 12, 28));
    await digest.check(at(2027, 1, 1, 9));
    saveSettings(db, { discord: { enabled: false } } as any);
    await digest.check(at(2027, 2, 1, 9));
    expect(sent).toHaveLength(0);
  });

  it("reports deletions and sync errors once", async () => {
    const { db, digest, sent } = setup();
    await digest.check(at(2026, 12, 28));
    db.prepare("INSERT INTO deletion_log (title, kind, size_bytes, deleted_at) VALUES ('Parti', 'movie', 1, ?)").run(at(2026, 12, 30));
    db.prepare("INSERT INTO notifications (created_at, level, title, body) VALUES (?, 'error', ?, 'Plex : HTTP 500')").run(at(2026, 12, 30), SYNC_ERROR_TITLE);
    await digest.check(at(2027, 1, 1, 9));
    await digest.check(at(2027, 2, 1, 9));
    expect(sent[0].lines.join("\n")).toMatch(/✓ Parti[\s\S]*Plex : HTTP 500/);
    expect(sent[1].lines.join("\n")).not.toMatch(/Parti|HTTP 500/);
  });

  it("retries hourly after a failure and says so in the app once", async () => {
    const { db, digest, send, sent } = setup();
    await digest.check(at(2026, 12, 28));
    send.mockRejectedValueOnce(new Error("HTTP 500")).mockRejectedValueOnce(new Error("HTTP 500"));
    for (const t of [at(2027, 1, 1, 9), at(2027, 1, 1, 9, 1), at(2027, 1, 1, 10), at(2027, 1, 1, 11)]) await digest.check(t);
    expect(send).toHaveBeenCalledTimes(3);
    expect(sent).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM notifications").get()).toEqual({ n: 1 });
  });

  it("notify() reaches Discord at once only in immediate mode", async () => {
    const { db } = setup();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
    await notify(db, log, { title: "t", lines: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    saveSettings(db, { discord: { schedule: { mode: "immediate" } } } as any);
    await notify(db, log, { title: "t", lines: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockRestore();
  });

  it("rejects an invalid schedule", () => {
    const { db } = setup();
    expect(() => saveSettings(db, { discord: { schedule: { day: 32 } } } as any)).toThrow("jour du mois");
  });
});
