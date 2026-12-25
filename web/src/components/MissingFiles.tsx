import { useEffect, useRef, useState } from "react";
import { FileX, HardDrive, ScanLine } from "lucide-react";
import { api, type FilesServer } from "../api";
import { useApi } from "../hooks";
import { Modal, useToast } from "./ui";

/** Jellyfin entries whose files are gone, with a button to start Jellyfin's own scan. */
export function MissingFiles({ filtered, onShow, onChanged }: { filtered: boolean; onShow: () => void; onChanged: () => void }) {
  const [fast, setFast] = useState(false);
  const { data, reload } = useApi<FilesServer[]>("/files", fast ? 3_000 : 60_000);
  const [confirming, setConfirming] = useState<FilesServer | null>(null);
  const [busy, setBusy] = useState(false);
  const wasActive = useRef(new Set<number>());
  const toast = useToast();

  const active = (s: FilesServer) => s.scan?.state === "scanning" || s.scan?.state === "syncing";
  useEffect(() => {
    if (!data) return;
    setFast(data.some(active));
    for (const s of data) {
      if (active(s)) wasActive.current.add(s.id);
      else if (wasActive.current.delete(s.id)) {
        if (s.scan?.state === "error") toast("bad", `${s.name} : ${s.scan.error}`);
        else toast("good", `Analyse de ${s.name} terminée`);
        onChanged();
      }
    }
  }, [data]);

  const start = async () => {
    if (!confirming) return;
    setBusy(true);
    try {
      await api(`/servers/${confirming.id}/scan`, { method: "POST" });
      setConfirming(null);
      await reload();
    } catch (e) {
      toast("bad", (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const shown = data?.filter((s) => filtered || active(s) || s.missing + s.partial + s.empty > 0) ?? [];
  return (
    <>
      {shown.map((s) => {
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
              {s.scan?.state === "error" && <p className="text-red-300">{s.scan.error}</p>}
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {!filtered && count > 0 && <button className="btn-ghost" onClick={onShow}>Voir les fiches</button>}
              <button className="btn-primary" disabled={active(s)} onClick={() => setConfirming(s)}>
                <ScanLine size={16} className={active(s) ? "animate-pulse" : ""} />
                {s.scan?.state === "scanning" ? `Analyse en cours…${s.scan.progress ? ` ${Math.round(s.scan.progress)} %` : ""}` : s.scan?.state === "syncing" ? "Mise à jour…" : "Relancer l'analyse"}
              </button>
            </div>
          </div>
        );
      })}
      <Modal
        open={!!confirming}
        onClose={() => setConfirming(null)}
        title={`Relancer l'analyse de ${confirming?.name ?? "Jellyfin"}`}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setConfirming(null)}>Annuler</button>
            <button className="btn-primary" onClick={start} disabled={busy}>Lancer l'analyse</button>
          </>
        }
      >
        <p className="mb-3">{confirming?.name} va analyser toutes ses médiathèques et retirer les fiches dont les fichiers n'existent plus. Aucun fichier n'est supprimé du disque.</p>
        <p className="text-ink-2">Vérifiez d'abord que tous vos disques sont montés : un média sur un disque débranché serait retiré aussi. L'analyse peut durer longtemps sur une grande médiathèque.</p>
      </Modal>
    </>
  );
}
