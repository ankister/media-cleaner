import { useEffect, useState, type FormEvent } from "react";
import { Check, Film, Search, Tv } from "lucide-react";
import { api, refreshImage, type Media } from "../api";
import { Badge, ErrorBox, Modal, Spinner } from "./ui";

interface Result {
  title: string;
  year: number | null;
  overview: string | null;
  imageUrl: string | null;
  provider: string | null;
  providerIds: Record<string, string>;
  guid?: string | null;
  onOther: boolean;
}
interface Info {
  title: string;
  year: number | null;
  path: string | null;
  suggestion: { title: string; year: number | null };
}
type Done = { title: string; year: number | null; linked: boolean };

export function IdentifyModal({ media, onClose, onDone }: { media: Media; onClose: () => void; onDone: (r: Done) => void }) {
  const [server, other] = media.only_on === "plex" ? ["Plex", "Jellyfin"] : ["Jellyfin", "Plex"];
  const [info, setInfo] = useState<Info | null>(null);
  const [form, setForm] = useState({ title: "", year: "", imdb: "", tmdb: "" });
  const [results, setResults] = useState<Result[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [busy, setBusy] = useState<"" | "load" | "search" | "apply">("load");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api<Info>(`/media/${media.id}/identify`)
      .then((i) => {
        if (!active) return;
        setInfo(i);
        setForm((f) => ({ ...f, title: i.suggestion.title, year: i.suggestion.year ? String(i.suggestion.year) : "" }));
      })
      .catch((e) => active && setError((e as Error).message))
      .finally(() => active && setBusy(""));
    return () => { active = false; };
  }, [media.id]);

  const search = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("search");
    setError(null);
    setResults(null);
    setPicked(null);
    try {
      const rows = await api<Result[]>(`/media/${media.id}/identify/search`, {
        body: { title: form.title, year: form.year ? Number(form.year) : null, imdb: form.imdb, tmdb: form.tmdb },
      });
      setResults(rows);
      const match = rows.findIndex((r) => r.onOther);
      if (match >= 0) setPicked(match);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const apply = async () => {
    if (picked === null || !results) return;
    setBusy("apply");
    setError(null);
    try {
      const done = await api<Done>(`/media/${media.id}/identify/apply`, { body: results[picked] });
      for (const r of media.refs) if (r.thumb) void refreshImage(r.serverId, r.thumb);
      onDone(done);
    } catch (e) {
      setError((e as Error).message);
      setBusy("");
    }
  };

  const field = (key: keyof typeof form, label: string, props: { placeholder?: string; inputMode?: "numeric" } = {}) => (
    <div>
      <label className="label" htmlFor={`identify-${key}`}>{label}</label>
      <input id={`identify-${key}`} className="input" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} {...props} />
    </div>
  );

  return (
    <Modal
      open
      onClose={busy === "apply" ? () => {} : onClose}
      title={media.kind === "show" ? "Identifier la série" : "Identifier le film"}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose} disabled={busy === "apply"}>Annuler</button>
          <button className="btn-primary" onClick={apply} disabled={picked === null || busy !== ""}>
            <Check size={16} /> {busy === "apply" ? "Correction en cours…" : `Corriger dans ${server}`}
          </button>
        </>
      }
    >
      <dl className="mb-4 space-y-2 rounded-lg bg-panel-2 p-3">
        <div>
          <dt className="text-xs text-ink-2">Identifié par {server} comme</dt>
          <dd className="font-medium">{info?.title ?? media.title} {(info?.year ?? media.year) && <span className="font-normal text-ink-2">({info?.year ?? media.year})</span>}</dd>
        </div>
        {info?.path && (
          <div>
            <dt className="text-xs text-ink-2">{media.kind === "show" ? "Dossier" : "Fichier"}</dt>
            <dd className="break-all">{info.path}</dd>
          </div>
        )}
      </dl>
      <form onSubmit={search} className="mb-4 space-y-3">
        <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
          {field("title", "Titre")}
          {field("year", "Année", { inputMode: "numeric" })}
        </div>
        <div className="grid grid-cols-2 gap-3">
          {field("imdb", "ID IMDb (facultatif)", { placeholder: media.kind === "show" ? "tt0903747" : "tt0119116" })}
          {field("tmdb", "ID TMDB (facultatif)", { placeholder: media.kind === "show" ? "1396" : "18", inputMode: "numeric" })}
        </div>
        <button className="btn-ghost w-full" disabled={busy !== ""}><Search size={16} /> Rechercher</button>
      </form>
      {busy === "search" && <div className="flex justify-center py-4"><Spinner /></div>}
      {error && <ErrorBox message={error} />}
      {results?.length === 0 && <p className="text-center text-ink-2">Aucun résultat. Essayez le titre original ou un identifiant.</p>}
      {!!results?.length && (
        <div className="space-y-2" role="radiogroup" aria-label="Résultats">
          {results.map((r, i) => (
            <button
              key={i}
              type="button"
              role="radio"
              aria-checked={picked === i}
              disabled={busy !== ""}
              onClick={() => setPicked(i)}
              className={`flex w-full gap-3 rounded-lg border p-2 text-left ${picked === i ? "border-accent ring-1 ring-accent" : "border-line hover:bg-panel-2"}`}
            >
              <span className="flex aspect-[2/3] w-14 shrink-0 items-center justify-center self-start overflow-hidden rounded bg-panel-2 text-ink-2">
                {r.imageUrl ? <img src={r.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-cover" /> : media.kind === "show" ? <Tv size={20} /> : <Film size={20} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="font-medium">{r.title}</span> {r.year && <span className="text-ink-2">({r.year})</span>}
                {r.onOther && <span className="ml-2"><Badge tone="good"><Check size={12} /> Présent sur {other}</Badge></span>}
                {r.overview && <span className="mt-1 line-clamp-2 text-xs text-ink-2">{r.overview}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </Modal>
  );
}
