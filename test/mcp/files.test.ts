// A05 MS21c — T-MCP-21 (§11 T6, D059): the MCP shell's file-system edge. `export` writes only
// `<dataDir>/exports/<basename>` (strict `.csv` / `.json` basename, the folder `0700`, files `0600`, no overwrite
// unless asked, links refused, `<file>.ATTRIBUTION.txt` beside a CSV with OpenStreetMap values and the share-alike
// warning, exactly the CLI's writeExport rule); `csv_import` reads the given path with the CLI's rules (an existing
// regular file of at most 50 MiB — the size checked on a sparse file — parsed as CSV only, dry run by default, no raw
// file content beyond the dry-run preview rows; imported values listed as untrusted).
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CSV_MAX_BYTES, FILE_TOO_LARGE_MESSAGE } from "../../src/domain/csv-import/index.js";
import { ODBL_STATEMENT, ODBL_WARNING } from "../../src/services/export/index.js";
import { McpHarness, seedPipeline, writeCsvList } from "../testkit/mcp.js";

const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});

const POSIX = process.platform !== "win32";
type Item = Record<string, unknown>;

async function seeded() {
  const h = new McpHarness();
  live.push(h);
  const ids = await h.seed(seedPipeline);
  await h.connect();
  return { h, ids, exports: path.join(h.dir, "exports") };
}

