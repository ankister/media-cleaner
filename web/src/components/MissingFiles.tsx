import { useEffect } from "react";
import { FileX, HardDrive, ScanLine } from "lucide-react";
import type { FilesServer } from "../api";
import { useApi } from "../hooks";
import { scanLabel, type Scans } from "./ScanLibraries";

/** Jellyfin entries whose files are gone, with a button to start Jellyfin's own scan. */
export function MissingFiles({ filtered, onShow, scans }: { filtered: boolean; onShow: () => void; scans: Scans }) {
  const { data, reload } = useApi<FilesServer[]>("/files", 60_000);
  useEffect(() => {
    if (scans.finished) void reload();
  }, [scans.finished, reload]);

  const shown = data?.filter((s) => filtered || scans.isActive(s.id) || s.missing + s.partial + s.empty > 0) ?? [];
  return (
    <>
      {shown.map((s) => {
        const server = scans.servers.find((x) => x.id === s.id);
        const scan = server?.scan;
        const count = s.missing + s.partial + s.empty;
        return (
          <div key={s.id} className={`card mb-4 flex flex-col gap-3 p-4 text-sm sm:flex-row sm:items-center ${count ? "border-bad/50" : ""}`}>
            <FileX size={18} className={`hidden shrink-0 sm:block ${count ? "text-red-300" : "text-ink-2"}`} />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-medium">
                {count ? `${count} fiche(s) de ${s.name} sans fichiers ou incomplètes` : `Aucun fichier disparu trouvé sur ${s.name}`}
              </p>
              {filtered && s.missing + s.partial > 0 && <p className="text-ink-2">{s.name} ne trouve plus ces fichiers sur son disque. Une analyse retire normalement ces fiches.</p>}
              {filtered && s.empty > 0 && <p className="text-ink-2">« Aucun épisode » : le dossier de la série existe encore. Tant qu'il est là, l'analyse garde la fiche. S'il ne contient plus de vidéos, supprimez-le du disque.</p>}
              {s.unverifiable > 0 && (
                <p className="flex items-start gap-1.5 text-yellow-300">
                  <HardDrive size={14} className="mt-0.5 shrink-0" />
                  <span>{s.unverifiable} fiche(s) non vérifiables : pour {s.name}, le dossier de la bibliothèque est vide ou inaccessible. Vérifiez que le disque est bien monté.</span>
                </p>
              )}
              {scan?.state === "error" && <p className="text-red-300">{scan.error}</p>}
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {!filtered && count > 0 && <button className="btn-ghost" onClick={onShow}>Voir les fiches</button>}
              <button className="btn-primary" disabled={!server || scans.isActive(s.id)} onClick={() => server && scans.ask([server])}>
                <ScanLine size={16} className={scans.isActive(s.id) ? "animate-pulse" : ""} />
                {scanLabel(scan) ?? "Relancer l'analyse"}
              </button>
            </div>
          </div>
        );
      })}
    </>
  );
}
