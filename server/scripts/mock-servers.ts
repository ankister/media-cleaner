/**
 * Fake Plex (port 32401) and Jellyfin (port 8097) servers sharing the same media,
 * for local development and end-to-end checks. Run: npx tsx scripts/mock-servers.ts
 */
import http from "node:http";

const DAY = 86400_000;
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const sec = (ms: number) => Math.floor(ms / 1000);

// Shared catalogue: [title, year, kind, imdb, addedDaysAgo, plexLastViewDaysAgo|null, jellyfinLastPlayedDaysAgo|null]
const catalogue: [string, number, "movie" | "show", string, number, number | null, number | null][] = [
  ["Le Fabuleux Destin d'Amélie Poulain", 2001, "movie", "tt0211915", 900, 20, null],
  ["Interstellar", 2014, "movie", "tt0816692", 800, null, 500],
  ["Oublié depuis longtemps", 2010, "movie", "tt0000001", 700, null, null],
  ["Récent mais jamais vu", 2024, "movie", "tt0000002", 30, null, null],
  ["Vu sur Jellyfin il y a 2 mois", 2019, "movie", "tt0000003", 1000, 600, 60],
  ["Kaamelott", 2005, "show", "tt0441007", 1200, null, 400],
  ["Série du moment", 2025, "show", "tt0000004", 900, 3, null],
  ["Uniquement sur Plex", 2018, "movie", "tt0000005", 200, null, null],
  ["Uniquement sur Jellyfin", 2021, "show", "tt0000006", 150, null, null],
  ["Le Cinquième Élément", 1997, "movie", "tt0119116", 420, 40, null],
  ["Le Prestige", 2006, "movie", "tt0482571", 500, null, 25],
  ["Film effacé du disque", 2020, "movie", "tt0000007", 300, null, null],
  ["Série effacée du disque", 2024, "show", "tt0000008", 280, null, null],
  ["Série sans épisode", 2022, "show", "tt0000009", 260, null, null],
  ["Série incomplète", 2023, "show", "tt0000010", 240, null, null],
];

// Same file as the last entry, but Jellyfin took it for another film until "Identify" is used.
const misidentified = new Map([[9, { Name: "Le Cinquième Pouvoir", ProductionYear: 2013, ProviderIds: { Imdb: "tt1837703", Tmdb: "162903" } as Record<string, string> }]]);
// The other way round: Plex took the last entry for another film.
const plexMatches = [
  { guid: "plex://movie/prestige", name: "Le Prestige", year: 2006, score: 100, imdb: "tt0482571", summary: "À Londres, deux magiciens rivaux cherchent à percer les secrets l'un de l'autre." },
  { guid: "plex://movie/illusionniste", name: "L'Illusionniste", year: 2006, score: 82, imdb: "tt0443543", summary: "À Vienne, un magicien retrouve la femme qu'il aimait enfant." },
];
let plexMatch = plexMatches[1];
const remoteResults = [
  { Name: "Le Cinquième Élément", ProductionYear: 1997, ProviderIds: { Tmdb: "18", Imdb: "tt0119116" }, Overview: "Au XXIIIe siècle, un chauffeur de taxi new-yorkais se retrouve chargé de protéger une jeune femme dont dépend la survie de l'humanité." },
  { Name: "Le Cinquième Pouvoir", ProductionYear: 2013, ProviderIds: { Tmdb: "162903", Imdb: "tt1837703" }, Overview: "Les débuts de WikiLeaks et la relation entre ses deux fondateurs." },
].map((r) => ({ ...r, SearchProviderName: "TheMovieDb", ImageUrl: null }));

const deleted = { plex: new Set<string>(), jellyfin: new Set<string>() };
const plexId = (i: number) => String(1000 + i);
const jfId = (i: number) => `a${String(i).padStart(31, "0")}`;
// The last two entries exist on a single server, to exercise the "present on one server only" check.
deleted.jellyfin.add(jfId(7));
deleted.plex.add(plexId(8));