describe("MS21c T-MCP-21 export and csv_import paths (§11 T6)", () => {
  it("T-MCP-21 export: <dataDir>/exports/<filename> only, 0700 / 0600, no overwrite, attribution file + warning for OSM values", async () => {
    const { h, ids, exports } = await seeded();
    const r = await h.ok("export", { what: "prospects_csv", filename: "prospects.csv" });
    const file = path.join(exports, "prospects.csv");
    expect(r.data).toEqual({
      file,
      bytes: statSync(file).size,
      attributionFile: `${file}.ATTRIBUTION.txt`,
      warning: ODBL_WARNING,
    });
    expect(r.sc.warnings).toEqual([ODBL_WARNING]);
    expect((r.sc.attribution as Item[]).map((a) => a.licence)).toEqual(["ODbL-1.0"]);
    expect(readFileSync(file, "utf8")).toMatch(/^id,name,type,status/);
    expect(readFileSync(`${file}.ATTRIBUTION.txt`, "utf8")).toMatch(
      new RegExp(`^${ODBL_STATEMENT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    if (POSIX) {
      expect(statSync(exports).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    // an existing file is a conflict unless overwrite: true — and nothing is touched
    const before = readFileSync(file, "utf8");
    await h.seed((app) => app.pipeline.create({ name: "Added Later" }));
    const again = await h.call("export", { what: "prospects_csv", filename: "prospects.csv" });
    expect(again.error).toMatchObject({ kind: "conflict", exitCode: 1, fields: [{ path: "filename" }] });
    expect(readFileSync(file, "utf8")).toBe(before);
    const over = await h.ok("export", { what: "prospects_csv", filename: "prospects.csv", overwrite: true });
    expect(readFileSync(file, "utf8")).toContain("Added Later");
    expect(over.data.bytes).toBe(statSync(file).size);
    // excludeOsm: no OSM value in the file → no attribution file, no warning
    const clean = await h.ok("export", { what: "prospects_csv", filename: "clean.csv", excludeOsm: true });
    expect(clean.data).toMatchObject({ attributionFile: null, warning: null });
    expect(clean.sc.warnings).toEqual([]);
    // contacts.csv never needs the notice; bom is honoured
    const contacts = await h.ok("export", { what: "contacts_csv", filename: "contacts.csv", bom: true });
    expect(contacts.data.attributionFile).toBeNull();
    expect(readFileSync(path.join(exports, "contacts.csv"), "utf8").startsWith("\uFEFFid,prospect_id")).toBe(true);
    // JSON: the envelope carries the attribution itself; no attribution file, the warning still shown
    const all = await h.ok("export", { what: "all_json", filename: "all.json" });
    expect(all.data).toMatchObject({ attributionFile: null, warning: ODBL_WARNING });
    const env = JSON.parse(readFileSync(path.join(exports, "all.json"), "utf8")) as Item;
    expect(env).toMatchObject({ format: "customer-finder-export", version: 1 });
    const one = await h.ok("export", { what: "prospect_json", prospectId: ids.manual, filename: "one.json" });
    expect(one.data).toMatchObject({ warning: null });
    expect(
      (JSON.parse(readFileSync(path.join(exports, "one.json"), "utf8")) as { prospects: Item[] }).prospects[0]?.name,
    ).toBe("Manual Bakery");
    expect(
      (await h.call("export", { what: "prospect_json", prospectId: 9999, filename: "none.json" })).error,
    ).toMatchObject({
      kind: "not_found",
    });
    // the only files written are the ones asked for, all inside exports/
    expect(readdirSync(exports).sort()).toEqual(
      ["all.json", "clean.csv", "contacts.csv", "one.json", "prospects.csv", "prospects.csv.ATTRIBUTION.txt"].sort(),
    );
  });

  it("T-MCP-21 export refuses anything but a bare .csv / .json basename that matches what, and links in the way", async () => {
    const { h, exports } = await seeded();
    for (const filename of [
      "../escape.csv",
      "sub/dir.csv",
      "sub\\dir.csv",
      `${path.join(h.base, "abs.csv")}`,
      "C:\\abs.csv",
      "x.txt",
      "no-extension",
      ".csv",
      "space name.csv",
      "new\nline.csv",
      `${"a".repeat(101)}.csv`,
      "prospects.json",
    ]) {
      const r = await h.call("export", { what: "prospects_csv", filename });
      expect(r.isError, filename).toBe(true);
      expect(r.error, filename).toMatchObject({ kind: "validation", exitCode: 2 });
      expect((r.error.fields as Item[])[0]?.path, filename).toBe("filename");
    }
    for (const [args, field] of [
      [{ what: "all_json", filename: "all.csv" }, "filename"],
      [{ what: "prospect_json", filename: "p.json" }, "prospectId"],
      [{ what: "all_json", filename: "all.json", prospectId: 1 }, "prospectId"],
      [{ what: "all_json", filename: "all.json", bom: true }, "bom"],
      [{ what: "contacts_csv", filename: "c.csv", excludeOsm: true }, "excludeOsm"],
    ] as const) {
      const r = await h.call("export", args);
      expect(r.error, JSON.stringify(args)).toMatchObject({ kind: "validation" });
      expect(
        (r.error.fields as Item[]).map((f) => f.path),
        JSON.stringify(args),
      ).toContain(field);
    }
    expect(existsSync(path.join(h.base, "escape.csv"))).toBe(false);
    expect(existsSync(path.join(h.base, "abs.csv"))).toBe(false);
    if (!POSIX) return;
    // a symlink planted in the exports folder is never followed, not even with overwrite
    const outside = path.join(h.base, "outside.txt");
    writeFileSync(outside, "do not touch");
    mkdirSync(exports, { recursive: true });
    symlinkSync(outside, path.join(exports, "link.csv"));
    for (const overwrite of [false, true]) {
      const r = await h.call("export", { what: "prospects_csv", filename: "link.csv", overwrite });
      expect(r.error, String(overwrite)).toMatchObject({ kind: "conflict" });
    }
    expect(readFileSync(outside, "utf8")).toBe("do not touch");
    // an exports "folder" that is a link elsewhere is refused
    const h2 = new McpHarness();
    live.push(h2);
    await h2.seed(seedPipeline);
    await h2.connect();
    const elsewhere = path.join(h2.base, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(h2.dir, "exports"));
    expect((await h2.call("export", { what: "all_json", filename: "a.json" })).error).toMatchObject({
      kind: "conflict",
    });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("T-MCP-21 csv_import path rules: an existing regular file ≤ 50 MiB; dry run by default; no raw content past the preview", async () => {
    const { h } = await seeded();
    const missing = await h.call("csv_import", { path: path.join(h.base, "nope.csv") });
    expect(missing.error).toMatchObject({ kind: "validation", exitCode: 2, fields: [{ path: "path" }] });
    const dir = await h.call("csv_import", { path: h.base });
    expect(dir.error).toMatchObject({ kind: "validation", message: expect.stringMatching(/Not a regular file/) });
    // a sparse file one byte over 50 MiB: refused from its size, never read
    const big = path.join(h.base, "big.csv");
    const fd = openSync(big, "w");
    ftruncateSync(fd, CSV_MAX_BYTES + 1);
    closeSync(fd);
    for (const dryRun of [true, false]) {
      const r = await h.call("csv_import", { path: big, dryRun });
      expect(r.error).toMatchObject({
        kind: "validation",
        message: FILE_TOO_LARGE_MESSAGE,
        fields: [{ path: "path" }],
        details: { bytes: CSV_MAX_BYTES + 1, maxBytes: CSV_MAX_BYTES },
      });
    }
    // dry run by default: the first 20 rows only, nothing imported, imported values marked untrusted
    const file = writeCsvList(h.base, 25);
    const dry = await h.ok("csv_import", { path: path.relative(process.cwd(), file) });
    expect(dry.data.dryRun).toBe(true);
    const preview = dry.data.preview as { rows: string[][]; fileName: string; headers: string[] };
    expect(preview.rows).toHaveLength(20);
    expect(preview.fileName).toBe("list.csv");
    expect(JSON.stringify(dry.sc)).toContain('"CSV Org 20"');
    expect(JSON.stringify(dry.sc)).not.toMatch(/CSV Org 2[1-5]\b/);
    expect(dry.sc.untrusted).toEqual(
      expect.arrayContaining(["/preview/rows/*/*", "/preview/headers/*", "/preview/fileName"]),
    );
    expect(((await h.ok("app_status")).data.counts as Item).new).toBe(2);
    // the commit returns the operation report and ids, never file content
    const commit = await h.ok("csv_import", { path: file, dryRun: false });
    expect((commit.data.operation as { status: string }).status).toBe("succeeded");
    expect(JSON.stringify(commit.sc)).not.toContain("CSV Org");
    expect(((await h.ok("app_status")).data.counts as Item).new).toBe(27);
    // never a file outside what was given: no upload copy in the data directory's imports/
    expect(existsSync(path.join(h.dir, "imports")) ? readdirSync(path.join(h.dir, "imports")) : []).toEqual([]);
  });
});
