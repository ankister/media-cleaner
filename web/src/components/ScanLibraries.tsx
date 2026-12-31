import { useEffect, useRef, useState } from "react";
import { ScanLine } from "lucide-react";
import { api, type ScanServer } from "../api";
import { useApi } from "../hooks";
import { Modal, Toggle, useToast } from "./ui";

const active = (s: ScanServer) => s.scan?.state === "scanning" || s.scan?.state === "syncing";

/** What the server is doing, or null when no scan is in progress. */
export function scanLabel(scan: ScanServer["scan"] | undefined) {
  if (scan?.state === "scanning") return `Analyse en cours…${scan.progress ? ` ${Math.round(scan.progress)} %` : ""}`;
  if (scan?.state === "syncing") return "Mise à jour…";
  return null;
}

export type Scans = ReturnType<typeof useScans>;

/** Follows the library scans of every enabled server. `finished` counts the scans ended while the page is open. */
export function useScans(onFinished: () => void) {
  const [fast, setFast] = useState(false);
  const { data, reload } = useApi<ScanServer[]>("/scans", fast ? 3_000 : 60_000);
  const [asked, ask] = useState<ScanServer[] | null>(null);
  const [finished, setFinished] = useState(0);
  const wasActive = useRef(new Set<number>());
  const toast = useToast();

  useEffect(() => {
    if (!data) return;
    setFast(data.some(active));
    for (const s of data) {
      if (active(s)) wasActive.current.add(s.id);
      else if (wasActive.current.delete(s.id)) {
        if (s.scan?.state === "error") toast("bad", `${s.name} : ${s.scan.error}`);
        else toast("good", `Analyse de ${s.name} terminée`);
        setFinished((n) => n + 1);
        onFinished();
      }
    }
  }, [data]);

  const servers = data ?? [];
  return { servers, finished, asked, ask, reload, isActive: (id: number) => servers.some((s) => s.id === id && active(s)) };
}

/** Header button: scans Plex and Jellyfin in one go. */
export function ScanButton({ scans }: { scans: Scans }) {
  const idle = scans.servers.filter((s) => !active(s));
  if (!scans.servers.length) return null;
  return (
    <button className="btn-primary" disabled={!idle.length} onClick={() => scans.ask(idle)}>
      <ScanLine size={16} className={idle.length ? "" : "animate-pulse"} />
      {idle.length ? "Analyser les bibliothèques" : "Analyse en cours…"}
    </button>
  );
}

export function ScanProgress({ scans }: { scans: Scans }) {
  const running = scans.servers.filter(active);
  if (!running.length) return null;
  return (
    <div className="card mb-4 flex flex-col gap-1 p-4 text-sm" role="status">
      {running.map((s) => (
        <p key={s.id} className="flex items-center gap-2">
          <ScanLine size={16} className="shrink-0 animate-pulse text-accent" />
          <span className="font-medium">{s.name}</span>
          <span className="text-ink-2">{scanLabel(s.scan)}</span>
        </p>
      ))}
    </div>
  );
}

export function ScanModal({ scans }: { scans: Scans }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const { asked, ask } = scans;
  const [skipped, setSkipped] = useState<number[]>([]);
  useEffect(() => setSkipped([]), [asked]);
  const chosen = asked?.filter((s) => !skipped.includes(s.id)) ?? [];
  const choice = (asked?.length ?? 0) > 1;

  const start = async () => {
    if (!chosen.length) return;
    setBusy(true);
    // One server being unreachable must not prevent the scan of the other.
    const results = await Promise.allSettled(chosen.map((s) => api(`/servers/${s.id}/scan`, { method: "POST" })));
    results.forEach((r, i) => r.status === "rejected" && toast("bad", `${chosen[i].name} : ${(r.reason as Error).message}`));
    if (results.some((r) => r.status === "fulfilled")) ask(null);
    await scans.reload();
    setBusy(false);
  };

  return (
    <Modal
      open={!!asked}
      onClose={() => ask(null)}
      title={choice || !asked ? "Analyser les bibliothèques" : `Analyser les bibliothèques de ${asked[0].name}`}
      footer={
        <>
          <button className="btn-ghost" onClick={() => ask(null)}>Annuler</button>
          <button className="btn-primary" onClick={start} disabled={busy || !chosen.length}>Lancer l'analyse</button>
        </>
      }
    >
      {choice && (
        <div className="mb-3 space-y-1">
          {asked!.map((s) => (
            <Toggle key={s.id} label={s.name} checked={!skipped.includes(s.id)} onChange={(on) => setSkipped((l) => (on ? l.filter((id) => id !== s.id) : [...l, s.id]))} />
          ))}
        </div>
      )}
      <p className="mb-3">
        L'analyse repère les fichiers ajoutés, et ceux supprimés à la main sur le disque. Media Cleaner se met ensuite à jour. Aucun fichier n'est supprimé par l'analyse.
      </p>
      <p className="text-ink-2">Vérifiez d'abord que tous vos disques sont montés : un média sur un disque débranché pourrait être retiré aussi. L'analyse peut durer longtemps sur une grande médiathèque.</p>
    </Modal>
  );
}