// Jellyfin-only entries whose files are (partly) gone. A library scan drops the first two, as Jellyfin does.
const GONE = { movie: 11, show: 12, empty: 13, partial: 14 };
for (const i of Object.values(GONE)) deleted.plex.add(plexId(i));
const jfPath = (i: number) => (catalogue[i][2] === "movie" ? `/films/${catalogue[i][0]} (${catalogue[i][1]})/${catalogue[i][0]} (${catalogue[i][1]}).mkv` : `/tv/${catalogue[i][0]}`);
const goneFiles = new Set([jfPath(GONE.movie), jfPath(GONE.show), ...Array.from({ length: 9 }, (_, n) => `${jfPath(GONE.show)}/${n}.mkv`), `${jfPath(GONE.partial)}/2.mkv`, `${jfPath(GONE.partial)}/5.mkv`]);
const unmounted = process.env.MOCK_UNMOUNTED === "1"; // the library folders look empty
const scan = { startedAt: 0, lastEnd: iso(now - DAY) };
const SCAN_MS = Number(process.env.MOCK_SCAN_MS ?? 8000);
function scanTask() {
  const elapsed = Date.now() - scan.startedAt;
  if (scan.startedAt && elapsed >= SCAN_MS) {
    Object.assign(scan, { startedAt: 0, lastEnd: iso(Date.now()) });
    if (!unmounted) for (const i of [GONE.movie, GONE.show]) deleted.jellyfin.add(jfId(i));
  }
  const running = scan.startedAt > 0;
  return {
    Id: "scan", Key: "RefreshLibrary", Name: "Scan Media Library", State: running ? "Running" : "Idle",
    CurrentProgressPercentage: running ? (elapsed / SCAN_MS) * 100 : undefined, LastExecutionResult: { EndTimeUtc: scan.lastEnd, Status: "Completed" },
  };
}

const plexScans = new Map<string, number>();
const plexScanning = (key: string) => Date.now() - (plexScans.get(key) ?? 0) < SCAN_MS;

/** 10 episodes per show; the last two share one file, which must be counted once. */
function episodes(gone: Set<string>, showId: (i: number) => string) {
  return catalogue.flatMap((c, i) =>
    c[2] !== "show" || gone.has(showId(i))
      ? []
      : Array.from({ length: 10 }, (_, n) => ({ id: `${showId(i)}-e${n}`, show: showId(i), file: `/tv/${c[0]}/${Math.min(n, 8)}.mkv`, size: i * 1e9 })),
  );
}

function send(res: http.ServerResponse, code: number, body?: unknown) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

const plexIdentity = (i: number) => (i === 10 ? { title: plexMatch.name, year: plexMatch.year, guid: plexMatch.guid, Guid: [{ id: `imdb://${plexMatch.imdb}` }] } : {});

