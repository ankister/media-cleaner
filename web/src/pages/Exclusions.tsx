import { useState } from "react";
import { Link } from "react-router-dom";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { api, type Media } from "../api";
import { useApi } from "../hooks";
import { Empty, ErrorBox, PageHeader, Pagination, useToast } from "../components/ui";
import { MediaCard } from "../components/MediaCard";
import { fmtDate } from "../format";

export default function Exclusions() {
  const [page, setPage] = useState(1);
  const { data, error, reload } = useApi<{ total: number; size: number; rows: Media[] }>(`/media?filter=excluded&sort=title&page=${page}&size=48`);
  const toast = useToast();
  const include = async (m: Media) => {
    await api(`/media/${m.id}/exclude`, { method: "DELETE" });
    toast("good", `« ${m.title} » est de nouveau surveillé`);
    void reload();
  };
  return (
    <div>
      <PageHeader
        title="Exclusions"
        subtitle={<>Ces films et séries ne sont jamais proposés à la suppression. Ajoutez-en depuis la <Link className="text-accent underline" to="/library">médiathèque</Link>.</>}
      />
      {error && <ErrorBox message={error} />}
      {data && data.rows.length === 0 && <Empty icon={<ShieldOff size={28} />} title="Aucune exclusion" />}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data?.rows.map((m) => (
          <div key={m.id}>
            <MediaCard
              m={m}
              actions={
                <>
                  <span className="w-full text-xs text-ink-2">
                    Exclu le {fmtDate(m.excluded_at)}
                    {m.exclude_reason ? ` · ${m.exclude_reason}` : ""}
                  </span>
                  <button className="btn-ghost text-xs" onClick={() => include(m)}>
                    <ShieldCheck size={14} /> Surveiller à nouveau
                  </button>
                </>
              }
            />
          </div>
        ))}
      </div>
      {data && <Pagination page={page} size={data.size} total={data.total} onPage={setPage} />}
    </div>
  );
}
