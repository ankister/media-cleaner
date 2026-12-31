import { ShowSizes, httpJson, trimUrl, type DiagnosticLine, type IdentifyQuery, type IdentifyResult, type ImportedPlay, type Library, type LibraryItem, type LiveSession, type MediaServerClient, type ScanTask, type ItemDetails, type MediaKind, type WatchImport, type WatchMark } from "./types.js";

const PAGE = 500;

function idFromKey(key?: string): string | null {
  if (!key) return null;
  const m = key.match(/\/library\/metadata\/(\d+)/);
  return m ? m[1] : null;
}

export function normalizePlexGuid(id: string): string | null {
  // New agents: "imdb://tt0111161", "tmdb://278", "tvdb://81189"
  let m = id.match(/^(imdb|tmdb|tvdb):\/\/(.+)$/);
  if (m) return `${m[1]}:${m[2]}`;
  // Legacy agents: "com.plexapp.agents.imdb://tt0111161?lang=en", "com.plexapp.agents.thetvdb://81189?lang=en"
  m = id.match(/^com\.plexapp\.agents\.(imdb|themoviedb|thetvdb):\/\/([^?/]+)/);
  if (m) return `${{ imdb: "imdb", themoviedb: "tmdb", thetvdb: "tvdb" }[m[1]]}:${m[2]}`;
  return null;
}

/** A boolean, or "0" / "1" depending on the version. */
const isRefreshing = (section: any) => section.refreshing === true || Number(section.refreshing) === 1;

export class PlexClient implements MediaServerClient {
  readonly type = "plex" as const;
  readonly scansPerLibrary = true;
  private base: string;
  private accounts: Map<string, string> | null = null;

  constructor(
    url: string,
    private token: string,
    private matchWaitMs = 45_000,
  ) {
    this.base = trimUrl(url);
  }

  private headers(extra: Record<string, string> = {}) {
    return {
      Accept: "application/json",
      "X-Plex-Token": this.token,
      "X-Plex-Client-Identifier": "media-cleaner",
      "X-Plex-Product": "Media Cleaner",
      ...extra,
    };
  }

  private get<T>(path: string, extra?: Record<string, string>, timeoutMs?: number) {
    return httpJson<T>(`${this.base}${path}`, { headers: this.headers(extra), timeoutMs });
  }

  async testConnection() {
    const r = await this.get<any>("/");
    // "/" only needs to be reachable; check the token on a protected endpoint too.
    await this.get<any>("/library/sections");
    return { name: r.MediaContainer?.friendlyName ?? "Plex", version: r.MediaContainer?.version ?? "?" };
  }

  /** Movie and show libraries, as Plex describes them. */
  private async sections(): Promise<any[]> {
    const r = await this.get<any>("/library/sections");
    return (r.MediaContainer?.Directory ?? []).filter((d: any) => d.type === "movie" || d.type === "show");
  }

  async getLibraries(): Promise<Library[]> {
    return (await this.sections()).map((d: any) => ({ id: String(d.key), name: d.title, kind: d.type }));
  }

  async getItems(library: Library): Promise<LibraryItem[]> {
    const items: LibraryItem[] = [];
    const trashed = new Set<string>();
    for (let start = 0; ; start += PAGE) {
      const r = await this.get<any>(`/library/sections/${library.id}/all?includeGuids=1`, {
        "X-Plex-Container-Start": String(start),
        "X-Plex-Container-Size": String(PAGE),
      });
      const meta: any[] = r.MediaContainer?.Metadata ?? [];
      for (const m of meta) {
        if (m.type !== "movie" && m.type !== "show") continue;
        items.push(this.toItem(m));
        if (await this.isTrashed(m)) trashed.add(String(m.ratingKey));
      }
      // totalSize is not always present: only stop on a short page or when the known total is reached.
      const total = r.MediaContainer?.totalSize;
      if (meta.length < PAGE || (typeof total === "number" && start + PAGE >= total)) break;
    }
    // Everything gone at once is a disk that is not mounted, not a clean-up: keep what is known.
    return trashed.size === items.length ? items : items.filter((i) => !trashed.has(i.externalId));
  }

