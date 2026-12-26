import type { FastifyBaseLogger } from "fastify";
import type { DB } from "../db.js";
import { clientFor, getServer } from "../servers/registry.js";
import { getSettings } from "../settings.js";
import { evaluate } from "./engine.js";
import { notify } from "../notify/index.js";
import type { SessionTracker } from "../tracking/poller.js";

export interface MediaRef {
  id: number;
  server_id: number;
  server_type: "plex" | "jellyfin";
  server_name: string;
  external_id: string;
  library_id: string;
}

export interface MediaForDeletion {
  id: number;
  kind: "movie" | "show";
  title: string;
  year: number | null;
  size_bytes: number | null;
  refs: MediaRef[];
}

/**
 * Something able to delete a movie or a whole show. Providers are tried in order.
 * Today: the media servers themselves. Later: Radarr/Sonarr, so that the item is
 * also unmonitored and not downloaded again.
 */
export interface DeletionProvider {
  readonly name: string;
  canHandle(media: MediaForDeletion): boolean;
  /** Deletes the files and returns a human readable summary. */
  delete(media: MediaForDeletion): Promise<string>;
}

/** Deletes through one media server (Plex and Jellyfin share the same files), then asks the others to rescan. */
export class MediaServerProvider implements DeletionProvider {
  readonly name = "media-server";
  constructor(
    private db: DB,
    private log: FastifyBaseLogger,
  ) {}

  canHandle(media: MediaForDeletion) {
    return media.refs.length > 0;
  }

  async delete(media: MediaForDeletion) {
    const pref = getSettings(this.db).deletePreference;
    const ordered = [...media.refs].sort((a, b) => Number(b.server_type === pref) - Number(a.server_type === pref));
    const errors: string[] = [];
    for (const ref of ordered) {
      const server = getServer(this.db, ref.server_id);
      if (!server) continue;
      try {
        await clientFor(server).deleteItem(ref.external_id);
      } catch (err) {
        errors.push(`${ref.server_name}: ${(err as Error).message}`);
        continue;
      }
      for (const other of media.refs.filter((r) => r.server_id !== ref.server_id)) {
        const s = getServer(this.db, other.server_id);
        if (s)
          await clientFor(s)
            .refreshLibrary(other.library_id)
            .catch((err) => this.log.warn({ server: s.name, err: (err as Error).message }, "library refresh failed"));
      }
      return `Supprimé via ${ref.server_name}`;
    }
    throw new Error(errors.join(" · ") || "Aucun serveur disponible");
  }
}

export function loadMediaForDeletion(db: DB, mediaId: number): MediaForDeletion | null {
  const media = db.prepare("SELECT id, kind, title, year, size_bytes FROM media_items WHERE id = ?").get(mediaId) as
    | Omit<MediaForDeletion, "refs">
    | undefined;
  if (!media) return null;
  const refs = db
    .prepare(
      `SELECT r.id, r.server_id, s.type AS server_type, s.name AS server_name, r.external_id, r.library_id
       FROM media_refs r JOIN servers s ON s.id = r.server_id WHERE r.media_id = ? AND s.enabled = 1`,
    )
    .all(mediaId) as MediaRef[];
  return { ...media, refs };
}

export class DeletionService {
  private providers: DeletionProvider[];

  constructor(
    private db: DB,
    private log: FastifyBaseLogger,
    private tracker: SessionTracker,
  ) {
    this.providers = [new MediaServerProvider(db, log)];
  }

