/** When a channel is allowed to send. Anything but "immediate" groups everything into one summary. */
export interface NotifySchedule {
  mode: "immediate" | "daily" | "weekly" | "monthly";
  /** Monthly: day of the month. Shorter months use their last day. */
  day: number;
  /** Weekly: 0 = Sunday … 6 = Saturday, as in Date.getDay(). */
  weekday: number;
  /** Local hour (TZ of the container). */
  hour: number;
}

export function validateSchedule(s: NotifySchedule) {
  if (!["immediate", "daily", "weekly", "monthly"].includes(s.mode)) throw new Error("Fréquence de notification invalide");
  const int = (v: unknown, min: number, max: number, name: string) => {
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new Error(`${name} doit être entre ${min} et ${max}`);
  };
  int(s.day, 1, 31, "Le jour du mois");
  int(s.weekday, 0, 6, "Le jour de la semaine");
  int(s.hour, 0, 23, "L'heure d'envoi");
}

/** The `offset`-th slot counted from the day, week or month containing `at`. */
function slot(s: NotifySchedule, at: Date, offset: number): number {
  const y = at.getFullYear();
  const m = at.getMonth();
  if (s.mode === "monthly") {
    const lastDay = new Date(y, m + offset + 1, 0).getDate();
    return new Date(y, m + offset, Math.min(s.day, lastDay), s.hour).getTime();
  }
  const day = s.mode === "weekly" ? at.getDate() - at.getDay() + s.weekday + offset * 7 : at.getDate() + offset;
  return new Date(y, m, day, s.hour).getTime();
}

/** Latest send time at or before `now`. Null when sending immediately. */
export function previousSlot(s: NotifySchedule, now: number): number | null {
  if (s.mode === "immediate") return null;
  const at = new Date(now);
  const current = slot(s, at, 0);
  return current <= now ? current : slot(s, at, -1);
}

/** First send time after `now`. Null when sending immediately. */
export function nextSlot(s: NotifySchedule, now: number): number | null {
  if (s.mode === "immediate") return null;
  const at = new Date(now);
  const current = slot(s, at, 0);
  return current > now ? current : slot(s, at, 1);
}