  /**
   * Unless told to empty its trash after each scan, Plex keeps the entries whose files are gone and marks
   * them with `deletedAt`. A movie has it once all its versions are gone, but a show as soon as one
   * episode is: only its episodes tell whether the whole show is gone.
   */
  private async isTrashed(m: any): Promise<boolean> {
    if (!m.deletedAt) return false;
    if (m.type === "movie") return true;
    try {
      const r = await this.get<any>(`/library/metadata/${encodeURIComponent(m.ratingKey)}/allLeaves`, undefined, 120_000);
      const episodes: any[] = r.MediaContainer?.Metadata ?? [];
      return episodes.length > 0 && episodes.every((e) => e.deletedAt);
    } catch {
      return false; // unsure: keep the show
    }
  }

  private toItem(m: any): LibraryItem {
    const guids = new Set<string>();
    for (const g of m.Guid ?? []) {
      const n = normalizePlexGuid(g.id);
      if (n) guids.add(n);
    }
    if (m.guid) {
      const n = normalizePlexGuid(m.guid);
      if (n) guids.add(n);
    }
    let size: number | null = null;
    for (const media of m.Media ?? []) for (const p of media.Part ?? []) if (p.size) size = (size ?? 0) + Number(p.size);
    return {
      externalId: String(m.ratingKey),
      kind: m.type,
      title: m.title,
      year: m.year ?? null,
      addedAt: m.addedAt ? m.addedAt * 1000 : null,
      guids: [...guids],
      sizeBytes: size,
      thumb: m.thumb ?? null,
      lastViewedAt: m.lastViewedAt ? m.lastViewedAt * 1000 : null,
    };
  }

  private async metadata(id: string): Promise<any> {
    const r = await this.get<any>(`/library/metadata/${encodeURIComponent(id)}?includeGuids=1`);
    const m = r.MediaContainer?.Metadata?.[0];
    if (!m) throw new Error("Média introuvable sur Plex");
    return m;
  }

  async getItem(id: string): Promise<ItemDetails> {
    const m = await this.metadata(id);
    return { item: this.toItem(m), path: m.Media?.[0]?.Part?.[0]?.file ?? m.Location?.[0]?.path ?? null };
  }

  /** Same search as Plex's own "Fix match" window, which accepts "imdb-tt…" and "tmdb-…" as a title. */
  async searchMatches(id: string, _kind: MediaKind, libraryId: string, query: IdentifyQuery): Promise<IdentifyResult[]> {
    const sections = await this.get<any>("/library/sections");
    const section = (sections.MediaContainer?.Directory ?? []).find((d: any) => String(d.key) === libraryId);
    const byId = query.imdb ? `imdb-${query.imdb}` : query.tmdb ? `tmdb-${query.tmdb}` : null;
    const params = new URLSearchParams({ manual: "1", title: byId ?? query.title, year: byId || !query.year ? "" : String(query.year) });
    if (section?.agent) params.set("agent", section.agent);
    if (section?.language) params.set("language", section.language);
    const r = await this.get<any>(`/library/metadata/${encodeURIComponent(id)}/matches?${params}`, undefined, 60_000);
    return (r.MediaContainer?.SearchResult ?? [])
      .filter((x: any) => x.guid)
      .map((x: any) => ({
        title: x.name ?? "?",
        year: Number(x.year) || null,
        overview: x.summary ?? null,
        imageUrl: /^https?:/.test(x.thumb ?? "") ? x.thumb : null,
        provider: null,
        providerIds: {},
        guid: String(x.guid),
      }));
  }

  /** Plex may answer before it has downloaded the new metadata: wait until the external ids have changed. */
  async applyMatch(id: string, _kind: MediaKind, r: IdentifyResult): Promise<LibraryItem> {
    if (!r.guid) throw new Error("Ce résultat n'a pas d'identifiant Plex");
    const bare = (guid: unknown) => String(guid ?? "").split("?")[0];
    const ids = (m: any) => this.toItem(m).guids.sort().join();
    const before = await this.metadata(id);
    const params = new URLSearchParams({ guid: r.guid, name: r.title });
    await httpJson(`${this.base}/library/metadata/${encodeURIComponent(id)}/match?${params}`, { method: "PUT", headers: this.headers(), timeoutMs: 120_000 });
    const same = bare(before.guid) === bare(r.guid);
    const deadline = Date.now() + this.matchWaitMs;
    for (;;) {
      const m = await this.metadata(id);
      const matched = bare(m.guid) === bare(r.guid);
      if (matched && (same || (ids(m) && ids(m) !== ids(before)))) return this.toItem(m);
      if (Date.now() >= deadline) {
        if (!matched) throw new Error("Plex a répondu, mais n'a pas conservé la nouvelle identification");
        throw new Error("Plex télécharge encore les informations de ce média. L'association se fera à la prochaine synchronisation");
      }
      await new Promise((res) => setTimeout(res, Math.min(1000, this.matchWaitMs)));
    }
  }

