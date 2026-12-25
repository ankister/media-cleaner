import { HttpError, ShowSizes, httpJson, trimUrl, type DiagnosticLine, type IdentifyQuery, type IdentifyResult, type ImportedPlay, type Library, type LibraryItem, type LiveSession, type MediaServerClient, type ItemDetails, type MediaKind, type WatchImport, type WatchMark } from "./types.js";

const PAGE = 500;
const TICKS_PER_MS = 10_000;

export function normalizeJellyfinGuids(providerIds: Record<string, string> | undefined): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(providerIds ?? {})) {
    if (!v) continue;
    const key = k.toLowerCase();
    if (key === "imdb" || key === "tmdb" || key === "tvdb") out.push(`${key}:${v}`);
  }
  return out;
}

/** Jellyfin's "Scan media library" scheduled task. */
export interface ScanTask {
  running: boolean;
  progress: number | null;
  lastEnd: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export class JellyfinClient implements MediaServerClient {
  readonly type = "jellyfin" as const;
  private base: string;
  private adminUserId: string | null = null;

  constructor(
    url: string,
    private apiKey: string,
  ) {
    this.base = trimUrl(url);
  }

  private headers() {
    return {
      Accept: "application/json",
      "X-Emby-Token": this.apiKey,
      Authorization: `MediaBrowser Client="Media Cleaner", Device="Server", DeviceId="media-cleaner", Version="1.0", Token="${this.apiKey}"`,
    };
  }

  private get<T>(path: string, timeoutMs?: number) {
    return httpJson<T>(`${this.base}${path}`, { headers: this.headers(), timeoutMs });
  }

  async testConnection() {
    const r = await this.get<any>("/System/Info");
    return { name: r.ServerName ?? "Jellyfin", version: r.Version ?? "?" };
  }

  private async users(): Promise<any[]> {
    return this.get<any[]>("/Users");
  }

  /** Library listing goes through an administrator's view, which works on every Jellyfin version. */
  private async adminId() {
    if (this.adminUserId) return this.adminUserId;
    const users = await this.users();
    const admin = users.find((u) => u.Policy?.IsAdministrator) ?? users[0];
    if (!admin) throw new Error("Aucun utilisateur Jellyfin trouvé");
    this.adminUserId = admin.Id as string;
    return this.adminUserId;
  }

  async getLibraries(): Promise<Library[]> {
    const folders = await this.get<any[]>("/Library/VirtualFolders");
    return folders
      .filter((f) => f.CollectionType === "movies" || f.CollectionType === "tvshows")
      .map((f) => ({ id: String(f.ItemId), name: f.Name, kind: f.CollectionType === "movies" ? "movie" : "show" }));
  }

  private async paged(pathAndQuery: string, timeoutMs?: number): Promise<any[]> {
    const items: any[] = [];
    for (let start = 0; ; start += PAGE) {
      const r = await this.get<any>(`${pathAndQuery}&StartIndex=${start}&Limit=${PAGE}`, timeoutMs);
      const page: any[] = r.Items ?? [];
      items.push(...page);
      if (page.length < PAGE || (typeof r.TotalRecordCount === "number" && r.TotalRecordCount > 0 && items.length >= r.TotalRecordCount)) break;
    }
    return items;
  }

  async getItems(library: Library): Promise<LibraryItem[]> {
    const uid = await this.adminId();
    const type = library.kind === "movie" ? "Movie" : "Series";
    const raw = await this.paged(
      `/Users/${uid}/Items?ParentId=${library.id}&Recursive=true&IncludeItemTypes=${type}&Fields=DateCreated,ProviderIds,ProductionYear,MediaSources&EnableImages=false&EnableUserData=false`,
    );
    return raw.map((i) => this.toItem(i, library.kind));
  }

  private toItem(i: any, kind: Library["kind"]): LibraryItem {
    let size: number | null = null;
    for (const s of i.MediaSources ?? []) if (s.Size) size = (size ?? 0) + Number(s.Size);
    return {
      externalId: String(i.Id),
      kind,
      title: i.Name,
      year: i.ProductionYear ?? null,
      addedAt: i.DateCreated ? Date.parse(i.DateCreated) : null,
      guids: normalizeJellyfinGuids(i.ProviderIds),
      sizeBytes: size,
      thumb: String(i.Id),
      lastViewedAt: null,
    };
  }

  async getItem(id: string, kind: MediaKind): Promise<ItemDetails> {
    const uid = await this.adminId();
    const r = await this.get<any>(`/Users/${uid}/Items?Ids=${encodeURIComponent(id)}&Fields=DateCreated,ProviderIds,ProductionYear,MediaSources,Path&EnableImages=false&EnableUserData=false`);
    const raw = r.Items?.[0];
    if (!raw) throw new Error("Média introuvable sur Jellyfin");
    return { item: this.toItem(raw, kind), path: raw.Path ?? raw.MediaSources?.[0]?.Path ?? null };
  }

  private post<T>(path: string, body: unknown, timeoutMs: number) {
    return httpJson<T>(`${this.base}${path}`, {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs,
    });
  }

  /** Same search as Jellyfin's own "Identify" window: Jellyfin queries its metadata providers. */
  async searchMatches(id: string, kind: MediaKind, _libraryId: string, query: IdentifyQuery): Promise<IdentifyResult[]> {
    const ProviderIds: Record<string, string> = {};
    if (query.imdb) ProviderIds.Imdb = query.imdb;
    if (query.tmdb) ProviderIds.Tmdb = query.tmdb;
    const rows = await this.post<any[]>(`/Items/RemoteSearch/${kind === "movie" ? "Movie" : "Series"}`, { ItemId: id, SearchInfo: { Name: query.title, Year: query.year, ProviderIds } }, 60_000);
    return (rows ?? []).map((r) => ({
      title: r.Name ?? "?",
      // TMDB only gives the first air date of a show.
      year: r.ProductionYear ?? (r.PremiereDate ? new Date(r.PremiereDate).getUTCFullYear() : null),
      overview: r.Overview ?? null,
      imageUrl: r.ImageUrl ?? null,
      provider: r.SearchProviderName ?? null,
      providerIds: r.ProviderIds ?? {},
    }));
  }

  /** Applies a search result: Jellyfin replaces the ids, then the metadata and images. Answers once done. */
  async applyMatch(id: string, kind: MediaKind, r: IdentifyResult): Promise<LibraryItem> {
    const wanted = normalizeJellyfinGuids(r.providerIds);
    if (!wanted.length) throw new Error("Ce résultat n'a pas d'identifiant IMDb, TMDB ou TVDB");
    await this.post(
      `/Items/RemoteSearch/Apply/${encodeURIComponent(id)}?replaceAllImages=true`,
      { Name: r.title, ProductionYear: r.year, ImageUrl: r.imageUrl, SearchProviderName: r.provider, Overview: r.overview, ProviderIds: r.providerIds },
      300_000, // a show is refreshed with all its episodes
    );
    const { item } = await this.getItem(id, kind);
    if (!item.guids.some((g) => wanted.includes(g))) throw new Error("Jellyfin a répondu, mais n'a pas conservé la nouvelle identification");
    return item;
  }

  /** Folders of each library (library id -> paths), as Jellyfin sees them. */
  async libraryFolders(): Promise<Map<string, string[]>> {
    const folders = await this.get<any[]>("/Library/VirtualFolders");
    return new Map(folders.map((f) => [String(f.ItemId), (f.Locations ?? []) as string[]]));
  }

  /** File of each movie, folder of each show. */
  async itemPaths(ids: string[]): Promise<Map<string, string>> {
    const uid = await this.adminId();
    const out = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
      const r = await this.get<any>(`/Users/${uid}/Items?Ids=${ids.slice(i, i + 100).join(",")}&Fields=Path&EnableImages=false&EnableUserData=false`);
      for (const it of r.Items ?? []) if (it.Path) out.set(String(it.Id), it.Path);
    }
    return out;
  }

