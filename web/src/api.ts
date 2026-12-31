export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (res.status === 401 && !path.startsWith("/auth/")) {
    window.dispatchEvent(new Event("mc:unauthorized"));
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Erreur ${res.status}`);
  return data as T;
}

const imageVersions = new Map<string, number>();

/** Posters are cached for a day: call this once a server has replaced one. */
export async function refreshImage(serverId: number, thumb: string) {
  const url = imageUrl(serverId, thumb);
  imageVersions.set(`${serverId}|${thumb}`, Date.now());
  if (url) await fetch(url, { cache: "reload", credentials: "same-origin" }).catch(() => {});
}

export function imageUrl(serverId: number | null | undefined, thumb: string | null | undefined, h = 300) {
  if (!serverId || !thumb) return null;
  const v = imageVersions.get(`${serverId}|${thumb}`);
  return `/api/image?server=${serverId}&thumb=${encodeURIComponent(thumb)}&h=${h}${v ? `&v=${v}` : ""}`;
}

export interface Ref {
  serverId: number;
  server: string;
  type: "plex" | "jellyfin";
  library: string;
  thumb: string | null;
}

/** Files of a Jellyfin entry that Jellyfin itself no longer finds on its disk. */
export interface MediaFiles {
  state: "missing" | "partial" | "empty" | "unverifiable";
  missing: number;
  total: number;
}

export interface FilesServer {
  id: number;
  name: string;
  missing: number;
  partial: number;
  empty: number;
  unverifiable: number;
}

/** A media server and the library scan last started from here. */
export interface ScanServer {
  id: number;
  name: string;
  type: "plex" | "jellyfin";
  scan: { state: "scanning" | "syncing" | "done" | "error"; progress: number | null; error: string | null } | null;
}

export interface Media {
  id: number;
  kind: "movie" | "show";
  title: string;
  year: number | null;
  added_at: number | null;
  last_watched_at: number | null;
  last_watched_by: string | null;
  size_bytes: number | null;
  excluded: boolean;
  exclude_reason: string | null;
  excluded_at: number | null;
  candidate_id: number | null;
  candidate_status: string | null;
  refs: Ref[];
  /** Set when the item is on Plex only or Jellyfin only, while both are configured. */
  only_on: "plex" | "jellyfin" | null;
  files: MediaFiles | null;
  daysInactive: number | null;
  daysLeft: number | null;
  referenceType: "added" | "watched" | null;
  detected_at?: number;
  decided_at?: number | null;
  keep_until?: number | null;
  error?: string | null;
}
