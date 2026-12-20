import { httpJson, trimUrl, type Library, type LibraryItem, type LiveSession, type MediaServerClient, type WatchImport, type WatchMark } from "./types.js";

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

  private get<T>(path: string) {
    return httpJson<T>(`${this.base}${path}`, { headers: this.headers() });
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

  private async paged(pathAndQuery: string): Promise<any[]> {
    const items: any[] = [];
    for (let start = 0; ; start += PAGE) {
      const r = await this.get<any>(`${pathAndQuery}&StartIndex=${start}&Limit=${PAGE}`);
      const page: any[] = r.Items ?? [];
      items.push(...page);
      if (page.length < PAGE || items.length >= (r.TotalRecordCount ?? 0)) break;
    }
    return items;
  }

  async getItems(library: Library): Promise<LibraryItem[]> {
    const uid = await this.adminId();
    const type = library.kind === "movie" ? "Movie" : "Series";
    const raw = await this.paged(
      `/Users/${uid}/Items?ParentId=${library.id}&Recursive=true&IncludeItemTypes=${type}&Fields=DateCreated,ProviderIds,ProductionYear,MediaSources&EnableImages=false&EnableUserData=false`,
    );
    return raw.map((i) => {
      let size: number | null = null;
      for (const s of i.MediaSources ?? []) if (s.Size) size = (size ?? 0) + Number(s.Size);
      return {
        externalId: String(i.Id),
        kind: library.kind,
        title: i.Name,
        year: i.ProductionYear ?? null,
        addedAt: i.DateCreated ? Date.parse(i.DateCreated) : null,
        guids: normalizeJellyfinGuids(i.ProviderIds),
        sizeBytes: size,
        thumb: String(i.Id),
        lastViewedAt: null,
      } satisfies LibraryItem;
    });
  }

  /** Jellyfin has no global history API: read every user's played/resumable movies and episodes. */
  async getWatchData(): Promise<WatchImport> {
    const marks: WatchMark[] = [];
    for (const user of await this.users()) {
      for (const filter of ["IsPlayed", "IsResumable"]) {
        const items = await this.paged(
          `/Users/${user.Id}/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Filters=${filter}&Fields=SeriesId&EnableImages=false&EnableUserData=true`,
        );
        for (const i of items) {
          const last = i.UserData?.LastPlayedDate ? Date.parse(i.UserData.LastPlayedDate) : NaN;
          if (!Number.isFinite(last)) continue;
          const parent = i.Type === "Episode" ? i.SeriesId : i.Id;
          if (!parent) continue;
          marks.push({ userExternalId: String(user.Id), userName: user.Name, itemExternalId: String(parent), playedAt: last });
        }
      }
    }
    return { marks, plays: [] };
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
