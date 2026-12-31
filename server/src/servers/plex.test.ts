import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { PlexClient } from "./plex.js";

const GB = 1e9;
let api: http.Server | undefined;
afterEach(() => void api?.close());

async function plexWith(routes: Record<string, any[]>) {
  api = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const Metadata = routes[url.pathname + (url.searchParams.get("type") ? `?type=${url.searchParams.get("type")}` : "")];
    if (!Metadata) return res.writeHead(500).end();
    res.end(JSON.stringify({ MediaContainer: { totalSize: Metadata.length, Metadata } }));
  });
  await new Promise<void>((r) => api!.listen(0, "127.0.0.1", r));
  return new PlexClient(`http://127.0.0.1:${(api.address() as AddressInfo).port}`, "t");
}

const movies = { id: "1", name: "Films", kind: "movie" as const };
const shows = { id: "2", name: "Séries", kind: "show" as const };
const movie = (ratingKey: string, deletedAt?: number) => ({ ratingKey, type: "movie", title: ratingKey, deletedAt });
const show = (ratingKey: string, deletedAt?: number) => ({ ratingKey, type: "show", title: ratingKey, deletedAt });
const episode = (id: string, grandparentRatingKey: string, deletedAt?: number) => ({ ratingKey: id, grandparentRatingKey, deletedAt, Media: [{ Part: [{ file: `/tv/${id}`, size: GB }] }] });
const ids = (items: { externalId: string }[]) => items.map((i) => i.externalId);

describe("entries Plex keeps in its trash", () => {
  it("leaves out a movie whose files are gone", async () => {
    const plex = await plexWith({ "/library/sections/1/all": [movie("here"), movie("gone", 5)] });
    expect(ids(await plex.getItems(movies))).toEqual(["here"]);
  });

  it("leaves out a show only when all its episodes are gone", async () => {
    const plex = await plexWith({
      "/library/sections/2/all": [show("10"), show("11", 5), show("12", 5), show("13", 5), show("14", 5)],
      "/library/metadata/11/allLeaves": [episode("a", "11", 5), episode("b", "11")],
      "/library/metadata/12/allLeaves": [episode("c", "12", 5), episode("d", "12", 5)],
      "/library/metadata/13/allLeaves": [],
      // 14: Plex answers with an error
    });
    expect(ids(await plex.getItems(shows))).toEqual(["10", "11", "13", "14"]);
  });

  it("does not count the trashed episodes in the size of a show", async () => {
    const plex = await plexWith({ "/library/sections/2/all?type=4": [episode("a", "11", 5), episode("b", "11")] });
    expect(await plex.getShowSizes(shows)).toEqual(new Map([["11", GB]]));
  });

  it("keeps a library that is entirely in the trash: the disk is not mounted", async () => {
    const plex = await plexWith({ "/library/sections/1/all": [movie("a", 5), movie("b", 5)], "/library/sections/2/all?type=4": [episode("a", "11", 5)] });
    expect(ids(await plex.getItems(movies))).toEqual(["a", "b"]);
    expect(await plex.getShowSizes(shows)).toEqual(new Map([["11", GB]]));
  });
});
