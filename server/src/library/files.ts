import type { FastifyBaseLogger } from "fastify";
import type { DB } from "../db.js";
import { JellyfinClient } from "../servers/jellyfin.js";
import { clientFor, listServers } from "../servers/registry.js";
import { HttpError, type MediaKind, type ServerRow } from "../servers/types.js";

/**
 * Jellyfin can keep an entry whose files are gone. States stored on its media_refs:
 * - missing: none of the files exists any more;
 * - partial: some of the files are gone;
 * - empty: the folder of the show is still there, but Jellyfin knows no episode in it;
 * - unverifiable: the library folder is empty or unreachable (unmounted disk?), so nothing can be concluded.
 * NULL: files found, or not checked.
 */
export type FilesState = "missing" | "partial" | "empty" | "unverifiable";

export interface FilesResult {
  state: FilesState | null;
  missing: number;
  total: number;
}

const PARALLEL = 8;

async function forEachParallel<T>(items: T[], fn: (item: T) => Promise<void>) {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (const item of queue) await fn(item);
    }),
  );
}

export function isInside(path: string, root: string) {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  return norm(path).startsWith(`${norm(root)}/`);
}

type FilesClient = Pick<JellyfinClient, "pathExists" | "folderHasContent">;

/** `path` is the file of a movie or the folder of a show; `episodes` the files of the show. */
export async function checkFiles(client: FilesClient, usableRoots: string[], kind: MediaKind, path: string | null, episodes: string[]): Promise<FilesResult> {
  const files = kind === "movie" ? (path ? [path] : []) : [...new Set(episodes)];
  const targets = files.length ? files : path ? [path] : [];
  if (!targets.length || !targets.every((f) => usableRoots.some((r) => isInside(f, r)))) return { state: "unverifiable", missing: 0, total: files.length };
  let missing = 0;
  for (const f of targets) if (!(await client.pathExists(f))) missing++;
  if (missing === targets.length) return { state: "missing", missing: files.length, total: files.length };
  if (!files.length) return { state: "empty", missing: 0, total: 0 };
  return { state: missing ? "partial" : null, missing, total: files.length };
}

/**
 * Asks Jellyfin whether the files of its entries still exist. Only entries unknown to Plex are checked:
 * Plex sharing the same files, those are the suspects, and it avoids waking up every disk at each sync.
 * Without Plex, every entry is checked.
 */
export async function checkServerFiles(db: DB, server: ServerRow, log: FastifyBaseLogger) {
  const client = clientFor(server);
  if (!(client instanceof JellyfinClient)) return;
  const refs = db
    .prepare(
      `SELECT r.id, r.external_id, r.library_id, m.kind,
         EXISTS (SELECT 1 FROM media_refs pr JOIN servers ps ON ps.id = pr.server_id
                 WHERE pr.media_id = r.media_id AND ps.type = 'plex' AND ps.enabled = 1) AS on_plex
       FROM media_refs r JOIN media_items m ON m.id = r.media_id WHERE r.server_id = ?`,
    )
    .all(server.id) as { id: number; external_id: string; library_id: string; kind: MediaKind; on_plex: number }[];
  const suspects = refs.filter((r) => !r.on_plex);
  const results = new Map<number, FilesResult>();

  if (suspects.length) {
    // Jellyfin's own scan keeps every entry of an empty or unreachable library folder: do the same.
    const roots = new Map<string, string[]>();
    for (const [libraryId, paths] of await client.libraryFolders()) {
      if (!suspects.some((s) => s.library_id === libraryId)) continue;
      const usable: string[] = [];
      for (const p of paths) if ((await client.pathExists(p)) && (await client.folderHasContent(p))) usable.push(p);
      roots.set(libraryId, usable);
    }
    const paths = await client.itemPaths(suspects.map((s) => s.external_id));
    await forEachParallel(suspects, async (s) => {
      // Deleted from Jellyfin since the sync listed it, minutes ago: the next sync forgets it.
      if (!paths.has(s.external_id)) return;
      let episodes: string[] = [];
      if (s.kind === "show") {
        try {
          episodes = await client.episodePaths(s.external_id);
        } catch (err) {
          // Jellyfin answers 400 when the show does not exist: deleted just now?
          if (err instanceof HttpError && err.status === 400 && !(await client.itemPaths([s.external_id])).has(s.external_id)) return;
          throw err;
        }
      }
      results.set(s.id, await checkFiles(client, roots.get(s.library_id) ?? [], s.kind, paths.get(s.external_id) ?? null, episodes));
    });
  }

  const upd = db.prepare("UPDATE media_refs SET files_state = ?, files_missing = ?, files_total = ? WHERE id = ?");
  db.transaction(() => {
    for (const r of refs) {
      const f = results.get(r.id);
      upd.run(f?.state ?? null, f?.missing ?? null, f?.total ?? null, r.id);
    }
  })();
  const flagged = [...results.values()].filter((r) => r.state).length;
  log.info({ server: server.name, checked: suspects.length, flagged }, "files checked");
}

/** SQL condition (on alias `m` = media_items): an enabled server has an entry to report. */
export const filesFlaggedSql = `EXISTS (SELECT 1 FROM media_refs fr JOIN servers fs ON fs.id = fr.server_id
  WHERE fr.media_id = m.id AND fs.enabled = 1 AND fr.files_state IS NOT NULL)`;

/** What to show for a media, which may have several entries (e.g. HD and 4K libraries). */
export function mediaFiles(refs: { type: string; enabled: number; filesState: FilesState | null; filesMissing: number | null; filesTotal: number | null }[]): FilesResult | null {
  const own = refs.filter((r) => r.type === "jellyfin" && r.enabled);
  const flagged = own.filter((r) => r.filesState);
  if (!flagged.length) return null;
  const sum = (key: "filesMissing" | "filesTotal") => own.reduce((n, r) => n + (r[key] ?? 0), 0);
  const all = own.every((r) => r.filesState === flagged[0].filesState);
  const state = all ? flagged[0].filesState : flagged.some((r) => r.filesState === "missing" || r.filesState === "partial") ? "partial" : flagged[0].filesState;
  return { state, missing: sum("filesMissing"), total: sum("filesTotal") };
}

export function filesSummary(db: DB) {
  const count = db.prepare(
    `SELECT COUNT(DISTINCT CASE WHEN r.files_state = 'missing' THEN r.media_id END) AS missing,
            COUNT(DISTINCT CASE WHEN r.files_state = 'partial' THEN r.media_id END) AS partial,
            COUNT(DISTINCT CASE WHEN r.files_state = 'empty' THEN r.media_id END) AS empty,
            COUNT(DISTINCT CASE WHEN r.files_state = 'unverifiable' THEN r.media_id END) AS unverifiable
     FROM media_refs r JOIN media_items m ON m.id = r.media_id WHERE r.server_id = ? AND m.removed_at IS NULL`,
  );
  return listServers(db, true)
    .filter((s) => s.type === "jellyfin")
    .map((s) => ({ id: s.id, name: s.name, ...(count.get(s.id) as Record<FilesState, number>) }));
}