  async getShowSizes(library: Library): Promise<Map<string, number>> {
    const sizes = new ShowSizes();
    const present = new ShowSizes(); // without the episodes in the trash
    for (let start = 0; ; start += PAGE) {
      // type=4: episodes
      const r = await this.get<any>(
        `/library/sections/${library.id}/all?type=4`,
        { "X-Plex-Container-Start": String(start), "X-Plex-Container-Size": String(PAGE) },
        120_000,
      );
      const meta: any[] = r.MediaContainer?.Metadata ?? [];
      for (const e of meta) {
        const show = e.grandparentRatingKey ? String(e.grandparentRatingKey) : idFromKey(e.grandparentKey);
        if (!show) continue;
        for (const media of e.Media ?? []) for (const p of media.Part ?? []) {
          sizes.add(show, p.file ?? null, p.size);
          if (!e.deletedAt) present.add(show, p.file ?? null, p.size);
        }
      }
      const total = r.MediaContainer?.totalSize;
      if (meta.length < PAGE || (typeof total === "number" && start + PAGE >= total)) break;
    }
    // As in getItems: everything in the trash means an unmounted disk.
    return present.totals.size ? present.totals : sizes.totals;
  }

  private async getAccounts() {
    if (this.accounts) return this.accounts;
    const r = await this.get<any>("/accounts");
    this.accounts = new Map((r.MediaContainer?.Account ?? []).map((a: any) => [String(a.id), a.name || `Compte ${a.id}`]));
    return this.accounts;
  }

  /** Imports play history for every account (incremental through `cursor`, a viewedAt in seconds). */
  async getWatchData(cursor: number | null): Promise<WatchImport> {
    const accounts = await this.getAccounts().catch(() => new Map<string, string>());
    const plays: ImportedPlay[] = [];
    let maxViewed = cursor ?? 0;
    const filter = cursor ? `&viewedAt>=${cursor}` : "";
    for (let start = 0; ; start += PAGE) {
      const r = await this.get<any>(`/status/sessions/history/all?sort=viewedAt:desc${filter}`, {
        "X-Plex-Container-Start": String(start),
        "X-Plex-Container-Size": String(PAGE),
      });
      const meta: any[] = r.MediaContainer?.Metadata ?? [];
      for (const h of meta) {
        if (h.type !== "movie" && h.type !== "episode") continue;
        const ownId = h.ratingKey ? String(h.ratingKey) : idFromKey(h.key);
        const parent = h.type === "movie" ? ownId : idFromKey(h.grandparentKey);
        if (!parent || !h.viewedAt) continue;
        maxViewed = Math.max(maxViewed, h.viewedAt);
        const uid = String(h.accountID ?? "unknown");
        plays.push({
          userExternalId: uid,
          userName: accounts.get(uid) ?? `Compte ${uid}`,
          itemExternalId: parent,
          playedAt: h.viewedAt * 1000,
          mediaType: h.type,
          episodeExternalId: h.type === "episode" ? ownId : null,
          title: h.title,
          grandparentTitle: h.grandparentTitle ?? null,
          season: h.parentIndex ?? null,
          episode: h.index ?? null,
          year: h.year ?? (h.originallyAvailableAt ? Number(String(h.originallyAvailableAt).slice(0, 4)) : null),
          thumb: h.grandparentThumb ?? h.thumb ?? null,
          device: h.deviceID ? String(h.deviceID) : null,
        });
      }
      // totalSize is not always present: only stop on a short page or when the known total is reached.
      const total = r.MediaContainer?.totalSize;
      if (meta.length < PAGE || (typeof total === "number" && start + PAGE >= total)) break;
    }
    const marks: WatchMark[] = plays.map(({ userExternalId, userName, itemExternalId, playedAt }) => ({
      userExternalId,
      userName,
      itemExternalId,
      playedAt,
    }));
    return { marks, plays, cursor: maxViewed || null };
  }

