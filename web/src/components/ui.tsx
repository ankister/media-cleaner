import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Film, Tv, X, CheckCircle2, AlertTriangle, Info } from "lucide-react";
import { imageUrl, type Ref } from "../api";

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <h1 className="text-xl font-semibold sm:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-ink-2">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="card flex flex-col items-center gap-2 px-6 py-12 text-center">
      {icon && <div className="text-ink-2">{icon}</div>}
      <p className="font-medium">{title}</p>
      {children && <div className="max-w-md text-sm text-ink-2">{children}</div>}
    </div>
  );
}

export function ErrorBox({ message }: { message: string }) {
  return <div className="card border-bad/50 bg-bad/10 p-3 text-sm text-red-300">{message}</div>;
}

export function Spinner() {
  return <div className="h-5 w-5 animate-spin rounded-full border-2 border-ink-2 border-t-transparent" />;
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "good" | "warn" | "bad" | "accent" }) {
  const tones = {
    neutral: "bg-panel-2 text-ink-2",
    good: "bg-good/15 text-green-300",
    warn: "bg-warn/15 text-yellow-300",
    bad: "bg-bad/15 text-red-300",
    accent: "bg-accent/15 text-blue-300",
  };
  return <span className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium ${tones[tone]}`}>{children}</span>;
}

export function ServerBadge({ type, name }: { type: "plex" | "jellyfin"; name?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
        type === "plex" ? "bg-yellow-500/15 text-yellow-300" : "bg-purple-500/15 text-purple-300"
      }`}
      title={name}
    >
      {type === "plex" ? "Plex" : "Jellyfin"}
    </span>
  );
}

export function Poster({ serverId, thumb, kind, className = "" }: { serverId?: number | null; thumb?: string | null; kind?: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  const src = imageUrl(serverId, thumb);
  return (
    <div className={`relative overflow-hidden rounded-lg bg-panel-2 ${className}`} style={{ aspectRatio: "2 / 3" }}>
      {src && !failed ? (
        <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setFailed(true)} />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-ink-2">
          {kind === "show" || kind === "episode" ? <Tv size={28} /> : <Film size={28} />}
        </div>
      )}
    </div>
  );
}

export function posterOf(refs: Ref[]) {
  const r = refs.find((x) => x.thumb && x.type === "jellyfin") ?? refs.find((x) => x.thumb);
  return { serverId: r?.serverId ?? null, thumb: r?.thumb ?? null };
}

export function Modal({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div className="card max-h-[90vh] w-full max-w-lg overflow-auto rounded-b-none sm:rounded-xl" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="font-semibold">{title}</h2>
          <button className="text-ink-2 hover:text-ink" onClick={onClose} aria-label="Fermer">
            <X size={18} />
          </button>
        </div>
        <div className="px-4 py-4 text-sm">{children}</div>
        {footer && <div className="flex flex-col-reverse gap-2 border-t border-line px-4 py-3 sm:flex-row sm:justify-end">{footer}</div>}
      </div>
    </div>
  );
}

type Toast = { id: number; tone: "good" | "bad" | "info"; text: string };
const ToastCtx = createContext<(tone: Toast["tone"], text: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((tone: Toast["tone"], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, tone, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4">
        {toasts.map((t) => (
          <div key={t.id} className="card pointer-events-auto flex max-w-md items-start gap-2 px-4 py-3 text-sm shadow-xl">
            {t.tone === "good" ? <CheckCircle2 size={18} className="text-good" /> : t.tone === "bad" ? <AlertTriangle size={18} className="text-bad" /> : <Info size={18} className="text-accent" />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function Pagination({ page, size, total, onPage }: { page: number; size: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (pages <= 1) return null;
  return (
    <div className="mt-4 flex items-center justify-center gap-3 text-sm">
      <button className="btn-ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Précédent
      </button>
      <span className="text-ink-2">
        {page} / {pages}
      </span>
      <button className="btn-ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        Suivant
      </button>
    </div>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 py-1 text-sm">
      <span>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition ${checked ? "bg-accent" : "bg-line"}`}
      >
        <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition ${checked ? "left-5.5" : "left-0.5"}`} />
      </button>
    </label>
  );
}