const plex = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  const token = req.headers["x-plex-token"] ?? url.searchParams.get("X-Plex-Token");
  if (url.pathname !== "/" && token !== "plex-token") return send(res, 401, { error: "unauthorized" });
  const p = url.pathname;
  if (p === "/") return send(res, 200, { MediaContainer: { friendlyName: "Plex Mock", version: "1.41.0" } });
  if (p === "/library/sections")
    return send(res, 200, {
      MediaContainer: {
        Directory: [
          { key: "1", type: "movie", title: "Films", refreshing: plexScanning("1") },
          { key: "2", type: "show", title: "Séries", refreshing: plexScanning("2") },
          { key: "3", type: "artist", title: "Musique" },
        ],
      },
    });
  const m = p.match(/^\/library\/sections\/(\d)\/all$/);
  if (m && url.searchParams.get("type") === "4") {
    const Metadata = episodes(deleted.plex, plexId).map((e) => ({
      type: "episode", ratingKey: e.id, grandparentRatingKey: e.show, title: e.id, Media: [{ Part: [{ file: e.file, size: e.size }] }],
    }));
    return send(res, 200, { MediaContainer: { size: Metadata.length, totalSize: Metadata.length, Metadata } });
  }
  if (m) {
    const kind = m[1] === "1" ? "movie" : "show";
    const Metadata = catalogue
      .map((c, i) => ({ c, i }))
      .filter(({ c, i }) => c[2] === kind && !deleted.plex.has(plexId(i)))
      .map(({ c, i }) => ({
        ratingKey: plexId(i),
        type: kind,
        title: c[0],
        year: c[1],
        addedAt: sec(now - c[4] * DAY),
        lastViewedAt: c[5] !== null ? sec(now - c[5] * DAY) : undefined,
        thumb: `/library/metadata/${plexId(i)}/thumb/1`,
        Guid: [{ id: `imdb://${c[3]}` }],
        Media: kind === "movie" ? [{ Part: [{ size: 4_500_000_000 + i * 1e8 }] }] : undefined,
        ...plexIdentity(i),
      }));
    return send(res, 200, { MediaContainer: { size: Metadata.length, totalSize: Metadata.length, Metadata } });
  }
  if (p === "/accounts") return send(res, 200, { MediaContainer: { Account: [{ id: 1, name: "antoine" }, { id: 2, name: "invité" }] } });
  if (p === "/status/sessions/history/all")
    return send(res, 200, {
      MediaContainer: {
        size: 1,
        Metadata: [
          { type: "episode", ratingKey: "5001", grandparentKey: `/library/metadata/${plexId(6)}`, title: "Pilote", grandparentTitle: "Série du moment", parentIndex: 1, index: 1, viewedAt: sec(now - 3 * DAY), accountID: 2 },
          { type: "track", ratingKey: "9", viewedAt: sec(now - DAY), accountID: 1 },
        ],
      },
    });
  if (p === "/status/sessions")
    return send(res, 200, {
      MediaContainer: {
        Metadata: [
          {
            type: "movie", sessionKey: "7", ratingKey: plexId(0), title: catalogue[0][0], year: 2001, duration: 7_200_000, viewOffset: 1_800_000,
            thumb: `/library/metadata/${plexId(0)}/thumb/1`, User: { id: "1", title: "antoine" },
            Player: { title: "Salon", platform: "Android TV", product: "Plex for Android (TV)", state: "playing", address: "192.168.1.20" }, Session: { id: "abc" },
          },
          { type: "track", sessionKey: "8", title: "Chanson", User: { id: "1", title: "antoine" }, Player: { state: "playing" } },
        ],
      },
    });
  if (p === `/library/metadata/${plexId(10)}/matches`) return send(res, 200, { MediaContainer: { SearchResult: plexMatches } });
  if (p === `/library/metadata/${plexId(10)}/match` && req.method === "PUT") {
    plexMatch = plexMatches.find((m) => m.guid === url.searchParams.get("guid")) ?? plexMatch;
    console.log(`[plex] match -> ${plexMatch.name}`);
    return send(res, 200);
  }
  const d = p.match(/^\/library\/metadata\/(\d+)$/);
  if (d && req.method === "GET") {
    const i = Number(d[1]) - 1000;
    const c = catalogue[i];
    if (!c) return send(res, 404, { error: "not found" });
    return send(res, 200, {
      MediaContainer: {
        Metadata: [{ ratingKey: d[1], type: c[2], title: c[0], year: c[1], addedAt: sec(now - c[4] * DAY), Guid: [{ id: `imdb://${c[3]}` }], Media: [{ Part: [{ file: `/films/${c[0]} (${c[1]})/${c[0]} (${c[1]}).mkv`, size: 4_500_000_000 + i * 1e8 }] }], ...plexIdentity(i) }],
      },
    });
  }
  if (d && req.method === "DELETE") {
    deleted.plex.add(d[1]);
    console.log(`[plex] DELETE ${d[1]}`);
    return send(res, 200);
  }
  if (/^\/library\/sections\/\d\/refresh$/.test(p)) {
    plexScans.set(p.split("/")[3], Date.now());
    console.log(`[plex] refresh ${p}`);
    return send(res, 200);
  }
  send(res, 404, { error: "not found" });
});

