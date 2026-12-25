import { Link } from "react-router-dom";
import { Pause, Play, RefreshCw, MonitorPlay, Trash2, Clock, Users, HardDrive, Unlink, FileX } from "lucide-react";
import { api, type FilesServer } from "../api";
import { useApi } from "../hooks";
import { Badge, Empty, PageHeader, Poster, ServerBadge, useToast } from "../components/ui";
import { fmtDateTime, fmtDuration, fmtHours, fmtSize } from "../format";

export default function Dashboard() {
  const { data: sessions } = useApi<any[]>("/sessions", 10_000);
  const { data: stats } = useApi<any>("/stats?days=30", 60_000);
  const { data: job, reload: reloadJob } = useApi<any>("/jobs/status", 5_000);
  const { data: servers } = useApi<any[]>("/servers");
  const { data: files } = useApi<FilesServer[]>("/files", 60_000);
  const flagged = files?.reduce((n, s) => n + s.missing + s.partial + s.empty, 0) ?? 0;
  const toast = useToast();

  const sync = async () => {
    await api("/jobs/sync", { method: "POST" });
    toast("info", "Synchronisation lancée");
    void reloadJob();
  };

  const lib = stats?.library;
  return (
    <div>
      <PageHeader
        title="Activité"
        subtitle={job?.lastReport ? `Dernière synchronisation : ${fmtDateTime(job.lastReport.finishedAt)}` : "Aucune synchronisation pour l'instant"}
        actions={
          <button className="btn-ghost" onClick={sync} disabled={job?.running}>
            <RefreshCw size={16} className={job?.running ? "animate-spin" : ""} />
            {job?.running ? "Synchronisation…" : "Synchroniser"}
          </button>
        }
      />

      {servers && servers.length === 0 && (
        <div className="card mb-5 border-accent/40 bg-accent/10 p-4 text-sm">
          Aucun serveur configuré. <Link to="/settings" className="font-medium text-accent underline">Ajoutez Plex ou Jellyfin dans les réglages</Link> pour commencer.
        </div>
      )}

      {stats?.presence?.comparable && stats.presence.onlyPlex + stats.presence.onlyJellyfin > 0 && (
        <div className="card mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 border-warn/50 p-4 text-sm">
          <Unlink size={18} className="shrink-0 text-yellow-300" />
          <span className="font-medium">Médias présents sur un seul serveur :</span>
          {stats.presence.onlyPlex > 0 && (
            <Link to="/library?filter=only_plex" className="text-accent underline">
              {stats.presence.onlyPlex} uniquement sur Plex
            </Link>
          )}
          {stats.presence.onlyJellyfin > 0 && (
            <Link to="/library?filter=only_jellyfin" className="text-accent underline">
              {stats.presence.onlyJellyfin} uniquement sur Jellyfin
            </Link>
          )}
        </div>
      )}

      {flagged > 0 && (
        <div className="card mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 border-bad/50 p-4 text-sm">
          <FileX size={18} className="shrink-0 text-red-300" />
          <span className="font-medium">Fichiers disparus de Jellyfin :</span>
          <Link to="/library?filter=files" className="text-accent underline">
            {flagged} fiche(s) à vérifier
          </Link>
        </div>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile icon={<MonitorPlay size={18} />} label="Lectures (30 j)" value={stats?.totals.plays ?? "—"} />
        <Tile icon={<Clock size={18} />} label="Temps de visionnage (30 j)" value={stats ? fmtHours(stats.totals.watchedMs) : "—"} />
        <Tile icon={<Trash2 size={18} />} label="Propositions en attente" value={lib?.pending ?? "—"} to="/cleanup" highlight={!!lib?.pending} />
        <Tile icon={<HardDrive size={18} />} label="Espace libéré" value={lib ? fmtSize(lib.freedBytes) : "—"} />
      </div>

      <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold">
        En cours de lecture {sessions && sessions.length > 0 && <Badge tone="accent">{sessions.length}</Badge>}
      </h2>
      {sessions && sessions.length === 0 && <Empty icon={<Users size={28} />} title="Personne ne regarde en ce moment" />}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {sessions?.map((s) => (
          <SessionCard key={s.id} s={s} />
        ))}
      </div>

      {job?.lastReport?.servers?.length > 0 && (
        <div className="card mt-6 p-4 text-sm">
          <p className="mb-2 font-medium">Dernière synchronisation</p>
          <ul className="space-y-1">
            {job.lastReport.servers.map((s: any) => (
              <li key={s.id}>
                <span className="font-medium">{s.name}</span>
                <span className="text-ink-2"> · {s.items} film(s) et série(s) · {s.plays ?? 0} nouvelle(s) lecture(s) importée(s)</span>
                {s.error && <p className="text-red-300">Bibliothèques : {s.error}</p>}
                {s.filesError && <p className="text-red-300">Vérification des fichiers : {s.filesError}</p>}
                {s.historyError && <p className="text-red-300">Historique : {s.historyError}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Tile({ icon, label, value, to, highlight }: { icon: React.ReactNode; label: string; value: React.ReactNode; to?: string; highlight?: boolean }) {
  const body = (
    <div className={`card h-full p-4 ${highlight ? "border-warn/50" : ""} ${to ? "transition hover:border-accent" : ""}`}>
      <div className="flex items-center gap-2 text-xs text-ink-2">
        {icon} {label}
      </div>
      <div className="mt-2 text-2xl font-semibold tabular-nums">{value}</div>
    </div>
  );
  return to ? <Link to={to}>{body}</Link> : body;
}

function SessionCard({ s }: { s: any }) {
  const progress = s.durationMs && s.positionMs != null ? Math.min(100, (s.positionMs / s.durationMs) * 100) : 0;
  const title = s.mediaType === "episode" ? s.grandparentTitle : s.title;
  const sub = s.mediaType === "episode" ? `S${String(s.season ?? 0).padStart(2, "0")}E${String(s.episode ?? 0).padStart(2, "0")} · ${s.title}` : s.year;
  return (
    <div className="card flex gap-3 overflow-hidden p-3">
      <Poster serverId={s.serverId} thumb={s.thumb} kind={s.mediaType} className="w-20 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-start justify-between gap-2">
          <p className="truncate font-medium" title={title}>{title}</p>
          <ServerBadge type={s.serverType} name={s.serverName} />
        </div>
        <p className="truncate text-sm text-ink-2">{sub}</p>
        <p className="mt-1 truncate text-sm">
          <span className="font-medium">{s.userName}</span> <span className="text-ink-2">· {s.player ?? s.product}</span>
        </p>
        <div className="mt-1 flex flex-wrap gap-1">
          <Badge tone={s.playMethod === "transcode" ? "warn" : "good"}>{s.playMethod ?? "?"}</Badge>
          {s.platform && <Badge>{s.platform}</Badge>}
        </div>
        <div className="mt-auto pt-2">
          <div className="h-1.5 overflow-hidden rounded-full bg-panel-2">
            <div className="h-full rounded-full bg-accent" style={{ width: `${progress}%` }} />
          </div>
          <div className="mt-1 flex items-center justify-between text-xs text-ink-2">
            <span className="flex items-center gap-1">
              {s.state === "paused" ? <Pause size={12} /> : <Play size={12} />} {s.state === "paused" ? "En pause" : "Lecture"}
            </span>
            <span className="tabular-nums">
              {fmtDuration(s.positionMs)} / {fmtDuration(s.durationMs)}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
