import { useMemo, useState } from "react";
import { CheckCircle2, Clock, ShieldOff, Trash2, Undo2 } from "lucide-react";
import { api, type Media } from "../api";
import { useApi } from "../hooks";
import { Empty, ErrorBox, Modal, PageHeader, useToast } from "../components/ui";
import { MediaCard } from "../components/MediaCard";
import { ExcludeModal } from "./Library";
import { fmtDate, fmtDays, fmtSize } from "../format";

const TABS = [
  { key: "open", label: "À valider" },
  { key: "kept", label: "Gardés" },
  { key: "dismissed", label: "Retirés" },
];

export default function Cleanup() {
  const [tab, setTab] = useState("open");
  const { data, error, reload } = useApi<Media[]>(`/candidates?status=${tab}`);
  const { data: settings } = useApi<any>("/settings");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [confirm, setConfirm] = useState<Media[] | null>(null);
  const [keep, setKeep] = useState<Media[] | null>(null);
  const [excluding, setExcluding] = useState<Media | null>(null);
  const toast = useToast();

  const rows = data ?? [];
  const selectedRows = useMemo(() => rows.filter((r) => selected.has(r.candidate_id!)), [rows, selected]);
  const totalSize = rows.reduce((s, r) => s + (r.size_bytes ?? 0), 0);
  const toggle = (id: number, v: boolean) => setSelected((s) => { const n = new Set(s); v ? n.add(id) : n.delete(id); return n; });
  const allSelected = rows.length > 0 && selected.size === rows.length;
  const done = () => { setSelected(new Set()); void reload(); };

  return (
    <div>
      <PageHeader
        title="Nettoyage"
        subtitle={
          settings
            ? <>Films et séries sans lecture depuis <strong className="text-ink">{fmtDays(settings.thresholdDays)}</strong> (ou depuis leur ajout s'ils n'ont jamais été vus). Rien n'est supprimé sans votre validation.</>
            : undefined
        }
      />
      <div className="mb-4 flex gap-1 overflow-x-auto rounded-lg bg-panel-2 p-1">
        {TABS.map((t) => (
          <button key={t.key} onClick={() => { setTab(t.key); setSelected(new Set()); }} className={`flex-1 whitespace-nowrap rounded-md px-3 py-1.5 text-sm ${tab === t.key ? "bg-accent text-white" : "text-ink-2 hover:text-ink"}`}>
            {t.label}
          </button>
        ))}
      </div>

      {error && <ErrorBox message={error} />}

      {tab === "open" && rows.length > 0 && (
        <div className="card sticky top-16 z-20 mb-4 flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={allSelected} onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.candidate_id!)) : new Set())} />
            {selected.size ? `${selected.size} sélectionné(s)` : `${rows.length} proposition(s)${totalSize ? ` · ${fmtSize(totalSize)}` : ""}`}
          </label>
          <div className="flex gap-2">
            <button className="btn-ghost flex-1 sm:flex-none" disabled={!selected.size} onClick={() => setKeep(selectedRows)}>
              <Clock size={16} /> Garder
            </button>
            <button className="btn-danger flex-1 sm:flex-none" disabled={!selected.size} onClick={() => setConfirm(selectedRows)}>
              <Trash2 size={16} /> Supprimer
            </button>
          </div>
        </div>
      )}

      {data && rows.length === 0 && (
        <Empty icon={<CheckCircle2 size={28} />} title={tab === "open" ? "Rien à nettoyer" : "Aucun élément"}>
          {tab === "open" && "Aucun média n'a dépassé le délai sans lecture. Les propositions sont recalculées à chaque synchronisation."}
        </Empty>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {rows.map((m) => (
          <MediaCard
            key={m.candidate_id}
            m={m}
            selectable={tab === "open" && m.candidate_status !== "deleting"}
            selected={selected.has(m.candidate_id!)}
            onSelect={(v) => toggle(m.candidate_id!, v)}
            actions={
              tab === "open" ? (
                m.candidate_status === "deleting" ? (
                  <span className="text-xs text-ink-2">Suppression en cours…</span>
                ) : (
                  <>
                    <button className="btn-danger text-xs" onClick={() => setConfirm([m])}><Trash2 size={14} /> Supprimer</button>
                    <button className="btn-ghost text-xs" onClick={() => setKeep([m])}><Clock size={14} /> Garder</button>
                    <button className="btn-ghost text-xs" onClick={() => setExcluding(m)}><ShieldOff size={14} /> Exclure</button>
                  </>
                )
              ) : tab === "kept" ? (
                <span className="text-xs text-ink-2">Gardé jusqu'au {fmtDate(m.keep_until)}</span>
              ) : (
                <span className="flex items-center gap-1 text-xs text-ink-2"><Undo2 size={12} /> Retiré le {fmtDate(m.decided_at)}</span>
              )
            }
          />
        ))}
      </div>

      <ConfirmDelete items={confirm} onClose={() => setConfirm(null)} onDone={(n, failed) => {
        setConfirm(null);
        if (n) toast("good", `${n} média(s) supprimé(s)`);
        if (failed.length) toast("bad", failed.join(" · "));
        done();
      }} />
      <KeepModal items={keep} defaultDays={settings?.thresholdDays ?? 365} onClose={() => setKeep(null)} onDone={() => { setKeep(null); toast("good", "Médias gardés"); done(); }} />
      <ExcludeModal media={excluding} onClose={() => setExcluding(null)} onDone={() => { setExcluding(null); done(); }} />
    </div>
  );
}

export function ConfirmDelete({ items, onClose, onDone }: { items: Media[] | null; onClose: () => void; onDone: (ok: number, failed: string[]) => void }) {
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  if (!items) return null;
  const size = items.reduce((s, r) => s + (r.size_bytes ?? 0), 0);
  const submit = async () => {
    setBusy(true);
    try {
      const res = await api<{ id: number; ok: boolean; message: string; title?: string }[]>("/candidates/approve", { body: { ids: items.map((i) => i.candidate_id) } });
      onDone(res.filter((r) => r.ok).length, res.filter((r) => !r.ok).map((r) => `${r.title ?? r.id} : ${r.message}`));
    } catch (e) {
      onDone(0, [(e as Error).message]);
    } finally {
      setBusy(false);
      setChecked(false);
    }
  };
  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      title={`Supprimer ${items.length} média(s) ?`}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose} disabled={busy}>Annuler</button>
          <button className="btn-danger" onClick={submit} disabled={busy || !checked}>
            <Trash2 size={16} /> {busy ? "Suppression…" : "Supprimer définitivement"}
          </button>
        </>
      }
    >
      <p className="mb-3 text-ink-2">
        Les fichiers seront supprimés du disque via le serveur multimédia{size ? ` (${fmtSize(size)} au total)` : ""}. Cette action est irréversible.
      </p>
      <ul className="mb-3 max-h-48 space-y-1 overflow-auto rounded-lg bg-panel-2 p-3">
        {items.map((m) => (
          <li key={m.candidate_id} className="flex justify-between gap-2">
            <span className="truncate">{m.kind === "show" ? "📺" : "🎬"} {m.title}{m.kind === "show" ? " (série entière)" : ""}</span>
            <span className="shrink-0 text-ink-2">{fmtSize(m.size_bytes)}</span>
          </li>
        ))}
      </ul>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[var(--color-bad)]" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
        <span>Je confirme vouloir supprimer ces fichiers.</span>
      </label>
    </Modal>
  );
}

function KeepModal({ items, defaultDays, onClose, onDone }: { items: Media[] | null; defaultDays: number; onClose: () => void; onDone: () => void }) {
  const [days, setDays] = useState<number | null>(null);
  if (!items) return null;
  const value = days ?? defaultDays;
  const submit = async () => {
    await api("/candidates/keep", { body: { ids: items.map((i) => i.candidate_id), days: value } });
    setDays(null);
    onDone();
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={`Garder ${items.length} média(s)`}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>Annuler</button>
          <button className="btn-primary" onClick={submit}>Garder</button>
        </>
      }
    >
      <p className="mb-3 text-ink-2">Ils ne seront plus proposés pendant cette durée. Pour ne plus jamais les proposer, utilisez plutôt « Exclure ».</p>
      <label className="label" htmlFor="days">Durée</label>
      <select id="days" className="input" value={value} onChange={(e) => setDays(Number(e.target.value))}>
        {[30, 90, 180, 365, 730].map((d) => <option key={d} value={d}>{fmtDays(d)}</option>)}
        {![30, 90, 180, 365, 730].includes(value) && <option value={value}>{fmtDays(value)}</option>}
      </select>
    </Modal>
  );
}