  /** Files of a show. Episodes that are only announced ("missing episodes") have no path. */
  async episodePaths(showId: string): Promise<string[]> {
    const uid = await this.adminId();
    const episodes = await this.paged(`/Users/${uid}/Items?ParentId=${encodeURIComponent(showId)}&Recursive=true&IncludeItemTypes=Episode&Fields=Path&EnableImages=false&EnableUserData=false`);
    return episodes.filter((e) => e.Path && e.LocationType !== "Virtual").map((e) => e.Path as string);
  }

  /** Has Jellyfin look at its own disk: Media Cleaner has no access to the files. */
  async pathExists(path: string): Promise<boolean> {
    try {
      await this.post("/Environment/ValidatePath", { Path: path, ValidateWritable: false }, 60_000);
      return true;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return false;
      throw err;
    }
  }

  async folderHasContent(path: string): Promise<boolean> {
    try {
      const r = await this.get<any[]>(`/Environment/DirectoryContents?path=${encodeURIComponent(path)}&includeFiles=true&includeDirectories=true`, 60_000);
      return r.length > 0;
    } catch (err) {
      // Jellyfin answers 500 when it cannot read the folder.
      if (err instanceof HttpError && err.status >= 500) return false;
      throw err;
    }
  }

  async scanTask(): Promise<ScanTask> {
    const t = (await this.get<any[]>("/ScheduledTasks")).find((x) => x.Key === "RefreshLibrary");
    if (!t) throw new Error("Tâche d'analyse introuvable sur Jellyfin");
    const last = t.LastExecutionResult;
    return {
      running: t.State !== "Idle",
      progress: t.CurrentProgressPercentage ?? null,
      lastEnd: last?.EndTimeUtc ?? null,
      lastStatus: last?.Status ?? null,
      lastError: last?.ErrorMessage ?? null,
    };
  }

