import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { HardDrive } from "lucide-react";
import { useApi } from "../hooks";
import { Empty, ErrorBox } from "../components/ui";
import { fmtSize } from "../format";

interface Bucket { key: string; showBytes: number; movieBytes: number; shows: number; movies: number }
interface Item { id: number; title: string; year: number | null; bytes: number }
interface StorageData {
  totals: { showBytes: number; movieBytes: number; shows: number; movies: number; unknown: number };
  buckets: Bucket[];
  topShows: Item[];
  topMovies: Item[];
  pending: { count: number; bytes: number };
}

// One colour per kind, the same in every chart. Pair checked for colour blindness on the panel background.
const SHOW_COLOR = "var(--color-accent)";
const MOVIE_COLOR = "var(--color-movie)";

const BUCKET_LABELS: Record<string, string> = {
  lt3m: "Vu il y a moins de 3 mois",
  lt1y: "Vu il y a 3 mois à 1 an",
  lt2y: "Vu il y a 1 à 2 ans",
  gt2y: "Vu il y a plus de 2 ans",
  never: "Jamais vu",
};

export default function Storage() {
  const { data, error } = useApi<StorageData>("/storage");
  if (error) return <ErrorBox message={error} />;
  if (!data) return null;
  const { totals, pending } = data;
  const total = totals.showBytes + totals.movieBytes;
  if (!total)
    return (
      <Empty icon={<HardDrive size={28} />} title="Aucune taille connue">
        Les tailles sont lues à chaque synchronisation des serveurs.
      </Empty>
    );
  const share = (bytes: number) => `${Math.round((bytes / total) * 100)} %`;
  return (
    <>
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="Espace occupé" value={fmtSize(total)} detail={totals.unknown ? `${totals.unknown} média(s) sans taille connue` : `${totals.shows + totals.movies} médias`} />
        <Tile label="Séries" value={fmtSize(totals.showBytes)} detail={`${share(totals.showBytes)} · ${totals.shows} série(s)`} />
        <Tile label="Films" value={fmtSize(totals.movieBytes)} detail={`${share(totals.movieBytes)} · ${totals.movies} film(s)`} />
        <Link to="/cleanup" className="block hover:brightness-125">
          <Tile label="Récupérable" value={fmtSize(pending.bytes)} detail={`${pending.count} proposition(s) à valider`} />
        </Link>
      </div>
      <WatchedChart buckets={data.buckets} />
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <TopChart title="Séries les plus volumineuses" kind="show" rows={data.topShows} color={SHOW_COLOR} />
        <TopChart title="Films les plus volumineux" kind="movie" rows={data.topMovies} color={MOVIE_COLOR} />
      </div>
    </>
  );
}

function Tile({ label, value, detail }: { label: string; value: ReactNode; detail: string }) {
  return (
    <div className="card h-full p-4">
      <p className="text-xs text-ink-2">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
      <p className="mt-1 text-xs text-ink-2">{detail}</p>
    </div>
  );
}

function WatchedChart({ buckets }: { buckets: Bucket[] }) {
  const max = Math.max(1, ...buckets.map((b) => b.showBytes + b.movieBytes));
  return (
    <div className="card mb-4 p-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="font-semibold">Espace occupé selon la dernière lecture</h2>
        <div className="flex gap-4 text-xs text-ink-2">
          <Legend color={SHOW_COLOR} label="Séries" />
          <Legend color={MOVIE_COLOR} label="Films" />
        </div>
      </div>
      <ul className="space-y-3">
        {buckets.map((b) => {
          const segments = [
            { name: "Séries", bytes: b.showBytes, count: b.shows, color: SHOW_COLOR },
            { name: "Films", bytes: b.movieBytes, count: b.movies, color: MOVIE_COLOR },
          ].filter((s) => s.bytes > 0);
          return (
            <li key={b.key}>
              <div className="mb-1 flex justify-between gap-2 text-sm">
                <span>{BUCKET_LABELS[b.key] ?? b.key}</span>
                <span className="shrink-0 tabular-nums">{fmtSize(b.showBytes + b.movieBytes)}</span>
              </div>
              <div className="flex h-4 gap-[2px]">
                {segments.map((s, i) => (
                  <div
                    key={s.name}
                    title={`${s.name} : ${fmtSize(s.bytes)} (${s.count})`}
                    className={`min-w-[2px] hover:brightness-125 ${i === segments.length - 1 ? "rounded-r-[4px]" : ""}`}
                    style={{ width: `${(s.bytes / max) * 100}%`, background: s.color }}
                  />
                ))}
              </div>
              {segments.length > 0 && <p className="mt-1 text-xs text-ink-2">{segments.map((s) => `${s.name} ${fmtSize(s.bytes)}`).join(" · ")}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-2.5 w-2.5 rounded-sm" style={{ background: color }} /> {label}
    </span>
  );
}

function TopChart({ title, kind, rows, color }: { title: string; kind: "show" | "movie"; rows: Item[]; color: string }) {
  const max = Math.max(1, ...rows.map((r) => r.bytes));
  return (
    <div className="card min-w-0 p-4">
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        <Link to={`/library?kind=${kind}&sort=size`} className="shrink-0 text-xs text-accent hover:underline">Tout voir</Link>
      </div>
      {rows.length === 0 && <p className="text-sm text-ink-2">Pas de données</p>}
      <ul className="space-y-2">
        {rows.map((r) => {
          const name = r.year ? `${r.title} (${r.year})` : r.title;
          return (
            <li key={r.id} title={`${name} : ${fmtSize(r.bytes)}`} className="hover:brightness-125">
              <div className="mb-1 flex justify-between gap-2 text-sm">
                <span className="truncate">{name}</span>
                <span className="shrink-0 tabular-nums">{fmtSize(r.bytes)}</span>
              </div>
              <div className="h-2">
                <div className="h-full min-w-[2px] rounded-r-[4px]" style={{ width: `${(r.bytes / max) * 100}%`, background: color }} />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
