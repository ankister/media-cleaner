import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import Storage from "./Storage";
import { useApi } from "../hooks";
import { ErrorBox, PageHeader } from "../components/ui";
import { fmtHours } from "../format";

const PERIODS = [
  { days: 7, label: "7 jours" },
  { days: 30, label: "30 jours" },
  { days: 90, label: "90 jours" },
  { days: 365, label: "1 an" },
];

const VIEWS = [
  { key: "plays", label: "Visionnages" },
  { key: "storage", label: "Espace disque" },
];

export default function Stats() {
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "storage" ? "storage" : "plays";
  return (
    <div>
      <PageHeader title="Statistiques" />
      <div className="mb-4 flex gap-1 rounded-lg bg-panel-2 p-1">
        {VIEWS.map((v) => (
          <button key={v.key} aria-pressed={view === v.key} onClick={() => setParams(v.key === "plays" ? {} : { view: v.key }, { replace: true })} className={`flex-1 rounded-md px-3 py-1.5 text-sm ${view === v.key ? "bg-accent text-white" : "text-ink-2 hover:text-ink"}`}>
            {v.label}
          </button>
        ))}
      </div>
      {view === "storage" ? <Storage /> : <Plays />}
    </div>
  );
}

function Plays() {
  const [days, setDays] = useState(30);
  const { data, error } = useApi<any>(`/stats?days=${days}`);

  return (
    <div>
      <div className="mb-4 flex">
        <div className="flex rounded-lg bg-panel-2 p-1">
          {PERIODS.map((p) => (
            <button key={p.days} onClick={() => setDays(p.days)} className={`rounded-md px-3 py-1.5 text-sm ${days === p.days ? "bg-accent text-white" : "text-ink-2 hover:text-ink"}`}>
              {p.label}
            </button>
          ))}
        </div>
      </div>
      {error && <ErrorBox message={error} />}
      {data && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Lectures" value={data.totals.plays} />
            <Stat label="Temps de visionnage" value={fmtHours(data.totals.watchedMs)} hint="Sessions suivies en direct uniquement" />
            <Stat label="Utilisateurs actifs" value={data.totals.users} />
            <Stat label="Titres différents" value={data.totals.titles} />
          </div>
          <div className="card mb-4 p-4">
            <h2 className="mb-3 font-semibold">Lectures par jour</h2>
            <DailyChart rows={data.perDay} days={days} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <BarList title="Utilisateurs" rows={data.topUsers} extra={(r) => fmtHours(r.watchedMs)} />
            <BarList title="Films les plus vus" rows={data.topMovies.map((r: any) => ({ ...r, name: r.year ? `${r.name} (${r.year})` : r.name }))} />
            <BarList title="Séries les plus vues" rows={data.topShows} unit="épisodes" />
            <BarList title="Plateformes" rows={data.platforms} />
            <BarList title="Mode de lecture" rows={data.playMethods} />
            <BarList title="Serveurs" rows={data.servers} />
          </div>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="card p-4" title={hint}>
      <p className="text-xs text-ink-2">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

/** Single series, one hue: no legend needed. Each column has a hover tooltip and the period total is shown as text. */
function DailyChart({ rows, days }: { rows: { day: string; plays: number; movies: number; episodes: number }[]; days: number }) {
  const series = useMemo(() => {
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const out: { day: string; plays: number; movies: number; episodes: number }[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      out.push(byDay.get(key) ?? { day: key, plays: 0, movies: 0, episodes: 0 });
    }
    return out;
  }, [rows, days]);
  const max = Math.max(1, ...series.map((s) => s.plays));
  const [hover, setHover] = useState<number | null>(null);
  const fmt = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
  const h = hover !== null ? series[hover] : null;

  return (
    <div>
      <div className="mb-2 h-5 text-sm text-ink-2">
        {h ? (
          <span>
            <span className="text-ink">{fmt(h.day)}</span> · {h.plays} lecture(s) · {h.movies} film(s), {h.episodes} épisode(s)
          </span>
        ) : (
          <span>Survolez une barre pour le détail</span>
        )}
      </div>
      <div className="flex h-40 items-end gap-[2px]" onMouseLeave={() => setHover(null)}>
        {series.map((s, i) => (
          <div key={s.day} className="flex h-full flex-1 cursor-default items-end" onMouseEnter={() => setHover(i)} onTouchStart={() => setHover(i)}>
            <div
              className="w-full rounded-t-[4px] transition-opacity"
              style={{
                height: `${(s.plays / max) * 100}%`,
                minHeight: s.plays ? 2 : 0,
                background: "var(--color-accent)",
                opacity: hover === null || hover === i ? 1 : 0.45,
              }}
            />
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between border-t border-line pt-1 text-xs text-ink-2">
        <span>{fmt(series[0].day)}</span>
        <span>max {max} / jour</span>
        <span>{fmt(series[series.length - 1].day)}</span>
      </div>
    </div>
  );
}

function BarList({ title, rows, extra, unit = "lectures" }: { title: string; rows: { name: string; plays: number }[]; extra?: (r: any) => string; unit?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.plays));
  return (
    <div className="card p-4">
      <h2 className="mb-3 font-semibold">{title}</h2>
      {rows.length === 0 && <p className="text-sm text-ink-2">Pas de données</p>}
      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.name} title={`${r.name} : ${r.plays} ${unit}`}>
            <div className="mb-1 flex justify-between gap-2 text-sm">
              <span className="truncate">{r.name || "Inconnu"}</span>
              <span className="shrink-0 tabular-nums text-ink-2">
                {r.plays}
                {extra ? ` · ${extra(r)}` : ""}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-panel-2">
              <div className="h-full rounded-full bg-accent" style={{ width: `${(r.plays / max) * 100}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
