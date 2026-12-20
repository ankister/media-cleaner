import { Archive } from "lucide-react";
import { useApi } from "../hooks";
import { Badge, Empty, ErrorBox, PageHeader } from "../components/ui";
import { fmtDateTime, fmtSize } from "../format";

export default function Deletions() {
  const { data, error } = useApi<any[]>("/deletions");
  const total = data?.reduce((s, d) => s + (d.size_bytes ?? 0), 0) ?? 0;
  return (
    <div>
      <PageHeader title="Suppressions" subtitle={data?.length ? `${data.length} média(s) supprimé(s) · ${fmtSize(total)} libérés (tailles connues)` : "Journal des suppressions validées."} />
      {error && <ErrorBox message={error} />}
      {data && data.length === 0 && <Empty icon={<Archive size={28} />} title="Aucune suppression pour l'instant" />}
      {data && data.length > 0 && (
        <ul className="card divide-y divide-line">
          {data.map((d) => (
            <li key={d.id} className="flex flex-col gap-1 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="truncate font-medium">
                  {d.title} {d.year && <span className="font-normal text-ink-2">({d.year})</span>}
                </p>
                <p className="text-xs text-ink-2">{d.details}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-xs text-ink-2">
                <Badge>{d.kind === "show" ? "Série" : "Film"}</Badge>
                {d.size_bytes ? <span>{fmtSize(d.size_bytes)}</span> : null}
                <span>{fmtDateTime(d.deleted_at)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
