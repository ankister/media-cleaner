import type { DB } from "./db.js";
import { validateSchedule, type NotifySchedule } from "./notify/schedule.js";

export interface Settings {
  /** Days without any play (or since added, if never watched) before an item is proposed. */
  thresholdDays: number;
  /** Which server performs the actual deletion when the item exists on several. */
  deletePreference: "jellyfin" | "plex";
  /** Seconds between two polls of the live sessions. */
  pollIntervalSeconds: number;
  /** Hours between two library syncs + cleanup evaluations. */
  syncIntervalHours: number;
  /** Public URL of this app, used in notification links. */
  publicUrl: string;
  notifyOnNewCandidates: boolean;
  notifyOnDeletion: boolean;
  /** `alertSingleServer`: tell at once, whatever the schedule, when a media is on Plex or Jellyfin only. */
  discord: { enabled: boolean; webhookUrl: string; alertSingleServer: boolean; schedule: NotifySchedule };
  telegram: { enabled: boolean; botToken: string; chatId: string };
  email: {
    enabled: boolean;
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password: string;
    from: string;
    to: string;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  thresholdDays: 365,
  deletePreference: "jellyfin",
  pollIntervalSeconds: 15,
  syncIntervalHours: 6,
  publicUrl: "",
  notifyOnNewCandidates: true,
  notifyOnDeletion: true,
  discord: { enabled: false, webhookUrl: "", alertSingleServer: true, schedule: { mode: "monthly", day: 1, weekday: 1, hour: 9 } },
  telegram: { enabled: false, botToken: "", chatId: "" },
  email: { enabled: false, host: "", port: 587, secure: false, user: "", password: "", from: "", to: "" },
};

/** Fields never sent back to the browser in clear text. */
export const SECRET_PATHS = ["discord.webhookUrl", "telegram.botToken", "email.password"] as const;
export const SECRET_MASK = "••••••••";

export function getSettings(db: DB): Settings {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string } | undefined;
  const stored = row ? (JSON.parse(row.value) as Partial<Settings>) : {};
  return deepMerge(structuredClone(DEFAULT_SETTINGS), stored);
}

export function saveSettings(db: DB, patch: Partial<Settings>): Settings {
  const current = getSettings(db);
  const next = deepMerge(current, stripMasked(patch, current));
  validate(next);
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    JSON.stringify(next),
  );
  return next;
}

export function maskSettings(s: Settings): Settings {
  const copy = structuredClone(s);
  for (const p of SECRET_PATHS) {
    const [a, b] = p.split(".") as [keyof Settings, string];
    const obj = copy[a] as Record<string, unknown>;
    if (obj[b]) obj[b] = SECRET_MASK;
  }
  return copy;
}

function stripMasked(patch: any, current: any): any {
  if (!patch || typeof patch !== "object") return patch;
  const out: any = Array.isArray(patch) ? [] : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === SECRET_MASK) out[k] = current?.[k];
    else if (v && typeof v === "object") out[k] = stripMasked(v, current?.[k]);
    else out[k] = v;
  }
  return out;
}

function deepMerge<T>(base: T, patch: any): T {
  if (!patch || typeof patch !== "object") return base;
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in (base as any))) continue; // ignore unknown keys
    const cur = (base as any)[k];
    if (cur && typeof cur === "object" && !Array.isArray(cur) && v && typeof v === "object") deepMerge(cur, v);
    else if (v !== undefined) (base as any)[k] = v;
  }
  return base;
}

function validate(s: Settings) {
  const int = (v: unknown, min: number, max: number, name: string) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new Error(`${name} doit être entre ${min} et ${max}`);
  };
  int(s.thresholdDays, 1, 3650 * 2, "Le délai");
  int(s.pollIntervalSeconds, 5, 3600, "L'intervalle de suivi");
  int(s.syncIntervalHours, 1, 168, "L'intervalle de synchronisation");
  int(s.email.port, 1, 65535, "Le port SMTP");
  validateSchedule(s.discord.schedule);
  if (!["jellyfin", "plex"].includes(s.deletePreference)) throw new Error("Serveur de suppression invalide");
}
