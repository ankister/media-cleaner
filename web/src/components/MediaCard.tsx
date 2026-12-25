import type { ReactNode } from "react";
import { Eye, EyeOff, ShieldOff, Tv, Film, Unlink, FileX, FileQuestion } from "lucide-react";
import type { Media, MediaFiles } from "../api";
import { fmtDate, fmtDays, fmtSize, relative } from "../format";
import { Badge, Poster, ServerBadge, posterOf } from "./ui";

function FilesBadge({ files }: { files: MediaFiles }) {
  if (files.state === "missing") return <Badge tone="bad"><FileX size={12} /> Fichiers introuvables</Badge>;
  if (files.state === "partial") return <Badge tone="bad"><FileX size={12} /> {files.missing} fichier(s) introuvable(s) sur {files.total}</Badge>;
  if (files.state === "empty") return <Badge tone="warn"><FileQuestion size={12} /> Aucun épisode</Badge>;
  return <Badge><FileQuestion size={12} /> Fichiers non vérifiables</Badge>;
}

export function MediaCard({ m, actions, selectable, selected, onSelect }: { m: Media; actions?: ReactNode; selectable?: boolean; selected?: boolean; onSelect?: (v: boolean) => void }) {
  const p = posterOf(m.refs);
  const servers = [...new Map(m.refs.map((r) => [r.type, r])).values()];
  return (
    <div className={`card flex min-w-0 gap-3 p-3 transition ${selected ? "border-accent ring-1 ring-accent" : ""}`}>
      <div className="relative w-20 shrink-0 sm:w-24">
        <Poster serverId={p.serverId} thumb={p.thumb} kind={m.kind} />
        {selectable && (
          <label className="absolute left-1 top-1 flex h-7 w-7 cursor-pointer items-center justify-center rounded-md bg-black/70">
            <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={!!selected} onChange={(e) => onSelect?.(e.target.checked)} aria-label={`Sélectionner ${m.title}`} />
          </label>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 truncate font-medium" title={m.title}>
            {m.title} {m.year && <span className="font-normal text-ink-2">({m.year})</span>}
          </p>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <Badge>{m.kind === "show" ? <><Tv size={12} /> Série</> : <><Film size={12} /> Film</>}</Badge>
          {servers.map((r) => <ServerBadge key={r.type} type={r.type} name={r.server} />)}
          {m.only_on && (
            <Badge tone="warn">
              <Unlink size={12} /> Absent de {m.only_on === "plex" ? "Jellyfin" : "Plex"}
            </Badge>
          )}
          {m.files && <FilesBadge files={m.files} />}
          {m.excluded && <Badge tone="accent"><ShieldOff size={12} /> Exclu</Badge>}
          {m.candidate_status === "pending" && <Badge tone="warn">À valider</Badge>}
          {m.candidate_status === "failed" && <Badge tone="bad">Échec</Badge>}
          {m.candidate_status === "kept" && m.keep_until && m.keep_until > Date.now() && <Badge tone="good">Gardé jusqu'au {fmtDate(m.keep_until)}</Badge>}
        </div>
        <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          <dt className="text-ink-2">Ajouté</dt>
          <dd className="truncate">{fmtDate(m.added_at)}</dd>
          <dt className="text-ink-2">Dernière lecture</dt>
          <dd className="truncate" title={m.last_watched_by ?? undefined}>
            {m.last_watched_at ? `${relative(m.last_watched_at)}${m.last_watched_by ? ` · ${m.last_watched_by}` : ""}` : "jamais"}
          </dd>
          <dt className="text-ink-2">Inactif depuis</dt>
          <dd className="flex items-center gap-1">
            {m.referenceType === "watched" ? <Eye size={12} className="text-ink-2" /> : <EyeOff size={12} className="text-ink-2" />}
            {fmtDays(m.daysInactive)}
          </dd>
          <dt className="text-ink-2">Taille</dt>
          <dd className="truncate font-medium">{m.size_bytes ? fmtSize(m.size_bytes) : "inconnue"}</dd>
        </dl>
        {!m.excluded && m.daysLeft !== null && m.candidate_status !== "pending" && !(m.candidate_status === "kept" && (m.keep_until ?? 0) > Date.now()) && (
          <p className={`mt-1 text-xs ${m.daysLeft === 0 ? "text-yellow-300" : "text-ink-2"}`}>
            {m.daysLeft === 0 ? "Seuil atteint" : `Proposé dans ${fmtDays(m.daysLeft)} sans lecture`}
          </p>
        )}
        {m.error && <p className="mt-1 text-xs text-red-300">{m.error}</p>}
        {actions && <div className="mt-auto flex flex-wrap gap-2 pt-2">{actions}</div>}
      </div>
    </div>
  );
}
