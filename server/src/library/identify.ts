import type { DB } from "../db.js";
import { runEvaluation } from "../cleanup/engine.js";
import { normalizeJellyfinGuids } from "../servers/jellyfin.js";
import { clientFor, getServer } from "../servers/registry.js";
import type { IdentifyQuery, IdentifyResult, MediaKind } from "../servers/types.js";
import { onlyOnSql } from "./presence.js";
import { recomputeLastWatched, recomputeSizes, titleKey, updateRemoved, upsertItem, withoutSync } from "./sync.js";

/** The entry of a movie or show that Media Cleaner only finds on Plex or only on Jellyfin. */
function locate(db: DB, mediaId: number) {
  const ref = db
    .prepare(
      `SELECT m.kind, r.server_id, r.external_id, r.library_id, r.library_name FROM media_refs r
       JOIN servers s ON s.id = r.server_id JOIN media_items m ON m.id = r.media_id
       WHERE m.id = ? AND s.enabled = 1 AND (${onlyOnSql("plex")} OR ${onlyOnSql("jellyfin")}) ORDER BY r.id LIMIT 1`,
    )
    .get(mediaId) as { kind: MediaKind; server_id: number; external_id: string; library_id: string; library_name: string } | undefined;
  const server = ref && getServer(db, ref.server_id);
  if (!ref || !server) throw new Error("Ce média n'est pas présent sur un seul serveur");
  return { ref, client: clientFor(server) };
}

/** Title and year from the name of the file (movie) or folder (show): the current title is likely the wrong one. */
export function guessFromPath(path: string | null, kind: MediaKind = "movie"): { title: string; year: number | null } | null {
  const last = path?.split(/[\\/]/).filter(Boolean).pop();
  // "[tvdbid-81189]" and "{tmdb-1396}" are hints for the servers, not part of the title.
  const name = (kind === "movie" ? last?.replace(/\.[a-z0-9]{2,4}$/i, "") : last)?.replace(/[[{](?:imdb|tmdb|tvdb)(?:id)?[-=][^\]}]*[\]}]/gi, "").trim();
  if (!name) return null;
  const maxYear = new Date().getFullYear() + 1;
  const plausible = (m: RegExpMatchArray) => m.index! > 0 && Number(m[1]) <= maxYear;
  const m = [...name.matchAll(/[([]((?:19|20)\d{2})[)\]]/g)].find(plausible) ?? [...name.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)].filter(plausible).pop();
  if (!m) return kind === "show" ? { title: name.replace(/[._]+/g, " "), year: null } : null;
  const title = name.slice(0, m.index).replace(/[._]+/g, " ").replace(/[\s([-]+$/, "").trim();
  return title ? { title, year: Number(m[1]) } : null;
}

export async function identifyInfo(db: DB, mediaId: number) {
  const { ref, client } = locate(db, mediaId);
  const { item, path } = await client.getItem(ref.external_id, ref.kind);
  return { title: item.title, year: item.year, path, suggestion: guessFromPath(path, ref.kind) ?? { title: item.title, year: item.year } };
}

export async function identifySearch(db: DB, mediaId: number, query: IdentifyQuery) {
  const { ref, client } = locate(db, mediaId);
  const results = await client.searchMatches(ref.external_id, ref.kind, ref.library_id, query);
  const other = client.type === "plex" ? "jellyfin" : "plex";
  const known = db.prepare(
    `SELECT 1 FROM media_guids g JOIN media_refs r ON r.media_id = g.media_id JOIN servers s ON s.id = r.server_id
     WHERE g.guid = ? AND s.type = ? AND s.enabled = 1`,
  );
  return results.map((r) => {
    // Plex's results carry no IMDb/TMDB id: title and year are all there is to compare.
    const guids = normalizeJellyfinGuids(r.providerIds).map((g) => `${ref.kind}|${g}`);
    if (!guids.length) guids.push(titleKey(ref.kind, r.title, r.year));
    return { ...r, onOther: guids.some((g) => known.get(g, other)) };
  });
}

/** Corrects the identification on the server itself, then attaches it to its counterpart on the other one, if any. */
export function identifyApply(db: DB, mediaId: number, result: IdentifyResult) {
  return withoutSync(async () => {
    const { ref, client } = locate(db, mediaId);
    const item = await client.applyMatch(ref.external_id, ref.kind, result);

    const now = Date.now();
    const newId = db.transaction(() => {
      const id = upsertItem(db, ref.server_id, { id: ref.library_id, name: ref.library_name }, item, now);
      updateRemoved(db, now);
      recomputeSizes(db);
      recomputeLastWatched(db);
      return id;
    })();
    runEvaluation(db, now);
    const linked = !db.prepare(`SELECT 1 FROM media_items m WHERE m.id = ? AND (${onlyOnSql("plex")} OR ${onlyOnSql("jellyfin")})`).get(newId);
    return { title: item.title, year: item.year, linked };
  });
}
