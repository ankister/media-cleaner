import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, Copy, Download, FolderInput, FolderOpen, FolderPlus, HardDrive, Pencil, Plug, RefreshCw, Scissors, Trash2, Upload, X } from "lucide-react";
import { api } from "../api";
import { fmtSize } from "../format";
import { useApi } from "../hooks";
import { Empty, ErrorBox, Modal, PageHeader, Spinner, useToast } from "../components/ui";
import { FilePane, join, usePane, type Pane, type Taken } from "../components/FilePane";
import { ConnectionsModal, type Connection } from "../components/WebdavConnections";

interface Job {
  id: number;
  kind: "move" | "copy" | "delete";
  state: "queued" | "running" | "done" | "cancelled";
  total: number;
  done: number;
  current: string | null;
  bytes: number | null;
  errors: string[];
  destination: string | null;
}
const VERB = { move: "Déplacement", copy: "Copie", delete: "Suppression" };
const DONE = { move: "déplacé(s)", copy: "copié(s)", delete: "supprimé(s)" };
const isActive = (j: Job) => j.state === "queued" || j.state === "running";
const NO_CONNECTIONS: Connection[] = [];

export default function Files() {
  const { data, error, reload } = useApi<Connection[]>("/webdav");
  const [configuring, setConfiguring] = useState(false);
  return (
    <div>
      <PageHeader title="Fichiers" subtitle="Deux fenêtres pour ranger vos fichiers par WebDAV." actions={data && data.length > 0 && <button className="btn-ghost" onClick={() => setConfiguring(true)}><Plug size={16} /> Connexions</button>} />
      {error && <ErrorBox message={error} />}
      {!data && !error && <Spinner />}
      {data?.length === 0 && (
        <Empty icon={<HardDrive size={28} />} title="Aucune connexion WebDAV">
          <p className="mb-4">Indiquez l'adresse, l'identifiant et le mot de passe de votre serveur WebDAV pour parcourir ses dossiers.</p>
          <button className="btn-primary" onClick={() => setConfiguring(true)}><Plug size={16} /> Configurer la connexion</button>
        </Empty>
      )}
      {!!data?.length && <Explorer connections={data} />}
      {configuring && <ConnectionsModal connections={data ?? NO_CONNECTIONS} onClose={() => setConfiguring(false)} onChanged={() => void reload()} />}
    </div>
  );
}