  async startScan() {
    await httpJson(`${this.base}/Library/Refresh`, { method: "POST", headers: this.headers() });
  }

  async getShowSizes(library: Library): Promise<Map<string, number>> {
    const uid = await this.adminId();
    const episodes = await this.paged(
      `/Users/${uid}/Items?ParentId=${library.id}&Recursive=true&IncludeItemTypes=Episode&Fields=SeriesId,MediaSources&EnableImages=false&EnableUserData=false`,
      120_000,
    );
    const sizes = new ShowSizes();
    for (const e of episodes) {
      if (!e.SeriesId) continue;
      for (const s of e.MediaSources ?? []) sizes.add(String(e.SeriesId), s.Path ?? null, s.Size);
    }
    return sizes.totals;
  }

  /**
   * Jellyfin keeps no play history of its own. Two sources are combined:
   * - every user's played / in-progress movies and episodes (LastPlayedDate): the latest play of each item;
   * - the "Playback Reporting" plugin, when installed: every play since the plugin was installed.
   * `cursor` is the DateCreated (ms) of the latest plugin row already imported.
   */
  async getWatchData(cursor: number | null = null): Promise<WatchImport> {
    const users = await this.users();
    const userNames = new Map(users.map((u) => [String(u.Id), String(u.Name)]));
    const userPlays: ImportedPlay[] = [];
    for (const user of users) {
      for (const filter of ["IsPlayed", "IsResumable"]) {
        const items = await this.paged(
          `/Users/${user.Id}/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Filters=${filter}&Fields=SeriesId,ProductionYear&EnableImages=false&EnableUserData=true`,
        );
        for (const i of items) {
          const last = i.UserData?.LastPlayedDate ? Date.parse(i.UserData.LastPlayedDate) : NaN;
          if (!Number.isFinite(last)) continue;
          const play = this.toPlay(i, String(user.Id), user.Name, last);
          if (play) userPlays.push(play);
        }
      }
    }

    let reported: ImportedPlay[] = [];
    let newCursor = cursor;
    let firstReported = Infinity;
    try {
      const r = await this.playbackReporting(cursor);
      reported = r.plays;
      newCursor = r.cursor ?? cursor;
      firstReported = r.firstAt ?? Infinity;
    } catch (err) {
      if (!(err instanceof HttpError && (err.status === 404 || err.status === 400))) throw err;
      // Plugin not installed: per-user data only.
    }

    // The plugin only knows plays since it was installed: keep older "last played" dates from user data.
    const plays = [...reported, ...userPlays.filter((p) => p.playedAt < firstReported - 60_000)];
    for (const p of plays) if (!p.userName) p.userName = userNames.get(p.userExternalId) ?? p.userExternalId;
    // Watch marks (used by the cleanup rules) always include every user's LastPlayedDate, even when
    // the plugin rows are used for the history: it is the most reliable "last watched" date.
    const marks: WatchMark[] = [...reported, ...userPlays].map(({ userExternalId, userName, itemExternalId, playedAt }) => ({
      userExternalId,
      userName: userName || userNames.get(userExternalId) || userExternalId,
      itemExternalId,
      playedAt,
    }));
    return { marks, plays, cursor: newCursor };
  }

  private toPlay(i: any, userId: string, userName: string, playedAt: number): ImportedPlay | null {
    const isEpisode = i.Type === "Episode";
    const parent = isEpisode ? i.SeriesId : i.Id;
    if (!parent) return null;
    return {
      userExternalId: userId,
      userName,
      itemExternalId: String(parent),
      playedAt,
      mediaType: isEpisode ? "episode" : "movie",
      episodeExternalId: isEpisode ? String(i.Id) : null,
      title: i.Name ?? "?",
      grandparentTitle: isEpisode ? (i.SeriesName ?? null) : null,
      season: isEpisode ? (i.ParentIndexNumber ?? null) : null,
      episode: isEpisode ? (i.IndexNumber ?? null) : null,
      year: i.ProductionYear ?? null,
      thumb: String(parent),
      device: null,
    };
  }

