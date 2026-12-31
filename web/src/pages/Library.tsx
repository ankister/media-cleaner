import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Clapperboard, ScanSearch, ShieldCheck, ShieldOff, Trash2 } from "lucide-react";
import { ConfirmDelete } from "./Cleanup";
import { IdentifyModal } from "../components/IdentifyModal";
import { api, type Media } from "../api";
import { fmtSize } from "../format";
import { useApi } from "../hooks";
import { Empty, ErrorBox, Modal, PageHeader, Pagination, useToast } from "../components/ui";
import { MissingFiles } from "../components/MissingFiles";
import { ScanButton, ScanModal, ScanProgress, useScans } from "../components/ScanLibraries";
import { MediaCard } from "../components/MediaCard";

export default function Library() {
  const [q, setQ] = useState("");
  const [searchParams] = useSearchParams();
  const [kind, setKind] = useState(searchParams.get("kind") ?? "");
  const [filter, setFilter] = useState(searchParams.get("filter") ?? "");
  const [sort, setSort] = useState(searchParams.get("sort") ?? "inactive");
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page), size: "48", sort });
  if (q) params.set("q", q);
  if (kind) params.set("kind", kind);
  if (filter) params.set("filter", filter);
  const { data, error, reload } = useApi<{ total: number; totalBytes: number; size: number; rows: Media[] }>(`/media?${params}`);
  const [excluding, setExcluding] = useState<Media | null>(null);
  const [deleting, setDeleting] = useState<Media[] | null>(null);
  const [identifying, setIdentifying] = useState<Media | null>(null);
  const scans = useScans(reload);
  const toast = useToast();

  const include = async (m: Media) => {
    await api(`/media/${m.id}/exclude`, { method: "DELETE" });
    toast("good", `« ${m.title} » est de nouveau surveillé`);
    void reload();
  };

  return (
    <div>
      <PageHeader title="Médiathèque" subtitle={data ? `${data.total} film(s) et série(s) surveillés${data.totalBytes ? ` · ${fmtSize(data.totalBytes)} sur le disque` : ""}. La musique n'est pas prise en compte.` : undefined} actions={<ScanButton scans={scans} />} />
      <ScanProgress scans={scans} />
      <ScanModal scans={scans} />
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <input className="input" placeholder="Rechercher un titre" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <select className="input" value={kind} onChange={(e) => { setKind(e.target.value); setPage(1); }}>
          <option value="">Films et séries</option>
          <option value="movie">Films</option>
          <option value="show">Séries</option>
        </select>
        <select className="input" value={filter} onChange={(e) => { setFilter(e.target.value); setPage(1); }}>
          <option value="">Tous</option>
          <option value="never">Jamais vus</option>
          <option value="watched">Déjà vus</option>
          <option value="pending">Proposés à la suppression</option>
          <option value="excluded">Exclus</option>
          <option value="single_server">Sur un seul serveur</option>
          <option value="only_plex">Uniquement sur Plex</option>
          <option value="only_jellyfin">Uniquement sur Jellyfin</option>
          <option value="files">Fichiers disparus de Jellyfin</option>
        </select>
        <select className="input" value={sort} onChange={(e) => { setSort(e.target.value); setPage(1); }}>
          <option value="inactive">Inactifs depuis le plus longtemps</option>
          <option value="recent">Vus ou ajoutés récemment</option>
          <option value="title">Titre</option>
          <option value="added">Date d'ajout</option>
          <option value="size">Taille (les plus gros d'abord)</option>
          <option value="size_asc">Taille (les plus petits d'abord)</option>
        </select>
      </div>
      <MissingFiles filtered={filter === "files"} onShow={() => { setFilter("files"); setPage(1); }} scans={scans} />
      {error && <ErrorBox message={error} />}
      {data && data.rows.length === 0 && (
        <Empty icon={<Clapperboard size={28} />} title="Aucun média">
          {filter === "files" ? "Aucune fiche à signaler à la dernière synchronisation." : "Les médias apparaissent après la première synchronisation des serveurs."}
        </Empty>
      )}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data?.rows.map((m) => (
          <MediaCard
            key={m.id}
            m={m}
            actions={
              <>
                {m.only_on && m.files?.state !== "missing" && m.files?.state !== "empty" && (
                  <button className="btn-primary text-xs" onClick={() => setIdentifying(m)}>
                    <ScanSearch size={14} /> Identifier
                  </button>
                )}
                {m.excluded ? (
                  <button className="btn-ghost text-xs" onClick={() => include(m)}>
                    <ShieldCheck size={14} /> Surveiller à nouveau
                  </button>
                ) : (
                  <>
                    {(m.candidate_status === "pending" || m.candidate_status === "failed") && (
                      <button className="btn-danger text-xs" onClick={() => setDeleting([m])}>
                        <Trash2 size={14} /> Supprimer
                      </button>
                    )}
                    <button className="btn-ghost text-xs" onClick={() => setExcluding(m)}>
                      <ShieldOff size={14} /> Exclure
                    </button>
                  </>
                )}
              </>
            }
          />
        ))}
      </div>
      {data && <Pagination page={page} size={data.size} total={data.total} onPage={setPage} />}
      <ExcludeModal media={excluding} onClose={() => setExcluding(null)} onDone={() => { setExcluding(null); void reload(); }} />
      {identifying && (
        <IdentifyModal
          key={identifying.id}
          media={identifying}
          onClose={() => setIdentifying(null)}
          onDone={(r) => {
            setIdentifying(null);
            const [server, other] = identifying.only_on === "plex" ? ["Plex", "Jellyfin"] : ["Jellyfin", "Plex"];
            if (r.linked) toast("good", `« ${r.title} » est corrigé dans ${server} et associé à ${other}`);
            else toast("info", `« ${r.title} » est corrigé dans ${server}, mais rien ne correspond sur ${other}`);
            void reload();
          }}
        />
      )}
      <ConfirmDelete
        items={deleting}
        onClose={() => setDeleting(null)}
        onDone={(n, failed) => {
          setDeleting(null);
          if (n) toast("good", `${n} média(s) supprimé(s)`);
          if (failed.length) toast("bad", failed.join(" · "));
          void reload();
        }}
      />
    </div>
  );
}

export function ExcludeModal({ media, onClose, onDone }: { media: Media | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const toast = useToast();
  const submit = async () => {
    if (!media) return;
    await api(`/media/${media.id}/exclude`, { body: { reason: reason || null } });
    toast("good", `« ${media.title} » ne sera jamais proposé à la suppression`);
    setReason("");
    onDone();
  };
  return (
    <Modal
      open={!!media}
      onClose={onClose}
      title="Exclure de la surveillance"
      footer={
        <>
          <button className="btn-ghost" onClick={onClose}>Annuler</button>
          <button className="btn-primary" onClick={submit}>Exclure</button>
        </>
      }
    >
      <p className="mb-3">
        <strong>{media?.title}</strong> {media?.kind === "show" ? "(la série entière)" : ""} ne sera plus jamais proposé à la suppression, et une éventuelle proposition en cours sera retirée.
      </p>
      <label className="label" htmlFor="reason">Raison (facultatif)</label>
      <input id="reason" className="input" placeholder="Ex. : film culte, collection des enfants…" value={reason} onChange={(e) => setReason(e.target.value)} />
    </Modal>
  );
}
