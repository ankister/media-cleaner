import { describe, expect, it } from "vitest";
import { formatPluginDate, parseItemName, parsePluginDate } from "./jellyfin.js";

describe("Playback Reporting helpers", () => {
  it("parses episode names", () => {
    expect(parseItemName("Kaamelott - s01e03 - Le Duel", true)).toEqual({ series: "Kaamelott", season: 1, episode: 3, title: "Le Duel" });
    expect(parseItemName("Interstellar", false)).toEqual({ series: null, season: null, episode: null, title: "Interstellar" });
  });
  it("round-trips plugin dates in local time", () => {
    const ms = new Date(2025, 4, 1, 20, 31, 12).getTime();
    expect(parsePluginDate("2025-05-01 20:31:12.1234567")).toBe(ms);
    expect(formatPluginDate(ms).startsWith("2025-05-01 20:31:12")).toBe(true);
    expect(Number.isNaN(parsePluginDate("n/a"))).toBe(true);
  });
});
