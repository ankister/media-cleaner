import { describe, expect, it } from "vitest";
import { normalizeServerUrl } from "./types.js";
import { openDb } from "../db.js";

describe("normalizeServerUrl", () => {
  it("adds http:// when the scheme is missing", () => {
    expect(normalizeServerUrl("192.168.1.55:32400")).toBe("http://192.168.1.55:32400");
    expect(normalizeServerUrl("  bretzel:8096/ ")).toBe("http://bretzel:8096");
  });
  it("keeps https and a base path, drops trailing slashes", () => {
    expect(normalizeServerUrl("https://jf.example.com/jellyfin//")).toBe("https://jf.example.com/jellyfin");
  });
  it("rejects garbage and other schemes", () => {
    expect(() => normalizeServerUrl("")).toThrow();
    expect(() => normalizeServerUrl("http://")).toThrow();
    expect(() => normalizeServerUrl("ftp://nas")).toThrow();
  });
});

describe("migration", () => {
  it("fixes URLs stored without a scheme", () => {
    // Migration v2 runs on a fresh db too; check its SQL against a row inserted as v0.1 would have.
    const db = openDb(":memory:");
    db.prepare("INSERT INTO servers (type, name, url, token, created_at) VALUES ('plex', 'P', '192.168.1.55:32400/', 't', 0)").run();
    db.exec(`UPDATE servers SET url = 'http://' || TRIM(url) WHERE TRIM(url) NOT LIKE 'http://%' AND TRIM(url) NOT LIKE 'https://%';
             UPDATE servers SET url = RTRIM(TRIM(url), '/');`);
    expect((db.prepare("SELECT url FROM servers").get() as any).url).toBe("http://192.168.1.55:32400");
  });
});
