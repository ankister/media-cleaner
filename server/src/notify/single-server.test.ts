import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../db.js";
import { upsertItem, type SyncReport } from "../library/sync.js";
import type { LibraryItem } from "../servers/types.js";
import { saveSettings } from "../settings.js";
import type { Message } from "./index.js";
import { alertSingleServer } from "./single-server.js";

const HOUR = 3600_000;
const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
const lib = { id: "L", name: "Films" };

function setup() {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO servers (id, type, name, url, token, last_sync_at, created_at) VALUES (1, 'plex', 'Plex', 'x', 't', 1, 0), (2, 'jellyfin', 'Jellyfin', 'y', 't', 1, 0)",
  ).run();
  saveSettings(db, { discord: { enabled: true, webhookUrl: "http://discord.invalid" } } as any);
  const sent: Message[] = [];
  const send = vi.fn(async (_c: unknown, _s: unknown, m: Message) => void sent.push(m));
  const add = (server: 1 | 2, n: number, over: Partial<LibraryItem> = {}) =>
    upsertItem(
      db,
      server,
      lib,
      { externalId: `e${n}`, kind: "movie", title: `Film ${n}`, year: 2020, addedAt: 1000, guids: [`imdb:tt${n}`], sizeBytes: null, thumb: null, lastViewedAt: null, ...over },
      1,
    );
  const drop = (server: 1 | 2, n: number) => db.prepare("DELETE FROM media_refs WHERE server_id = ? AND external_id = ?").run(server, `e${n}`);
  const sync = (hour: number, error?: string) =>
    alertSingleServer(db, log, { startedAt: hour * HOUR, servers: [{ id: 1, name: "Plex", error }] } as unknown as SyncReport, send);
  return { db, sent, send, add, drop, sync };
}

describe("alertSingleServer", () => {
  it("reports at once what a second sync confirms, in one message, then never again", async () => {
    const { db, sent, add, sync } = setup();
    add(1, 1);
    add(1, 2);
    add(2, 2);
    add(2, 3, { kind: "show", title: "Série" });
    await sync(6);
    await sync(6.1); // manual sync right after the first one
    expect(sent).toHaveLength(0);
    await sync(12);
    await sync(18);
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toBe("2 médias présents sur un seul serveur");
    expect(sent[0].lines).toEqual(["**Uniquement sur Plex (1)**", "🎬 Film 1 (2020)", "", "**Uniquement sur Jellyfin (1)**", "📺 Série (2020)"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM notifications").get()).toEqual({ n: 1 });
  });

  it("ignores a media the other server had simply not scanned yet", async () => {
    const { sent, add, sync } = setup();
    add(1, 1);
    await sync(6);
    add(2, 1);
    await sync(12);
    await sync(18);
    expect(sent).toHaveLength(0);
  });

  it("reports again a media that was back on both servers, or that changed side", async () => {
    const { sent, add, drop, sync } = setup();
    add(1, 1);
    for (const h of [6, 12]) await sync(h);
    add(2, 1);
    await sync(18);
    drop(1, 1);
    for (const h of [24, 30]) await sync(h);
    expect(sent.map((m) => m.title)).toEqual(["Média présent uniquement sur Plex", "Média présent uniquement sur Jellyfin"]);
    expect(sent[1].path).toBe("/library?filter=only_jellyfin");
    drop(2, 1);
    add(1, 1);
    for (const h of [36, 42]) await sync(h);
    expect(sent).toHaveLength(3);
  });

  it("concludes nothing from a failed sync or with a single type of server", async () => {
    const { db, sent, add, sync } = setup();
    add(1, 1);
    await sync(6, "HTTP 500");
    await sync(12);
    await sync(18, "HTTP 500");
    expect(sent).toHaveLength(0);
    db.prepare("UPDATE servers SET enabled = 0 WHERE id = 2").run();
    await sync(24);
    expect(sent).toHaveLength(0);
  });

  it("tries again at the next sync when Discord fails", async () => {
    const { send, sent, add, sync } = setup();
    add(1, 1);
    await sync(6);
    send.mockRejectedValueOnce(new Error("HTTP 500"));
    for (const h of [12, 18, 24]) await sync(h);
    expect(send).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing when turned off, and flags entries without files", async () => {
    const { db, sent, add, sync } = setup();
    add(2, 1);
    db.prepare("UPDATE media_refs SET files_state = 'missing'").run();
    saveSettings(db, { discord: { alertSingleServer: false } } as any);
    for (const h of [6, 12]) await sync(h);
    expect(sent).toHaveLength(0);
    saveSettings(db, { discord: { alertSingleServer: true } } as any);
    await sync(18);
    expect(sent[0].lines[1]).toBe("🎬 Film 1 (2020) · fichiers introuvables");
  });

  it("caps a long list", async () => {
    const { sent, add, sync } = setup();
    for (let n = 1; n <= 40; n++) add(1, n);
    for (const h of [6, 12]) await sync(h);
    expect(sent[0].lines).toHaveLength(17);
    expect(sent[0].lines.at(-1)).toBe("… et 25 autre(s)");
  });
});