  /**
   * Executes a proposal the admin approved. Eligibility is checked again right before deleting:
   * an item that was watched, excluded or is being played in the meantime is never deleted.
   */
  async approve(candidateId: number): Promise<{ ok: boolean; message: string }> {
    const db = this.db;
    const c = db.prepare("SELECT * FROM candidates WHERE id = ?").get(candidateId) as
      | { id: number; media_id: number; status: string }
      | undefined;
    if (!c) return { ok: false, message: "Proposition introuvable" };
    if (c.status !== "pending" && c.status !== "failed") return { ok: false, message: "Cette proposition n'est plus en attente" };

    const row = db.prepare("SELECT added_at, last_watched_at, excluded, removed_at FROM media_items WHERE id = ?").get(c.media_id) as
      | { added_at: number | null; last_watched_at: number | null; excluded: number; removed_at: number | null }
      | undefined;
    const now = Date.now();
    const dismiss = (why: string) => {
      db.prepare("UPDATE candidates SET status = 'dismissed', decided_at = ?, error = ? WHERE id = ?").run(now, why, c.id);
      return { ok: false, message: why };
    };
    if (!row || row.removed_at) return dismiss("Média introuvable sur les serveurs");
    const r = evaluate({ addedAt: row.added_at, lastWatchedAt: row.last_watched_at, excluded: !!row.excluded }, now, getSettings(db).thresholdDays);
    if (!r.eligible) return dismiss(row.excluded ? "Exclu de la surveillance" : "Visionné ou ajouté récemment, suppression annulée");

    const media = loadMediaForDeletion(db, c.media_id);
    if (!media) return dismiss("Média introuvable");
    if (media.refs.some((ref) => this.tracker.isPlaying(ref.server_id, ref.external_id)))
      return { ok: false, message: "Ce média est en cours de lecture, réessayez plus tard" };

    const claimed = db.prepare("UPDATE candidates SET status = 'deleting' WHERE id = ? AND status IN ('pending','failed')").run(c.id);
    if (claimed.changes === 0) return { ok: false, message: "Suppression déjà en cours" };

    const provider = this.providers.find((p) => p.canHandle(media));
    try {
      if (!provider) throw new Error("Aucun moyen de suppression disponible");
      const details = await provider.delete(media);
      db.transaction(() => {
        db.prepare("UPDATE candidates SET status = 'deleted', decided_at = ?, error = NULL WHERE id = ?").run(Date.now(), c.id);
        db.prepare("UPDATE media_items SET removed_at = ? WHERE id = ?").run(Date.now(), media.id);
        db.prepare("DELETE FROM media_refs WHERE media_id = ?").run(media.id);
        db.prepare(
          "INSERT INTO deletion_log (media_id, title, kind, year, size_bytes, deleted_at, details) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(media.id, media.title, media.kind, media.year, media.size_bytes, Date.now(), details);
      })();
      this.log.info({ media: media.title, details }, "media deleted");
      return { ok: true, message: details };
    } catch (err) {
      const message = (err as Error).message;
      db.prepare("UPDATE candidates SET status = 'failed', decided_at = ?, error = ? WHERE id = ?").run(Date.now(), message, c.id);
      this.log.error({ media: media.title, err: message }, "deletion failed");
      return { ok: false, message };
    }
  }

  async approveMany(ids: number[]) {
    const results: { id: number; ok: boolean; message: string; title?: string }[] = [];
    for (const id of ids) {
      const title = (
        this.db.prepare("SELECT m.title FROM candidates c JOIN media_items m ON m.id = c.media_id WHERE c.id = ?").get(id) as
          | { title: string }
          | undefined
      )?.title;
      results.push({ id, title, ...(await this.approve(id)) });
    }
    if (getSettings(this.db).notifyOnDeletion && results.length) {
      const ok = results.filter((r) => r.ok);
      const ko = results.filter((r) => !r.ok);
      await notify(this.db, this.log, {
        title: `${ok.length} média(s) supprimé(s)${ko.length ? `, ${ko.length} échec(s)` : ""}`,
        lines: [...ok.map((r) => `✓ ${r.title}`), ...ko.map((r) => `✗ ${r.title ?? r.id} : ${r.message}`)],
        level: ko.length ? "warning" : "success",
        path: "/deletions",
      });
    }
    return results;
  }
}
