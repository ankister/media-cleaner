import { useState } from "react";
import { History as HistoryIcon } from "lucide-react";
import { useApi } from "../hooks";
import { Badge, Empty, ErrorBox, PageHeader, Pagination, Poster, ServerBadge } from "../components/ui";
import { fmtDateTime, fmtDuration } from "../format";

export default function History() {
  const [q, setQ] = useState("");
  const [user, setUser] = useState("");
  const [server, setServer] = useState("");
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page), size: "50" });
  if (q) params.set("q", q);
  if (user) params.set("user", user);
  if (server) params.set("server", server);
  const { data, error } = useApi<any>(`/history?${params}`, 30_000);
  const { data: users } = useApi<any[]>("/users");
  const { data: servers } = useApi<any[]>("/servers");

  return (
    <div>
      <PageHeader title="Historique" subtitle="Toutes les lectures de films et d'épisodes, suivies en direct ou importées des serveurs." />
      <div className="mb-4 grid gap-2 sm:grid-cols-3">
        <input className="input" placeholder="Rechercher un titre ou un utilisateur" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <select className="input" value={user} onChange={(e) => { setUser(e.target.value); setPage(1); }}>
          <option value="">Tous les utilisateurs</option>
          {users?.map((u) => <option key={u.name}>{u.name}</option>)}
        </select>
        <select className="input" value={server} onChange={(e) => { setServer(e.target.value); setPage(1); }}>
          <option value="">Tous les serveurs</option>
          {servers?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </div>
      {error && <ErrorBox message={error} />}
      {data && data.rows.length === 0 && <Empty icon={<HistoryIcon size={28} />} title="Aucune lecture" />}

      {data && data.rows.length > 0 && (
        <div className="card overflow-hidden">
          <table className="hidden w-full text-sm md:table">
            <thead className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-2">
              <tr>
                <th className="px-4 py-3">Média</th>
                <th className="px-4 py-3">Utilisateur</th>
                <th className="px-4 py-3">Lecteur</th>
                <th className="px-4 py-3">Date</th>
                <th className="px-4 py-3 text-right">Durée</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((h: any) => (
                <tr key={h.id} className="border-b border-line last:border-0 hover:bg-panel-2/50">
                  <td className="px-4 py-2">
                    <div className="flex items-center gap-3">
                      <Poster serverId={h.server_id} thumb={h.thumb} kind={h.media_type} className="w-9 shrink-0" />
                      <div className="min-w-0">
                        <p className="truncate font-medium">{h.media_type === "episode" ? h.grandparent_title : h.title}</p>
                        <p className="truncate text-xs text-ink-2">{episodeLabel(h)}</p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-2">{h.user_name ?? "—"}</td>
                  <td className="px-4 py-2">
                    <div className="flex flex-wrap items-center gap-1">
                      <ServerBadge type={h.server_type} name={h.server_name} />
                      {h.player && <span className="text-ink-2">{h.player}</span>}
                      {h.play_method && <Badge tone={h.play_method === "transcode" ? "warn" : "good"}>{h.play_method}</Badge>}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-ink-2">{fmtDateTime(h.started_at)}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums text-ink-2">
                    {h.source === "import" ? <span title="Importé depuis l'historique du serveur">{h.watched_ms ? `${fmtDuration(h.watched_ms)} · ` : ""}importé</span> : `${fmtDuration(h.watched_ms)}${h.progress != null ? ` · ${h.progress} %` : ""}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <ul className="divide-y divide-line md:hidden">
            {data.rows.map((h: any) => (
              <li key={h.id} className="flex gap-3 p-3">
                <Poster serverId={h.server_id} thumb={h.thumb} kind={h.media_type} className="w-12 shrink-0" />
                <div className="min-w-0 flex-1 text-sm">
                  <p className="truncate font-medium">{h.media_type === "episode" ? h.grandparent_title : h.title}</p>
                  <p className="truncate text-xs text-ink-2">{episodeLabel(h)}</p>
                  <p className="mt-1 truncate text-xs">
                    <span className="font-medium">{h.user_name}</span> <span className="text-ink-2">· {fmtDateTime(h.started_at)}</span>
                  </p>
                  <div className="mt-1 flex items-center gap-1">
                    <ServerBadge type={h.server_type} />
                    {h.watched_ms ? <span className="text-xs text-ink-2">{fmtDuration(h.watched_ms)}</span> : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data && <Pagination page={page} size={data.size} total={data.total} onPage={setPage} />}
    </div>
  );
}

function episodeLabel(h: any) {
  if (h.media_type === "episode") return `S${String(h.season ?? 0).padStart(2, "0")}E${String(h.episode ?? 0).padStart(2, "0")} · ${h.title}`;
  return h.year ? String(h.year) : "Film";
}
