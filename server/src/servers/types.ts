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

export interface MediaServerClient {
  readonly type: ServerType;
  testConnection(): Promise<{ name: string; version: string }>;
  getLibraries(): Promise<Library[]>;
  getItems(library: Library): Promise<LibraryItem[]>;
  getWatchData(cursor: number | null): Promise<WatchImport>;
  getSessions(): Promise<LiveSession[]>;
  deleteItem(externalId: string): Promise<void>;
  refreshLibrary(libraryId: string): Promise<void>;
  /** Returns an authenticated URL to fetch a poster. Only ever used server-side. */
  imageUrl(thumbOrId: string, height: number): string;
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

export function trimUrl(url: string) {
  return url.trim().replace(/\/+$/, "");
}
