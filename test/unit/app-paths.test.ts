import { describe, expect, it } from "vitest";
import { dataPaths, resolveDataDir } from "../../src/app/paths.js";

describe("app/paths (spec §Data directory)", () => {
  it("honours CUSTOMER_FINDER_HOME on every platform", () => {
    expect(resolveDataDir({ env: { CUSTOMER_FINDER_HOME: "/srv/cf" }, platform: "linux", home: "/home/u" })).toBe(
      "/srv/cf",
    );
    expect(resolveDataDir({ env: { CUSTOMER_FINDER_HOME: "D:\\cf" }, platform: "win32", home: "C:\\Users\\u" })).toBe(
      "D:\\cf",
    );
  });

  it("uses XDG_DATA_HOME or ~/.local/share on Linux", () => {
    expect(resolveDataDir({ env: {}, platform: "linux", home: "/home/u" })).toBe(
      "/home/u/.local/share/customer-finder",
    );
    expect(resolveDataDir({ env: { XDG_DATA_HOME: "/x/data" }, platform: "linux", home: "/home/u" })).toBe(
      "/x/data/customer-finder",
    );
    expect(resolveDataDir({ env: { XDG_DATA_HOME: "rel" }, platform: "linux", home: "/home/u" })).toBe(
      "/home/u/.local/share/customer-finder",
    );
  });

  it("uses Application Support on macOS and %LOCALAPPDATA% (not roaming) on Windows", () => {
    expect(resolveDataDir({ env: {}, platform: "darwin", home: "/Users/u" })).toBe(
      "/Users/u/Library/Application Support/customer-finder",
    );
    expect(
      resolveDataDir({
        env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", APPDATA: "C:\\Users\\u\\AppData\\Roaming" },
        platform: "win32",
        home: "C:\\Users\\u",
      }),
    ).toBe("C:\\Users\\u\\AppData\\Local\\customer-finder");
  });

  it("lays out the data directory contents", () => {
    const p = dataPaths("/d", "linux");
    expect(p.database).toBe("/d/customer-finder.db");
    expect(p.reclassifyPending).toBe("/d/state/reclassify-pending.json");
    expect(p.instanceLock).toBe("/d/instance.lock");
  });
});
