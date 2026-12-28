import type { FastifyBaseLogger } from "fastify";
import { DAY_MS } from "../cleanup/engine.js";
import type { DB } from "../db.js";
import { getSettings, type Settings } from "../settings.js";
import { record, sendTo, SYNC_ERROR_TITLE, type Message } from "./index.js";
import { previousSlot } from "./schedule.js";

const STATE_KEY = "discord_digest";
const CHECK_MS = 60_000;
const RETRY_MS = 3600_000;

interface State {
  /** Schedule this state was computed for: changing it must not trigger a slot already in the past. */
  schedule: string;
  /** Slots at or before this date are settled. */
  settledAt: number;
  /** Deletions and errors after this date have not been reported yet. */
  since: number;
}

export function formatSize(bytes: number | null) {
  if (!bytes) return "";
  const gb = bytes / 1024 ** 3;
  return ` · ${gb >= 1 ? `${gb.toFixed(1)} Go` : `${Math.round(bytes / 1024 ** 2)} Mo`}`;
}

export function mediaLine(c: { kind: string; title: string; year: number | null; daysInactive: number; sizeBytes: number | null }) {
  return `${c.kind === "show" ? "📺" : "🎬"} ${c.title}${c.year ? ` (${c.year})` : ""} · ${c.daysInactive} j${formatSize(c.sizeBytes)}`;
}

function capped<T>(rows: T[], max: number, line: (row: T) => string) {
  return [...rows.slice(0, max).map(line), ...(rows.length > max ? [`… et ${rows.length - max} autre(s)`] : [])];
}

const total = (rows: { size_bytes: number | null }[]) => formatSize(rows.reduce((n, r) => n + (r.size_bytes ?? 0), 0));

/** Everything worth reporting since the previous summary, or null when there is nothing to say. */
export function buildDigest(db: DB, s: Settings, since: number, now: number): Message | null {
  const blocks: string[][] = [];
  let title = "Récapitulatif";

  if (s.notifyOnNewCandidates) {
    const pending = db
      .prepare(
        `SELECT m.kind, m.title, m.year, m.size_bytes, c.reference_at, c.detected_at
         FROM candidates c JOIN media_items m ON m.id = c.media_id
         WHERE c.status = 'pending' ORDER BY c.detected_at > ? DESC, m.size_bytes DESC`,
      )
      .all(since) as { kind: string; title: string; year: number | null; size_bytes: number | null; reference_at: number; detected_at: number }[];
    if (pending.length) {
      const fresh = pending.filter((c) => c.detected_at > since).length;
      title += ` : ${pending.length} média(s) à valider`;
      blocks.push([
        `**${pending.length} média(s) proposé(s) à la suppression${total(pending)}**${fresh ? `, dont ${fresh} depuis le dernier récapitulatif` : ""}`,
        ...capped(pending, 15, (c) => mediaLine({ ...c, sizeBytes: c.size_bytes, daysInactive: Math.floor((now - c.reference_at) / DAY_MS) })),
        "Rien ne sera supprimé sans votre validation.",
      ]);
    }
  }

  if (s.notifyOnDeletion) {
    const deleted = db.prepare("SELECT title, size_bytes FROM deletion_log WHERE deleted_at > ? ORDER BY deleted_at DESC").all(since) as {
      title: string;
      size_bytes: number | null;
    }[];
    if (deleted.length) blocks.push([`**${deleted.length} média(s) supprimé(s)${total(deleted)}**`, ...capped(deleted, 10, (d) => `✓ ${d.title}`)]);
    const failed = db
      .prepare("SELECT m.title, c.error FROM candidates c JOIN media_items m ON m.id = c.media_id WHERE c.status = 'failed' ORDER BY c.decided_at DESC")
      .all() as { title: string; error: string | null }[];
    if (failed.length) blocks.push([`**${failed.length} suppression(s) en échec**`, ...capped(failed, 5, (f) => `✗ ${f.title} : ${(f.error ?? "").slice(0, 150)}`)]);
  }

  const errors = db.prepare("SELECT body FROM notifications WHERE title = ? AND created_at > ? ORDER BY id DESC").all(SYNC_ERROR_TITLE, since) as {
    body: string;
  }[];
  if (errors.length) blocks.push([`**${errors.length} synchronisation(s) incomplète(s)**, la dernière :`, errors[0].body.slice(0, 400)]);

  if (!blocks.length) return null;
  return { title, lines: blocks.flatMap((b, i) => (i ? ["", ...b] : b)), level: errors.length ? "warning" : "info", path: "/cleanup" };
}

/** Sends the Discord summary at the chosen time, or as soon as possible afterwards if the app was stopped. */
export class DiscordDigest {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private retryAt = 0;

  constructor(
    private db: DB,
    private log: FastifyBaseLogger,
    private send: typeof sendTo = sendTo,
  ) {}

  start() {
    this.initState(Date.now());
    this.timer = setInterval(() => void this.check().catch((err) => this.log.error({ err }, "discord summary error")), CHECK_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** To call when the settings change, so that a new schedule only applies from now on. */
  settingsChanged(now = Date.now()) {
    this.retryAt = 0;
    this.initState(now);
  }

  private save(state: State) {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(STATE_KEY, JSON.stringify(state));
  }

  /** Current state, created or realigned when the schedule changed. Null when no summary is wanted. */
  private initState(now: number): State | null {
    const { enabled, schedule } = getSettings(this.db).discord;
    if (!enabled || schedule.mode === "immediate") {
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(STATE_KEY);
      return null;
    }
    const key = [schedule.mode, schedule.day, schedule.weekday, schedule.hour].join("/");
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(STATE_KEY) as { value: string } | undefined;
    const stored = row ? (JSON.parse(row.value) as State) : null;
    if (stored?.schedule === key) return stored;
    const state = { schedule: key, settledAt: now, since: stored?.since ?? now };
    this.save(state);
    return state;
  }

  async check(now = Date.now()) {
    if (this.busy) return;
    const state = this.initState(now);
    if (!state || now < this.retryAt) return;
    const s = getSettings(this.db);
    if (previousSlot(s.discord.schedule, now)! <= state.settledAt) return;

    this.busy = true;
    try {
      const msg = buildDigest(this.db, s, state.since, now);
      if (msg) await this.send("discord", s, msg);
      this.retryAt = 0;
      // Settings may have changed while sending: keep that schedule, only move the dates.
      const latest = this.initState(now);
      if (latest) this.save({ ...latest, settledAt: Math.max(latest.settledAt, now), since: now });
    } catch (err) {
      const message = (err as Error).message;
      this.log.error({ channel: "discord", err: message }, "notification failed");
      if (!this.retryAt)
        record(this.db, {
          title: "Récapitulatif Discord non envoyé",
          lines: [message, "Nouvel essai toutes les heures."],
          level: "error",
        });
      this.retryAt = now + RETRY_MS;
    } finally {
      this.busy = false;
    }
  }
}