function Explorer({ connections }: { connections: Connection[] }) {
  const left = usePane("left", connections);
  const right = usePane("right", connections);
  const [side, setSide] = useState<"left" | "right">("left");
  const [from, to] = side === "left" ? [left, right] : [right, left];
  const [cut, setCut] = useState<Taken | null>(null);
  const [dragged, setDragged] = useState<Taken | null>(null);
  const [naming, setNaming] = useState<{ pane: Pane; rename: string | null } | null>(null);
  const [deleting, setDeleting] = useState<Taken | null>(null);
  const toast = useToast();

  const reloadBoth = useRef(() => {});
  reloadBoth.current = () => {
    void left.reload();
    void right.reload();
  };
  const { jobs, start, dismiss, cancel } = useJobs(useCallback(() => reloadBoth.current(), []));
  const upload = useUpload(useCallback(() => reloadBoth.current(), []));
  const fileInput = useRef<HTMLInputElement>(null);

  const selection: Taken = { conn: from.conn, paths: [...from.selected].map((n) => join(from.path, n)) };
  const none = !selection.paths.length;
  const samePlace = from.conn === to.conn && from.path === to.path;
  const onlyFiles = !none && !!from.entries?.every((e) => !from.selected.has(e.name) || !e.dir);

  const run = async (kind: Job["kind"], items: Taken, target?: { conn: number; dir: string }) => {
    try {
      await start({ kind, source: items.conn, paths: items.paths, target: target?.conn, dir: target?.dir });
      from.setSelected(new Set());
      return true;
    } catch (e) {
      toast("bad", (e as Error).message);
      return false;
    }
  };

  const download = async () => {
    for (const path of selection.paths) {
      const a = document.createElement("a");
      a.href = `/api/webdav/${selection.conn}/file?path=${encodeURIComponent(path)}`;
      a.download = "";
      a.click();
      await new Promise((r) => setTimeout(r, 400)); // browsers drop downloads started all at once
    }
  };

  // The windows are side by side on a computer, one above the other on a phone.
  const arrow = (
    <>
      <span className="hidden text-accent lg:inline">{side === "left" ? <ArrowRight size={14} /> : <ArrowLeft size={14} />}</span>
      <span className="text-accent lg:hidden">{side === "left" ? <ArrowDown size={14} /> : <ArrowUp size={14} />}</span>
    </>
  );
  const tool = (icon: ReactNode, label: ReactNode, onClick: () => void, disabled = false, className = "") => (
    <button className={`btn shrink-0 border border-line px-2.5 py-1.5 text-xs hover:bg-panel-2 disabled:opacity-35 ${className}`} onClick={onClick} disabled={disabled}>
      {icon}
      {label}
    </button>
  );

  return (
    <>
      <JobList jobs={jobs} onDismiss={dismiss} onCancel={cancel} />
      {upload.state && (
        <div className="card mb-3 flex items-center gap-3 p-3 text-sm">
          <Spinner />
          <span className="min-w-0 flex-1 truncate">Envoi de {upload.state.name} ({upload.state.index}/{upload.state.total})</span>
          <span className="text-ink-2">{upload.state.percent} %</span>
          <button className="btn-ghost text-xs" onClick={upload.cancel}>Annuler</button>
        </div>
      )}
      <div className="card overflow-clip">
        <div className="sticky top-14 z-20 flex items-center gap-1.5 overflow-x-auto border-b border-line bg-panel p-3 lg:static lg:flex-wrap" role="toolbar" aria-label="Actions sur les fichiers">
          <FolderOpen size={18} className="mr-1 shrink-0 text-accent" />
          {tool(<FolderPlus size={14} />, "Dossier", () => setNaming({ pane: from, rename: null }))}
          {tool(<Upload size={14} />, "Envoyer", () => fileInput.current?.click(), !!upload.state)}
          <span className="mx-1 hidden h-5 border-l border-line sm:block" />
          {tool(<Copy size={14} />, <>Copier {arrow}</>, () => run("copy", selection, { conn: to.conn, dir: to.path }), none || samePlace)}
          {tool(<FolderInput size={14} />, <>Déplacer {arrow}</>, () => run("move", selection, { conn: to.conn, dir: to.path }), none || samePlace)}
          {tool(<Scissors size={14} />, "Couper", () => { setCut(selection); from.setSelected(new Set()); }, none)}
          {tool(<ClipboardPaste size={14} />, cut ? `Coller (${cut.paths.length})` : "Coller", async () => { if (cut && (await run("move", cut, { conn: from.conn, dir: from.path }))) setCut(null); }, !cut)}
          {tool(<Pencil size={14} />, "Renommer", () => setNaming({ pane: from, rename: [...from.selected][0] }), from.selected.size !== 1)}
          {tool(<Download size={14} />, "Télécharger", download, !onlyFiles)}
          {tool(<Trash2 size={14} />, "Supprimer", () => setDeleting(selection), none, "text-red-300")}
          <button className="btn shrink-0 border border-line px-2.5 py-1.5 hover:bg-panel-2" onClick={() => reloadBoth.current()} aria-label="Actualiser"><RefreshCw size={14} /></button>
        </div>
        <div className="divide-y divide-line lg:grid lg:h-[calc(100vh-17rem)] lg:min-h-96 lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          {(["left", "right"] as const).map((s) => {
            const pane = s === "left" ? left : right;
            return (
              <FilePane
                key={s}
                pane={pane}
                label={s === "left" ? "Première fenêtre" : "Deuxième fenêtre"}
                connections={connections}
                active={side === s}
                onActivate={() => setSide(s)}
                cut={cut}
                dragged={dragged}
                onDrag={setDragged}
                onDrop={(dir) => { if (dragged) void run("move", dragged, { conn: pane.conn, dir }); setDragged(null); }}
              />
            );
          })}
        </div>
      </div>
      <p className="mt-3 text-xs text-ink-2">
        Les boutons agissent sur la fenêtre soulignée en bleu. Vous pouvez aussi glisser des fichiers d'une fenêtre à l'autre pour les déplacer. Un fichier existant n'est jamais remplacé.
      </p>

      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ""; if (files.length) void upload.start(from.conn, from.path, files); }} />
      {naming && <NameModal pane={naming.pane} rename={naming.rename} onClose={() => setNaming(null)} onDone={() => { setNaming(null); reloadBoth.current(); }} />}
      <Modal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Supprimer ${deleting?.paths.length} élément(s) ?`}
        footer={
          <>
            <button className="btn-ghost" onClick={() => setDeleting(null)}>Annuler</button>
            <button className="btn-danger" onClick={() => { void run("delete", deleting!); setDeleting(null); }}><Trash2 size={16} /> Supprimer définitivement</button>
          </>
        }
      >
        <ul className="mb-3 max-h-60 space-y-1 overflow-auto">
          {deleting?.paths.map((p) => <li key={p} className="break-all">{p}</li>)}
        </ul>
        <p className="text-ink-2">Les dossiers sont supprimés avec tout leur contenu. Cette action est irréversible.</p>
      </Modal>
    </>
  );
}

function NameModal({ pane, rename, onClose, onDone }: { pane: Pane; rename: string | null; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(rename ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await api(`/webdav/${pane.conn}/${rename ? "rename" : "mkdir"}`, { body: { path: rename ? join(pane.path, rename) : pane.path, name } });
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={rename ? "Renommer" : "Nouveau dossier"}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>Annuler</button>
          <button className="btn-primary" disabled={busy || !name.trim() || name === rename} onClick={submit}>{rename ? "Renommer" : "Créer"}</button>
        </>
      }
    >
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!busy && name.trim() && name !== rename) void submit(); }}>
        <div>
          <label className="label" htmlFor="file-name">Nom</label>
          <input id="file-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        {error && <ErrorBox message={error} />}
      </form>
    </Modal>
  );
}

function JobList({ jobs, onDismiss, onCancel }: { jobs: Job[]; onDismiss: (id: number) => void; onCancel: (id: number) => void }) {
  return jobs.map((j) => (
    <div key={j.id} className="card mb-3 p-3 text-sm">
      <div className="flex items-center gap-3">
        {isActive(j) && <Spinner />}
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {VERB[j.kind]}{j.destination ? ` vers ${j.destination}` : ""} · {j.done}/{j.total}
            {j.state === "queued" && " · en attente"}
            {j.state === "cancelled" && " · annulé"}
            {j.bytes ? ` · ${fmtSize(j.bytes)}` : ""}
          </p>
          {j.current && <p className="truncate text-xs text-ink-2">{j.current}</p>}
        </div>
        {isActive(j) ? (
          <button className="btn-ghost text-xs" onClick={() => onCancel(j.id)}>Annuler</button>
        ) : (
          <button className="text-ink-2 hover:text-ink" onClick={() => onDismiss(j.id)} aria-label="Fermer"><X size={16} /></button>
        )}
      </div>
      {j.errors.length > 0 && (
        <ul className="mt-2 max-h-40 space-y-1 overflow-auto text-xs text-red-300">
          {j.errors.map((e, i) => <li key={i} className="break-words">{e}</li>)}
        </ul>
      )}
    </div>
  ));
}

/** Follows the operations run by the server. Those already in progress when the page opens are shown too. */
function useJobs(onFinished: () => void) {
  const [jobs, setJobs] = useState<Job[]>([]);
  // Operations seen in progress: the older ones have nothing to announce.
  const followed = useRef(new Set<number>());
  const dismissed = useRef(new Set<number>());
  const toast = useToast();

  const refresh = useCallback(async () => {
    const all = await api<Job[]>("/webdav/jobs").catch(() => null);
    if (!all) return;
    let finished = false;
    for (const j of all) {
      if (isActive(j)) followed.current.add(j.id);
      else if (followed.current.delete(j.id)) {
        finished = true;
        const count = j.done - j.errors.length;
        if (count) toast("good", `${count} élément(s) ${DONE[j.kind]}`);
        if (j.errors.length) toast("bad", `${j.errors.length} élément(s) en erreur`);
        else if (j.state === "done") dismissed.current.add(j.id);
      }
    }
    setJobs(all.filter((j) => !dismissed.current.has(j.id) && (isActive(j) || j.errors.length > 0 || j.state === "cancelled")));
    if (finished) onFinished();
  }, [onFinished, toast]);

  const active = jobs.some(isActive);
  useEffect(() => {
    void refresh();
    if (!active) return;
    const t = setInterval(() => void refresh(), 1000);
    return () => clearInterval(t);
  }, [active, refresh]);

  const start = async (body: unknown) => {
    const job = await api<Job>("/webdav/jobs", { body });
    followed.current.add(job.id);
    await refresh();
  };
  const cancel = async (id: number) => {
    await api(`/webdav/jobs/${id}/cancel`, { method: "POST" }).catch(() => {});
    void refresh();
  };
  const dismiss = (id: number) => {
    dismissed.current.add(id);
    void api(`/webdav/jobs/${id}`, { method: "DELETE" }).catch(() => {});
    setJobs((l) => l.filter((j) => j.id !== id));
  };
  return { jobs, start, cancel, dismiss };
}

function useUpload(onFinished: () => void) {
  const [state, setState] = useState<{ name: string; index: number; total: number; percent: number } | null>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const cancelled = useRef(false);
  const toast = useToast();

  useEffect(() => {
    if (!state) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [!state]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = (conn: number, path: string, file: File, onProgress: (percent: number) => void) =>
    new Promise<void>((resolve, reject) => {
      const x = new XMLHttpRequest();
      xhr.current = x;
      x.open("PUT", `/api/webdav/${conn}/file?path=${encodeURIComponent(path)}`);
      x.setRequestHeader("Content-Type", "application/octet-stream");
      x.upload.onprogress = (e) => onProgress(e.total ? Math.floor((e.loaded / e.total) * 100) : 0);
      x.onload = () => {
        if (x.status < 300) return resolve();
        let message = `Erreur ${x.status}`;
        try {
          message = JSON.parse(x.responseText).error ?? message;
        } catch { /* not JSON */ }
        reject(new Error(message));
      };
      x.onerror = () => reject(new Error("Envoi interrompu"));
      x.onabort = () => reject(new Error("Envoi annulé"));
      x.send(file);
    });

  const start = async (conn: number, dir: string, files: File[]) => {
    cancelled.current = false;
    let sent = 0;
    for (const [i, f] of files.entries()) {
      if (cancelled.current) break;
      const show = (percent: number) => setState({ name: f.name, index: i + 1, total: files.length, percent });
      show(0);
      try {
        await send(conn, join(dir, f.name), f, show);
        sent++;
      } catch (e) {
        toast("bad", `${f.name} : ${(e as Error).message}`);
      }
    }
    setState(null);
    if (sent) toast("good", `${sent} fichier(s) envoyé(s)`);
    onFinished();
  };
  const cancel = () => {
    cancelled.current = true;
    xhr.current?.abort();
  };
  return { state, start, cancel };
}
