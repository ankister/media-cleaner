import type { DB } from "../db.js";
import { runEvaluation } from "../cleanup/engine.js";
import { JellyfinClient, normalizeJellyfinGuids } from "../servers/jellyfin.js";
import { clientFor, getServer } from "../servers/registry.js";
import type { IdentifyQuery, IdentifyResult } from "../servers/types.js";
import { onlyOnSql } from "./presence.js";
import { recomputeLastWatched, recomputeSizes, updateRemoved, upsertItem, withoutSync } from "./sync.js";

/** The Jellyfin entry of a movie that Media Cleaner only finds on Jellyfin. */
function locate(db: DB, mediaId: number) {
  const ref = db
    .prepare(
      `SELECT r.server_id, r.external_id, r.library_id, r.library_name FROM media_refs r
       JOIN servers s ON s.id = r.server_id JOIN media_items m ON m.id = r.media_id
       WHERE m.id = ? AND m.kind = 'movie' AND s.type = 'jellyfin' AND s.enabled = 1 AND ${onlyOnSql("jellyfin")} ORDER BY r.id LIMIT 1`,
    )
    .get(mediaId) as { server_id: number; external_id: string; library_id: string; library_name: string } | undefined;
  const server = ref && getServer(db, ref.server_id);
  const client = server && clientFor(server);
  if (!ref || !(client instanceof JellyfinClient)) throw new Error("Ce film n'est pas présent uniquement sur Jellyfin");
  return { ref, client };
}

/** Title and year from a file name: the current Jellyfin title is likely the wrong one. */
export function guessFromPath(path: string | null): { title: string; year: number | null } | null {
  const name = path?.split(/[\\/]/).pop()?.replace(/\.[a-z0-9]{2,4}$/i, "");
  if (!name) return null;
  const maxYear = new Date().getFullYear() + 1;
  const plausible = (m: RegExpMatchArray) => m.index! > 0 && Number(m[1]) <= maxYear;
  const m = [...name.matchAll(/[([]((?:19|20)\d{2})[)\]]/g)].find(plausible) ?? [...name.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)].filter(plausible).pop();
  if (!m) return null;
  const title = name.slice(0, m.index).replace(/[._]+/g, " ").replace(/[\s([-]+$/, "").trim();
  return title ? { title, year: Number(m[1]) } : null;
}

export async function identifyInfo(db: DB, mediaId: number) {
  const { ref, client } = locate(db, mediaId);
  const { item, path } = await client.getMovie(ref.external_id);
  return { title: item.title, year: item.year, path, suggestion: guessFromPath(path) ?? { title: item.title, year: item.year } };
}

export async function identifySearch(db: DB, mediaId: number, query: IdentifyQuery) {
  const { ref, client } = locate(db, mediaId);
  const results = await client.searchMovie(ref.external_id, query);
  const onPlex = db.prepare(
    `SELECT 1 FROM media_guids g JOIN media_refs r ON r.media_id = g.media_id JOIN servers s ON s.id = r.server_id
     WHERE g.guid = ? AND s.type = 'plex' AND s.enabled = 1`,
  );
  return results.map((r) => ({ ...r, onPlex: normalizeJellyfinGuids(r.providerIds).some((g) => onPlex.get(`movie|${g}`)) }));
}

/** Corrects the identification in Jellyfin itself, then attaches the film to its Plex counterpart, if any. */
export function identifyApply(db: DB, mediaId: number, result: IdentifyResult) {
  return withoutSync(async () => {
    const { ref, client } = locate(db, mediaId);
    const wanted = normalizeJellyfinGuids(result.providerIds);
    if (!wanted.length) throw new Error("Ce résultat n'a pas d'identifiant IMDb, TMDB ou TVDB");
    await client.applyMovie(ref.external_id, result);
    const { item } = await client.getMovie(ref.external_id);
    if (!item.guids.some((g) => wanted.includes(g))) throw new Error("Jellyfin a répondu, mais n'a pas conservé la nouvelle identification");

    const now = Date.now();
    const newId = db.transaction(() => {
      const id = upsertItem(db, ref.server_id, { id: ref.library_id, name: ref.library_name }, item, now);
      updateRemoved(db, now);
      recomputeSizes(db);
      recomputeLastWatched(db);
      return id;
    })();
    runEvaluation(db, now);
    const linked = !db.prepare(`SELECT 1 FROM media_items m WHERE m.id = ? AND ${onlyOnSql("jellyfin")}`).get(newId);
    return { title: item.title, year: item.year, linked };
  });
}
