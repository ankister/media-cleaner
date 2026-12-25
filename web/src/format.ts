const dateFmt = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", year: "numeric" });
const dateTimeFmt = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export const fmtDate = (ms: number | null | undefined) => (ms ? dateFmt.format(ms) : "—");
export const fmtDateTime = (ms: number | null | undefined) => (ms ? dateTimeFmt.format(ms) : "—");

export function fmtDuration(ms: number | null | undefined) {
  if (!ms) return "0 min";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${String(m % 60).padStart(2, "0")}`;
}

export function fmtHours(ms: number) {
  const h = ms / 3600000;
  return h >= 10 ? `${Math.round(h)} h` : `${h.toFixed(1).replace(".", ",")} h`;
}

export function fmtSize(bytes: number | null | undefined) {
  if (!bytes) return "—";
  const units = ["o", "Ko", "Mo", "Go", "To"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i < 2 ? 0 : 1).replace(".", ",")} ${units[i]}`;
}

export function fmtDays(days: number | null | undefined) {
  if (days === null || days === undefined) return "—";
  if (days < 1) return "aujourd'hui";
  if (days < 60) return `${days} j`;
  if (days < 365) return `${Math.round(days / 30.4)} mois`;
  const years = Math.round((days / 365) * 10) / 10;
  return `${String(years).replace(".", ",")} an${years >= 2 ? "s" : ""}`;
}

export function relative(ms: number | null | undefined) {
  if (!ms) return "jamais";
  const days = Math.floor((Date.now() - ms) / 86400000);
  return days < 1 ? "aujourd'hui" : `il y a ${fmtDays(days)}`;
}