const jellyfin = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  const token = req.headers["x-emby-token"] ?? url.searchParams.get("api_key");
  if (token !== "jf-key") return send(res, 401, { error: "unauthorized" });
  const p = url.pathname;
  const users = [
    { Id: "u1", Name: "Antoine", Policy: { IsAdministrator: true } },
    { Id: "u2", Name: "Camille", Policy: { IsAdministrator: false } },
  ];
  if (p === "/System/Info") return send(res, 200, { ServerName: "Jellyfin Mock", Version: "10.10.7" });
  if (p === "/Users") return send(res, 200, users);
  if (p === "/Library/VirtualFolders")
    return send(res, 200, [
      { Name: "Films", ItemId: "libmovies", CollectionType: "movies", Locations: ["/films"] },
      { Name: "Séries", ItemId: "libshows", CollectionType: "tvshows", Locations: ["/tv"] },
      { Name: "Musique", ItemId: "libmusic", CollectionType: "music" },
    ]);
  const items = p.match(/^\/Users\/(u\d)\/Items$/);
  if (items && !url.searchParams.get("Ids")) {
    const filters = url.searchParams.get("Filters");
    if (filters) {
      if (filters !== "IsPlayed" || items[1] !== "u2") return send(res, 200, { Items: [], TotalRecordCount: 0 });
      const Items = catalogue
        .map((c, i) => ({ c, i }))
        .filter(({ c, i }) => c[6] !== null && !deleted.jellyfin.has(jfId(i)))
        .map(({ c, i }) =>
          c[2] === "movie"
            ? { Id: jfId(i), Type: "Movie", Name: c[0], ProductionYear: c[1], UserData: { LastPlayedDate: iso(now - c[6]! * DAY), Played: true } }
            : { Id: `ep${i}`, Type: "Episode", Name: "Épisode", SeriesName: c[0], ParentIndexNumber: 1, IndexNumber: 2, SeriesId: jfId(i), UserData: { LastPlayedDate: iso(now - c[6]! * DAY), Played: true } },
        );
      return send(res, 200, { Items, TotalRecordCount: Items.length });
    }
    if (url.searchParams.get("IncludeItemTypes") === "Episode") {
      const parent = url.searchParams.get("ParentId")!;
      const all = episodes(deleted.jellyfin, jfId)
        .filter((e) => e.show !== jfId(GONE.empty) && (parent === "libshows" || parent === e.show))
        .map((e) => ({ Id: e.id, Type: "Episode", SeriesId: e.show, Path: e.file, LocationType: "FileSystem", MediaSources: [{ Path: e.file, Size: e.size }] }));
      const start = Number(url.searchParams.get("StartIndex") ?? 0);
      return send(res, 200, { Items: all.slice(start, start + Number(url.searchParams.get("Limit") ?? 500)), TotalRecordCount: all.length });
    }
    const kind = url.searchParams.get("IncludeItemTypes") === "Movie" ? "movie" : "show";
    const Items = catalogue
      .map((c, i) => ({ c, i }))
      .filter(({ c, i }) => c[2] === kind && !deleted.jellyfin.has(jfId(i)))
      .map(({ c, i }) => ({
        Id: jfId(i),
        Name: c[0],
        ProductionYear: c[1],
        DateCreated: iso(now - (c[4] - 2) * DAY),
        ProviderIds: { Imdb: c[3] },
        MediaSources: kind === "movie" ? [{ Size: 4_500_000_000 + i * 1e8 }] : undefined,
      }));
    for (const it of Items) Object.assign(it, misidentified.get(Number(it.Id.slice(1))));
    return send(res, 200, { Items, TotalRecordCount: Items.length });
  }
  if (p === "/Environment/ValidatePath" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => send(res, goneFiles.has(JSON.parse(body).Path) ? 404 : 204));
    return;
  }
  if (p === "/Environment/DirectoryContents") return send(res, 200, unmounted ? [] : [{ Name: "x", Path: `${url.searchParams.get("path")}/x`, Type: "Directory" }]);
  if (p === "/ScheduledTasks") return send(res, 200, [scanTask()]);
  if (p === "/Library/Refresh" && req.method === "POST") {
    scan.startedAt = Date.now();
    console.log("[jellyfin] library scan");
    return send(res, 204);
  }
  if (p === "/Sessions")
    return send(res, 200, [
      {
        Id: "s1", UserId: "u2", UserName: "Camille", Client: "Jellyfin Web", DeviceName: "Firefox", RemoteEndPoint: "10.0.0.5",
        NowPlayingItem: { Id: "ep5", Type: "Episode", Name: "Le Duel", SeriesName: "Kaamelott", SeriesId: jfId(5), ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 3_600_000_000 * 1.3 },
        PlayState: { PositionTicks: 1_200_000_000, IsPaused: false, PlayMethod: "Transcode" },
      },
      { Id: "s2", UserName: "Idle" },
    ]);
  const d = p.match(/^\/Items\/([^/]+)$/);
  if (d && req.method === "DELETE") {
    deleted.jellyfin.add(d[1]);
    console.log(`[jellyfin] DELETE ${d[1]}`);
    return send(res, 204);
  }
  if (/^\/Items\/[^/]+\/Refresh$/.test(p)) {
    console.log(`[jellyfin] refresh ${p}`);
    return send(res, 204);
  }
  if (/^\/Items\/RemoteSearch\/(Movie|Series)$/.test(p) && req.method === "POST") {
    req.resume();
    return send(res, 200, remoteResults);
  }
  const apply = p.match(/^\/Items\/RemoteSearch\/Apply\/a(\d+)$/);
  if (apply && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { Name, ProductionYear, ProviderIds } = JSON.parse(body);
      misidentified.set(Number(apply[1]), { Name, ProductionYear, ProviderIds });
      console.log(`[jellyfin] identify ${apply[1]} -> ${Name}`);
      send(res, 204);
    });
    return;
  }
  // Playback Reporting plugin (disable with MOCK_NO_PLAYBACK_REPORTING=1)
  if (p === "/user_usage_stats/submit_custom_query" && req.method === "POST" && !process.env.MOCK_NO_PLAYBACK_REPORTING) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const q: string = JSON.parse(body).CustomQueryString;
      const fmt = (ms: number) => { const d = new Date(ms); const z = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.1234567`; };
      const rows = [
        [fmt(now - 700 * DAY), "u2", jfId(1), "Movie", "Interstellar", "DirectPlay", "Jellyfin Web", "Firefox", "9840"],
        [fmt(now - 500 * DAY), "u1", "ep5", "Episode", "Kaamelott - s01e01 - Heat", "Transcode", "Jellyfin Android", "Pixel 8", "400"],
        [fmt(now - 450 * DAY), "u2", "deleted-ep", "Episode", "Série supprimée - s02e04 - Fin", "DirectStream", "Infuse", "Apple TV", "1500"],
      ];
      if (/COUNT\(\*\)/.test(q)) return send(res, 200, { colums: ["COUNT(*)", "MIN(DateCreated)"], results: [[String(rows.length), rows[0][0]]], message: "" });
      if (/MIN\(DateCreated\)/.test(q)) return send(res, 200, { colums: ["MIN(DateCreated)"], results: [[rows[0][0]]], message: "" });
      const m = q.match(/DateCreated > '([^']+)'/);
      const out = m ? rows.filter((r) => r[0] > m[1]) : rows;
      send(res, 200, { colums: ["DateCreated", "UserId", "ItemId", "ItemType", "ItemName", "PlaybackMethod", "ClientName", "DeviceName", "PlayDuration"], results: out, message: "" });
    });
    return;
  }
  if (/^\/Users\/u1\/Items$/.test(p) && url.searchParams.get("Ids")) {
    const ids = url.searchParams.get("Ids")!.split(",");
    const Items = ids.flatMap((id) => {
      if (id === "ep5") return [{ Id: "ep5", Type: "Episode", Name: "Heat", SeriesName: "Kaamelott", SeriesId: jfId(5), ParentIndexNumber: 1, IndexNumber: 1 }];
      const i = catalogue.findIndex((_, k) => jfId(k) === id);
      return i >= 0 ? [{ Id: id, Type: "Movie", Name: catalogue[i][0], ProductionYear: catalogue[i][1], DateCreated: iso(now - (catalogue[i][4] - 2) * DAY), ProviderIds: { Imdb: catalogue[i][3] }, Path: jfPath(i), MediaSources: [{ Size: 4_500_000_000 + i * 1e8 }], ...misidentified.get(i) }] : [];
    });
    return send(res, 200, { Items, TotalRecordCount: Items.length });
  }
  if (/^\/Items\/[^/]+\/Images\/Primary$/.test(p)) {
    res.writeHead(404);
    return res.end();
  }
  send(res, 404, { error: "not found" });
});

plex.listen(32401, () => console.log("Plex mock on :32401 (token: plex-token)"));
jellyfin.listen(8097, () => console.log("Jellyfin mock on :8097 (api key: jf-key)"));