  /** Reads the Playback Reporting plugin database. Throws HttpError 404 when the plugin is missing. */
  private query(sql: string) {
    return httpJson<any>(`${this.base}/user_usage_stats/submit_custom_query`, {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ CustomQueryString: sql, ReplaceUserId: false }),
      timeoutMs: 120_000,
    });
  }

  private async playbackReporting(cursor: number | null): Promise<{ plays: ImportedPlay[]; cursor: number | null; firstAt: number | null }> {
    const first = await this.query("SELECT MIN(DateCreated) FROM PlaybackActivity WHERE ItemType IN ('Movie', 'Episode')");
    const firstRaw = first?.results?.[0]?.[0];
    const firstAt = firstRaw ? parsePluginDate(String(firstRaw)) : NaN;
    const since = cursor ? `AND DateCreated > '${formatPluginDate(cursor)}'` : "";
    const res = await this.query(
      `SELECT DateCreated, UserId, ItemId, ItemType, ItemName, PlaybackMethod, ClientName, DeviceName, PlayDuration FROM PlaybackActivity WHERE ItemType IN ('Movie', 'Episode') ${since} ORDER BY DateCreated`,
    );
    const columns: string[] = res?.colums ?? res?.columns ?? []; // the plugin really spells it "colums"
    const rows: any[][] = res?.results ?? [];
    if (!columns.length) {
      if (typeof res?.message === "string" && res.message && !/executed/i.test(res.message)) throw new Error(`Playback Reporting : ${res.message}`);
      return { plays: [], cursor, firstAt: Number.isFinite(firstAt) ? firstAt : null };
    }
    const col = (name: string) => columns.findIndex((c) => c.toLowerCase() === name.toLowerCase());
    const idx = {
      date: col("DateCreated"), user: col("UserId"), item: col("ItemId"), type: col("ItemType"), name: col("ItemName"),
      method: col("PlaybackMethod"), client: col("ClientName"), device: col("DeviceName"), duration: col("PlayDuration"),
    };

    // Resolve episodes to their series (and get clean titles) through the library.
    const ids = [...new Set(rows.map((r) => String(r[idx.item])))];
    const details = new Map<string, any>();
    const uid = await this.adminId();
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const r = await this.get<any>(`/Users/${uid}/Items?Ids=${chunk.join(",")}&Fields=SeriesId,ProductionYear&EnableImages=false&EnableUserData=false`);
      for (const it of r.Items ?? []) details.set(String(it.Id), it);
    }

    const plays: ImportedPlay[] = [];
    let max = cursor ?? 0;
    for (const r of rows) {
      const playedAt = parsePluginDate(String(r[idx.date]));
      if (!Number.isFinite(playedAt)) continue;
      max = Math.max(max, playedAt);
      const itemId = String(r[idx.item]);
      const d = details.get(itemId);
      const isEpisode = String(r[idx.type]) === "Episode";
      const parsed = parseItemName(String(r[idx.name] ?? ""), isEpisode);
      const base: ImportedPlay = d
        ? this.toPlay(d, String(r[idx.user]), "", playedAt)!
        : {
            userExternalId: String(r[idx.user]),
            userName: "",
            // Deleted item: the series is unknown, keep the episode id so the play still shows in the history.
            itemExternalId: itemId,
            playedAt,
            mediaType: isEpisode ? "episode" : "movie",
            episodeExternalId: isEpisode ? itemId : null,
            title: parsed.title,
            grandparentTitle: parsed.series,
            season: parsed.season,
            episode: parsed.episode,
            year: null,
            thumb: null,
            device: null,
          };
      if (!base) continue;
      const method = String(r[idx.method] ?? "");
      plays.push({
        ...base,
        device: r[idx.device] ? String(r[idx.device]) : null,
        player: r[idx.device] ? String(r[idx.device]) : null,
        platform: r[idx.client] ? String(r[idx.client]) : null,
        playMethod: /transcode/i.test(method) ? "transcode" : /directstream/i.test(method) ? "direct stream" : method ? "direct play" : null,
        watchedMs: Number(r[idx.duration]) > 0 ? Number(r[idx.duration]) * 1000 : null,
      });
    }
    return { plays, cursor: max || null, firstAt: Number.isFinite(firstAt) ? firstAt : null };
  }

  async getSessions(): Promise<LiveSession[]> {
    const sessions = await this.get<any[]>("/Sessions?ActiveWithinSeconds=960");
    const out: LiveSession[] = [];
    for (const s of sessions) {
      const it = s.NowPlayingItem;
      if (!it || (it.Type !== "Movie" && it.Type !== "Episode")) continue;
      const pm = s.PlayState?.PlayMethod;
      out.push({
        sessionKey: String(s.Id),
        userExternalId: String(s.UserId ?? "unknown"),
        userName: s.UserName ?? "Inconnu",
        mediaType: it.Type === "Movie" ? "movie" : "episode",
        itemExternalId: String(it.Id),
        parentExternalId: String(it.Type === "Episode" ? (it.SeriesId ?? it.Id) : it.Id),
        title: it.Name,
        grandparentTitle: it.SeriesName ?? null,
        season: it.ParentIndexNumber ?? null,
        episode: it.IndexNumber ?? null,
        year: it.ProductionYear ?? null,
        thumb: String(it.Type === "Episode" ? (it.SeriesId ?? it.Id) : it.Id),
        player: s.DeviceName ?? null,
        device: s.DeviceName ?? null,
        platform: s.Client ?? null,
        product: s.Client ?? null,
        ip: s.RemoteEndPoint ?? null,
        playMethod: pm === "Transcode" ? "transcode" : pm === "DirectStream" ? "direct stream" : pm ? "direct play" : null,
        state: s.PlayState?.IsPaused ? "paused" : "playing",
        durationMs: it.RunTimeTicks ? Math.round(it.RunTimeTicks / TICKS_PER_MS) : null,
        positionMs: s.PlayState?.PositionTicks ? Math.round(s.PlayState.PositionTicks / TICKS_PER_MS) : null,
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
    let users: any[] = [];
    await step("Utilisateurs", async () => {
      users = await this.users();
      return `${users.length} utilisateur(s) : ${users.map((u) => u.Name).join(", ")}`;
    });
    for (const u of users) {
      await step(`Lectures connues de ${u.Name}`, async () => {
        const played = await this.get<any>(`/Users/${u.Id}/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Filters=IsPlayed&Limit=1&EnableImages=false&EnableUserData=true&SortBy=DatePlayed&SortOrder=Descending`);
        const last = played.Items?.[0]?.UserData?.LastPlayedDate;
        return `${played.TotalRecordCount ?? 0} film(s)/épisode(s) marqués vus${last ? `, dernière lecture le ${new Date(last).toLocaleString("fr-FR")}` : ""}`;
      });
    }
    await step("Plugin Playback Reporting", async () => {
      try {
        const r = await this.query("SELECT COUNT(*), MIN(DateCreated) FROM PlaybackActivity WHERE ItemType IN ('Movie', 'Episode')");
        const [count, first] = r?.results?.[0] ?? [0, null];
        return `installé : ${count} lecture(s) enregistrée(s)${first ? ` depuis le ${new Date(parsePluginDate(String(first))).toLocaleDateString("fr-FR")}` : ""}`;
      } catch (err) {
        if (err instanceof HttpError && (err.status === 404 || err.status === 400)) return "non installé : seule la dernière lecture de chaque média est disponible";
        throw err;
      }
    });
    return out;
  }

  async deleteItem(externalId: string) {
    await httpJson(`${this.base}/Items/${encodeURIComponent(externalId)}`, { method: "DELETE", headers: this.headers() });
  }

  async refreshLibrary(libraryId: string) {
    await httpJson(`${this.base}/Items/${encodeURIComponent(libraryId)}/Refresh?Recursive=true`, {
      method: "POST",
      headers: this.headers(),
    });
  }

  imageUrl(itemId: string, height: number) {
    return `${this.base}/Items/${encodeURIComponent(itemId)}/Images/Primary?maxHeight=${height}&quality=85&api_key=${encodeURIComponent(this.apiKey)}`;
  }
}

/** The plugin stores "2024-05-01 20:31:12.1234567" in the server's local time. */
export function parsePluginDate(value: string): number {
  const m = value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  return m ? new Date(`${m[1]}T${m[2]}`).getTime() : NaN;
}

export function formatPluginDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.9999999`;
}

/** "Kaamelott - s01e03 - Le Duel" -> series, season, episode, title. */
export function parseItemName(name: string, isEpisode: boolean) {
  const m = isEpisode ? name.match(/^(.*) - s(\d+)e(\d+) - (.*)$/i) : null;
  if (m) return { series: m[1], season: Number(m[2]), episode: Number(m[3]), title: m[4] };
  return { series: null, season: null, episode: null, title: name || "?" };
}
