import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { ArrowDown, ArrowUp, ChevronRight, CornerLeftUp, File, FileArchive, FileImage, FileMusic, FileText, FileVideo, Folder, HardDrive } from "lucide-react";
import { api } from "../api";
import { fmtSize } from "../format";
import { ErrorBox, Spinner } from "./ui";
import type { Connection } from "./WebdavConnections";

export interface Entry {
  name: string;
  dir: boolean;
  size: number | null;
  modifiedAt: number | null;
}
/** Files taken from a pane, to be dropped or pasted elsewhere. */
export interface Taken {
  conn: number;
  paths: string[];
}
type SortKey = "name" | "size" | "modifiedAt";

export const join = (dir: string, name: string) => `${dir === "/" ? "" : dir}/${name}`;
const segments = (path: string) => path.split("/").filter(Boolean);
const collator = new Intl.Collator("fr", { numeric: true, sensitivity: "base" });
const dateFmt = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;

/** State of one of the two windows. Its connection and folder are remembered by the browser. */
export function usePane(key: string, connections: Connection[]) {
  const storageKey = `mc:files:${key}`;
  const [place, setPlace] = useState<{ conn: number; path: string }>(() => {
    try {
      const p = JSON.parse(localStorage.getItem(storageKey) ?? "");
      return { conn: Number(p.conn), path: String(p.path) };
    } catch {
      return { conn: 0, path: "/" };
    }
  });
  const connection = connections.find((c) => c.id === place.conn) ?? connections[0];
  const conn = connection?.id ?? 0;
  const path = conn === place.conn ? place.path : "/";
  const id = `${conn}:${path}`;

  // The entries carry the folder they come from: those of the previous folder are never shown for the new one.
  const [loaded, setLoaded] = useState<{ id: string; entries: Entry[]; error: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const latest = useRef(0);

  const reload = useCallback(async () => {
    if (!conn) return;
    const n = ++latest.current;
    setLoading(true);
    let next;
    try {
      next = { id, entries: await api<Entry[]>(`/webdav/${conn}/list?path=${encodeURIComponent(path)}`), error: null };
    } catch (e) {
      next = { id, entries: [], error: (e as Error).message };
    }
    if (n !== latest.current) return;
    setLoaded(next);
    setLoading(false);
    const names = new Set(next.entries.map((x) => x.name));
    setSelected((s) => new Set([...s].filter((x) => names.has(x))));
  }, [conn, path, id]);

  useEffect(() => {
    setSelected(new Set());
    setFilter("");
    void reload();
    // Editing a connection must reload the pane too.
  }, [reload, connection]);

  const go = (nextPath: string, nextConn = conn) => {
    const p = { conn: nextConn, path: nextPath };
    localStorage.setItem(storageKey, JSON.stringify(p));
    setPlace(p);
  };
  const ready = loaded?.id === id ? loaded : null;
  return { conn, connection, path, entries: ready?.entries ?? null, error: ready?.error ?? null, loading, reload, go, selected, setSelected, filter, setFilter };
}
export type Pane = ReturnType<typeof usePane>;

const ICONS: [RegExp, typeof File, string][] = [
  [/\.(mkv|mp4|avi|m4v|mov|ts|m2ts|wmv|webm|iso)$/i, FileVideo, "text-pink-400"],
  [/\.(jpe?g|png|webp|gif|bmp|svg)$/i, FileImage, "text-lime-400"],
  [/\.(mp3|flac|m4a|aac|ogg|wav)$/i, FileMusic, "text-purple-400"],
  [/\.(zip|rar|7z|tar|gz|r\d\d)$/i, FileArchive, "text-orange-400"],
  [/\.(srt|ass|sub|idx|nfo|txt|md|xml|json|ya?ml)$/i, FileText, "text-accent"],
];

function EntryIcon({ e }: { e: Entry }) {
  if (e.dir) return <Folder size={18} className="shrink-0 text-warn" />;
  const [, Icon, color] = ICONS.find(([re]) => re.test(e.name)) ?? [null, File, "text-ink-2"];
  return <Icon size={18} className={`shrink-0 ${color}`} />;
}

export function FilePane({
  pane,
  label,
  connections,
  active,
  onActivate,
  cut,
  dragged,
  onDrag,
  onDrop,
}: {
  pane: Pane;
  label: string;
  connections: Connection[];
  active: boolean;
  onActivate: () => void;
  /** Items cut and not pasted yet, shown dimmed. */
  cut: Taken | null;
  dragged: Taken | null;
  onDrag: (t: Taken | null) => void;
  onDrop: (dir: string) => void;
}) {
  const { path, entries, selected, setSelected, filter } = pane;
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "name", desc: false });
  const [over, setOver] = useState<string | null>(null);

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = (entries ?? []).filter((e) => !q || e.name.toLowerCase().includes(q));
    const dir = sort.desc ? -1 : 1;
    return list.sort((a, b) => Number(b.dir) - Number(a.dir) || (sort.key === "name" ? 0 : ((a[sort.key] ?? 0) - (b[sort.key] ?? 0)) * dir) || collator.compare(a.name, b.name) * (sort.key === "name" ? dir : 1));
  }, [entries, filter, sort]);

  const parts = segments(path);
  const up = parts.length ? `/${parts.slice(0, -1).join("/")}` : null;
  const allSelected = rows.length > 0 && rows.every((e) => selected.has(e.name));
  const dirs = entries?.filter((e) => e.dir).length ?? 0;
  const files = (entries?.length ?? 0) - dirs;
  const selectedSize = entries?.reduce((n, e) => n + (selected.has(e.name) ? (e.size ?? 0) : 0), 0) ?? 0;

  const toggle = (name: string) => {
    const next = new Set(selected);
    if (!next.delete(name)) next.add(name);
    setSelected(next);
  };

  const droppable = (dir: string) => !!dragged && !dragged.paths.some((p) => dragged.conn === pane.conn && (dir === p || dir.startsWith(`${p}/`) || p.slice(0, p.lastIndexOf("/")) === (dir === "/" ? "" : dir)));
  const dropProps = (dir: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!droppable(dir)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      setOver(dir);
    },
    onDragLeave: () => setOver((o) => (o === dir ? null : o)),
    onDrop: (e: DragEvent) => {
      if (!droppable(dir)) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(null);
      onDrop(dir);
    },
  });

  const header = (key: SortKey, text: string, className: string) => (
    <button className={`flex items-center gap-1 ${sort.key === key ? "font-semibold text-ink" : ""} ${className}`} onClick={() => setSort({ key, desc: sort.key === key && !sort.desc })}>
      {text}
      {sort.key === key && (sort.desc ? <ArrowDown size={13} className="text-accent" /> : <ArrowUp size={13} className="text-accent" />)}
    </button>
  );

  return (
    <section aria-label={label} className={`flex h-[62vh] min-h-72 min-w-0 flex-col border-t-2 lg:h-auto ${active ? "border-t-accent" : "border-t-transparent"}`} onPointerDownCapture={onActivate} onFocusCapture={onActivate}>
      <div className="flex items-center gap-2 px-3 pt-2">
        <div className="relative">
          <HardDrive size={16} className={`pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 ${active ? "text-accent" : "text-ink-2"}`} />
          <select aria-label="Connexion" className="input max-w-44 truncate py-1.5 pl-8 font-semibold" value={pane.conn} onChange={(e) => pane.go("/", Number(e.target.value))}>
            {connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <button className="rounded-lg p-2 text-ink-2 hover:bg-panel-2 hover:text-ink disabled:opacity-40" disabled={up === null} onClick={() => pane.go(up!)} aria-label="Dossier parent">
          <CornerLeftUp size={16} />
        </button>
        {pane.loading && <Spinner />}
        <input className="input ml-auto w-32 py-1.5" placeholder="Filtrer…" aria-label="Filtrer" value={filter} onChange={(e) => { pane.setFilter(e.target.value); setSelected(new Set()); /* never act on hidden files */ }} />
      </div>
      <nav className="flex items-center gap-1 overflow-x-auto whitespace-nowrap px-4 py-2.5 text-xs text-ink-2" aria-label="Chemin">
        {[pane.connection?.name ?? "", ...parts].map((p, i) => (
          <span key={i} className="flex items-center gap-1">
            {i > 0 && <ChevronRight size={12} />}
            {i === parts.length ? <span className="font-semibold text-ink">{p}</span> : <button className="hover:text-ink" onClick={() => pane.go(`/${parts.slice(0, i).join("/")}`)}>{p}</button>}
          </span>
        ))}
      </nav>
      <div className="flex items-center gap-3 border-y border-line px-3 py-2 text-xs text-ink-2">
        <input type="checkbox" aria-label="Tout sélectionner" className="h-4 w-4 accent-[var(--color-accent)]" checked={allSelected} disabled={!rows.length} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((e) => e.name)))} />
        {header("name", "Nom", "flex-1")}
        {header("size", "Taille", "w-16 justify-end")}
        {header("modifiedAt", "Modifié", "hidden w-28 justify-end sm:flex")}
      </div>
      <div className={`min-h-0 flex-1 overflow-y-auto ${over === path ? "bg-accent/10" : ""}`} {...dropProps(path)}>
        {up !== null && (
          <button className={`flex w-full items-center gap-3 py-2 pl-10 pr-3 text-sm text-ink-2 hover:bg-panel-2 ${over === up ? "bg-accent/20" : ""}`} onClick={() => pane.go(up)} {...dropProps(up)}>
            <CornerLeftUp size={16} /> ..
          </button>
        )}
        {pane.error && <div className="p-3"><ErrorBox message={pane.error} /></div>}
        {entries && !pane.error && !rows.length && <p className="px-4 py-8 text-center text-sm text-ink-2">{filter ? "Rien ne correspond au filtre" : "Dossier vide"}</p>}
        {rows.map((e) => {
          const full = join(path, e.name);
          const isSelected = selected.has(e.name);
          const isCut = cut?.conn === pane.conn && cut.paths.includes(full);
          return (
            <div
              key={e.name}
              draggable
              onDragStart={(ev) => {
                ev.dataTransfer.effectAllowed = "move";
                ev.dataTransfer.setData("text/plain", e.name); // Firefox does not start a drag without data
                onDrag({ conn: pane.conn, paths: isSelected ? rows.filter((r) => selected.has(r.name)).map((r) => join(path, r.name)) : [full] });
              }}
              onDragEnd={() => onDrag(null)}
              {...(e.dir ? dropProps(full) : {})}
              onClick={() => toggle(e.name)}
              className={`flex cursor-default items-center gap-3 px-3 py-2 text-sm ${over === full ? "bg-accent/30" : isSelected ? "bg-accent/15" : "hover:bg-panel-2"} ${isCut ? "opacity-50" : ""}`}
            >
              <input type="checkbox" aria-label={`Sélectionner ${e.name}`} className="h-4 w-4 shrink-0 accent-[var(--color-accent)]" checked={isSelected} onClick={(ev) => ev.stopPropagation()} onChange={() => toggle(e.name)} />
              <EntryIcon e={e} />
              <div className="min-w-0 flex-1">
                {e.dir ? (
                  <button className="block max-w-full truncate text-left font-medium hover:text-accent" title={e.name} onClick={(ev) => { ev.stopPropagation(); pane.go(full); }}>{e.name}</button>
                ) : (
                  <span className="block truncate" title={e.name}>{e.name}</span>
                )}
              </div>
              <span className="w-16 shrink-0 text-right text-xs text-ink-2">{e.dir ? "" : e.size === 0 ? "0 o" : fmtSize(e.size)}</span>
              <span className="hidden w-28 shrink-0 text-right text-xs text-ink-2 sm:block">{e.modifiedAt ? dateFmt.format(e.modifiedAt).replace(",", "") : ""}</span>
            </div>
          );
        })}
      </div>
      <p className="border-t border-line px-3 py-2 text-xs text-ink-2">
        {selected.size ? `${plural(selected.size, "élément")} sélectionné${selected.size > 1 ? "s" : ""}${selectedSize ? ` · ${fmtSize(selectedSize)}` : ""}` : entries ? `${plural(dirs, "dossier")} · ${plural(files, "fichier")}` : "Chargement…"}
      </p>
    </section>
  );
}
