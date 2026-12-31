export type ServerType = "plex" | "jellyfin";

export interface ServerRow {
  id: number;
  type: ServerType;
  name: string;
  url: string;
  token: string;
  enabled: number;
  libraries: string | null;
  last_sync_at: number | null;
  history_cursor: number | null;
}

export interface Library {
  id: string;
  name: string;
  kind: "movie" | "show";
}

export interface LibraryItem {
  externalId: string;
  kind: "movie" | "show";
  title: string;
  year: number | null;
  addedAt: number | null; // ms
  /** Normalised provider ids such as "imdb:tt0111161", "tmdb:278", "tvdb:81189". */
  guids: string[];
  sizeBytes: number | null;
  thumb: string | null;
  /** Latest play known directly from the item (Plex: owner account only). */
  lastViewedAt: number | null;
}

export interface WatchMark {
  userExternalId: string;
  userName: string;
  /** Movie id or show id on that server. */
  itemExternalId: string;
  playedAt: number; // ms
}

export interface ImportedPlay extends WatchMark {
  mediaType: "movie" | "episode";
  episodeExternalId: string | null;
  title: string;
  grandparentTitle: string | null;
  season: number | null;
  episode: number | null;
  year: number | null;
  thumb: string | null;
  device: string | null;
  player?: string | null;
  platform?: string | null;
  playMethod?: string | null;
  watchedMs?: number | null;
}

export interface LiveSession {
  sessionKey: string;
  userExternalId: string;
  userName: string;
  mediaType: "movie" | "episode";
  itemExternalId: string; // movie or episode id
  parentExternalId: string; // movie id or show id
  title: string;
  grandparentTitle: string | null;
  season: number | null;
  episode: number | null;
  year: number | null;
  thumb: string | null;
  player: string | null;
  device: string | null;
  platform: string | null;
  product: string | null;
  ip: string | null;
  playMethod: string | null;
  state: "playing" | "paused" | "buffering";
  durationMs: number | null;
  positionMs: number | null;
}

export interface WatchImport {
  marks: WatchMark[];
  plays: ImportedPlay[];
  /** New cursor to persist (Plex history), if any. */
  cursor?: number | null;
}

export type MediaKind = Library["kind"];

export interface IdentifyQuery {
  title: string;
  year: number | null;
  imdb: string | null;
  tmdb: string | null;
}

export interface IdentifyResult {
  title: string;
  year: number | null;
  overview: string | null;
  imageUrl: string | null;
  provider: string | null;
  /** As named by Jellyfin: { Tmdb: "18", Imdb: "tt0119116" }. Plex does not give them in its search results. */
  providerIds: Record<string, string>;
  /** Plex's own id of the item ("plex://movie/..."). */
  guid?: string | null;
}

export interface ItemDetails {
  item: LibraryItem;
  /** File of a movie, folder of a show. */
  path: string | null;
}

export interface DiagnosticLine {
  label: string;
  ok: boolean;
  detail: string;
}

/** Library scan of a server. Plex only tells whether one is running. */
export interface ScanTask {
  running: boolean;
  progress: number | null;
  lastEnd: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export interface MediaServerClient {
  diagnose(): Promise<DiagnosticLine[]>;
  readonly type: ServerType;
  testConnection(): Promise<{ name: string; version: string }>;
  getLibraries(): Promise<Library[]>;
  getItems(library: Library): Promise<LibraryItem[]>;
  /** Disk usage of each show of a library (show id -> bytes), summed from its episode files. */
  getShowSizes(library: Library): Promise<Map<string, number>>;
  getWatchData(cursor: number | null): Promise<WatchImport>;
  getSessions(): Promise<LiveSession[]>;
  /** Current state of one movie or show. */
  getItem(id: string, kind: MediaKind): Promise<ItemDetails>;
  /** Asks the server to search its metadata providers, like its own "Identify" / "Fix match" window. */
  searchMatches(id: string, kind: MediaKind, libraryId: string, query: IdentifyQuery): Promise<IdentifyResult[]>;
  /** Applies a search result on the server and returns the corrected item. Throws when it did not stick. */
  applyMatch(id: string, kind: MediaKind, result: IdentifyResult): Promise<LibraryItem>;
  deleteItem(externalId: string): Promise<void>;
  refreshLibrary(libraryId: string): Promise<void>;
  readonly scansPerLibrary?: boolean;
  scanTask(): Promise<ScanTask>;
  /** Asks the server to look for new and removed files in its libraries. */
  startScan(): Promise<void>;
  /** Returns an authenticated URL to fetch a poster. Only ever used server-side. */
  imageUrl(thumbOrId: string, height: number): string;
}

/**
 * Sums file sizes per show. A file holding several episodes is listed once per episode
 * by the servers, so each path is only counted once.
 */
export class ShowSizes {
  readonly totals = new Map<string, number>();
  private seen = new Set<string>();

  add(showId: string, file: string | null, size: unknown) {
    const bytes = Number(size);
    if (!(bytes > 0)) return;
    if (file) {
      const key = `${showId}|${file}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
    }
    this.totals.set(showId, (this.totals.get(showId) ?? 0) + bytes);
  }
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function httpJson<T>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new HttpError(res.status, `HTTP ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 200)}` : ""}`);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * Normalises a server address typed by the user: adds http:// when no scheme is given,
 * drops trailing slashes. Throws a readable error when it still is not a valid http(s) URL.
 */
export function normalizeServerUrl(input: string): string {
  let url = String(input ?? "").trim();
  if (!url) throw new Error("L'URL du serveur est requise");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`URL invalide : « ${input} ». Exemple : http://192.168.1.10:32400`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("L'URL doit commencer par http:// ou https://");
  if (!parsed.hostname) throw new Error(`URL invalide : « ${input} »`);
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

/** Lenient version used when building clients: never throws, keeps the old value if it cannot be fixed. */
export function trimUrl(url: string) {
  try {
    return normalizeServerUrl(url);
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}