  async getSessions(): Promise<LiveSession[]> {
    const r = await this.get<any>("/status/sessions");
    const out: LiveSession[] = [];
    for (const m of r.MediaContainer?.Metadata ?? []) {
      if (m.type !== "movie" && m.type !== "episode") continue;
      const ts = m.TranscodeSession;
      const playMethod = ts
        ? ts.videoDecision === "transcode" || ts.audioDecision === "transcode"
          ? "transcode"
          : "direct stream"
        : "direct play";
      const state = m.Player?.state === "paused" ? "paused" : m.Player?.state === "buffering" ? "buffering" : "playing";
      out.push({
        sessionKey: String(m.Session?.id ?? m.sessionKey),
        userExternalId: String(m.User?.id ?? "unknown"),
        userName: m.User?.title ?? "Inconnu",
        mediaType: m.type,
        itemExternalId: String(m.ratingKey),
        parentExternalId: m.type === "movie" ? String(m.ratingKey) : String(m.grandparentRatingKey ?? idFromKey(m.grandparentKey)),
        title: m.title,
        grandparentTitle: m.grandparentTitle ?? null,
        season: m.parentIndex ?? null,
        episode: m.index ?? null,
        year: m.year ?? null,
        thumb: m.type === "episode" ? (m.grandparentThumb ?? m.thumb ?? null) : (m.thumb ?? null),
        player: m.Player?.title ?? null,
        device: m.Player?.device ?? null,
        platform: m.Player?.platform ?? null,
        product: m.Player?.product ?? null,
        ip: m.Player?.remotePublicAddress || m.Player?.address || null,
        playMethod,
        state,
        durationMs: m.duration ?? null,
        positionMs: m.viewOffset ?? null,
      });
    }
    return out;
  }

  async diagnose(): Promise<DiagnosticLine[]> {
    const out: DiagnosticLine[] = [];
    const step = async (label: string, fn: () => Promise<string>) => {
      try {
        out.push({ label, ok: true, detail: await fn() });
      } catch (err) {
        out.push({ label, ok: false, detail: (err as Error).message });
      }
    };
    await step("Connexion", async () => {
      const i = await this.testConnection();
      return `${i.name}, version ${i.version}`;
    });
    await step("Bibliothèques de films et séries", async () => {
      const libs = await this.getLibraries();
      return libs.length ? libs.map((l) => l.name).join(", ") : "aucune";
    });
    await step("Comptes Plex visibles", async () => {
      const r = await this.get<any>("/accounts");
      const a = r.MediaContainer?.Account ?? [];
      return `${a.length} compte(s)${a.length <= 1 ? " : si vous partagez le serveur, le token n'est peut-être pas celui du propriétaire" : ""}`;
    });
    await step("Historique Plex (tous comptes)", async () => {
      const r = await this.get<any>("/status/sessions/history/all?sort=viewedAt:desc", { "X-Plex-Container-Start": "0", "X-Plex-Container-Size": "1" });
      const total = r.MediaContainer?.totalSize ?? r.MediaContainer?.size ?? 0;
      const last = r.MediaContainer?.Metadata?.[0];
      return `${total} lecture(s) au total (films, épisodes et musique)${last?.viewedAt ? `, la plus récente le ${new Date(last.viewedAt * 1000).toLocaleString("fr-FR")}` : ""}`;
    });
    return out;
  }

  async deleteItem(externalId: string) {
    await httpJson(`${this.base}/library/metadata/${encodeURIComponent(externalId)}`, { method: "DELETE", headers: this.headers() });
  }

  async refreshLibrary(libraryId: string) {
    await this.get(`/library/sections/${encodeURIComponent(libraryId)}/refresh`);
  }

  async scanTask(): Promise<ScanTask> {
    const running = (await this.sections()).some(isRefreshing);
    return { running, progress: null, lastEnd: null, lastStatus: null, lastError: null };
  }

  async startScan() {
    for (const s of await this.sections()) if (!isRefreshing(s)) await this.refreshLibrary(String(s.key));
  }

  imageUrl(thumb: string, height: number) {
    const width = Math.round((height * 2) / 3);
    return `${this.base}/photo/:/transcode?width=${width}&height=${height}&minSize=1&upscale=1&url=${encodeURIComponent(thumb)}&X-Plex-Token=${encodeURIComponent(this.token)}`;
  }
}
