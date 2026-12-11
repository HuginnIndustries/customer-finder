// MS20 exit gate (part a): the OSM offline extract importer (spec-M43) in a worker thread and the region import of
// the datasets service (spec-M48, SM7) — T-OSM-01, T-OSM-02, T-OSM-03, T-OSM-05, T-OSM-06, T-OSM-07, T-OSM-08, and
// T-SRC-06 / T-CONT-19 re-run with the PBF imported for real. Downloads use the real Downloader: MockAgent on
// download.geofabrik.de, or a 127.0.0.1 stub as a class-2 loopback endpoint (T-OSM-01). No public network.
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { HttpDownloader } from "../../src/adapters/download/index.js";
import { UNSUPPORTED_PBF_MESSAGE, WorkerPbfImporter } from "../../src/adapters/osm-extract/index.js";
import { isServiceError } from "../../src/domain/model/index.js";
import { OSM_IMPORT_REFERENCE } from "../../src/domain/osm/index.js";
import type { PbfImporter } from "../../src/ports/sources.js";
import { DatasetsService } from "../../src/services/datasets/index.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import { serveDatasets } from "../testkit/dataset-fixtures.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { FakePageFetcher } from "../testkit/fake-page-fetcher.js";
import { FakeResolver } from "../testkit/fake-resolver.js";
import { MockFileHost, startLoopback } from "../testkit/mock-file-host.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";
import { testWorkerHost } from "../testkit/worker-host.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "cf-osm-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const OSM_DIR = path.resolve(import.meta.dirname, "../fixtures/sources/osm");
const PBF = path.join(OSM_DIR, "emporia-synthetic.osm.pbf");
const PBF_NO1002 = path.join(OSM_DIR, "emporia-synthetic-no1002.osm.pbf");
const RAW = path.join(OSM_DIR, "raw-blob.osm.pbf");
const GEOFABRIK = "https://download.geofabrik.de";
const KANSAS = `${GEOFABRIK}/north-america/us/kansas-latest.osm.pbf`;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const EXPECTED_KEYS = [
  "node/1001",
  "node/1002",
  "node/1003",
  "node/1005",
  "node/1006",
  "node/1008",
  "node/1009",
  "node/1014",
  "node/1016",
  "way/2001",
  "way/2002",
];

interface Setup {
  t: TestServices;
  host: MockFileHost;
  datasets: DatasetsService;
  scratch: string;
}

async function setup(
  opts: { base?: string; wrap?: (inner: PbfImporter) => PbfImporter; t?: TestServices } = {},
): Promise<Setup> {
  const t = opts.t ?? (await createTestServices());
  if (!opts.t) cleanup.push(() => t.dispose());
  const host = new MockFileHost();
  cleanup.push(() => host.close());
  const scratch = tmp();
  const inner = new WorkerPbfImporter({ host: testWorkerHost(), scratchDir: scratch });
  const base = opts.base ?? GEOFABRIK;
  const datasets = new DatasetsService({
    store: t.store,
    clock: t.c.clock,
    ops: t.ops,
    downloader: t.c.downloader,
    adapters: new Map(),
    config: () => t.settings.current().datasets,
    redactor: t.c.redactor,
    osm: {
      importer: opts.wrap ? opts.wrap(inner) : inner,
      baseUrl: () => base,
      downloader: (b) =>
        new HttpDownloader({
          cacheDir: path.join(scratch, "cache"),
          hosts: [new URL(b).hostname],
          httpAllowed: (h) => h === "127.0.0.1",
          version: "0.0.0-test",
          usage: t.usage,
          clock: t.c.clock,
          ...(new URL(b).hostname === "127.0.0.1" ? {} : { dispatcher: host.agent }),
          retryDelaysMs: [0, 0, 0],
        }),
    },
  });
  return { t, host, datasets, scratch };
}

const servePbf = (host: MockFileHost, url: string, file: string, extra: Record<string, unknown> = {}) =>
  host.serve(url, {
    bytes: new Uint8Array(readFileSync(file)),
    lastModified: "Sun, 04 Oct 2026 21:00:00 GMT",
    ...extra,
  });

async function importRegion(s: Setup, region = "KS", confirm = false) {
  return s.datasets.importOsmRegion(region, { confirm }).done;
}
const runOf = (t: TestServices) => t.store.repos.importRuns.list({ sourceId: "osm_extract", limit: 1 })[0];

describe("MS20a OSM offline extract", () => {
  it("T-OSM-02 two-pass import in a worker: exactly the 9 POI nodes + 2 ways; relation skipped; way/2001 at the bbox centre", async () => {
    const imp = new WorkerPbfImporter({ host: testWorkerHost(), scratchDir: tmp() });
    const recs: { key: string; lat?: number; lon?: number }[] = [];
    const out = await imp.run(
      PBF,
      {
        write: async (b) => {
          for (const r of b) recs.push({ key: r.sourceKey, lat: r.lat, lon: r.lon });
        },
      },
      new AbortController().signal,
    );
    expect(recs.map((r) => r.key)).toEqual(EXPECTED_KEYS);
    expect(out.counts).toEqual({ nodes: 9, ways: 2, relationsSkipped: 1, records: 11 });
    const w = recs.find((r) => r.key === "way/2001");
    expect(w?.lat).toBeCloseTo(38.42185, 7);
    expect(w?.lon).toBeCloseTo(-96.2238, 7);
    expect(out.header.replicationTimestamp).toBe("2026-10-04T20:20:21Z");
  });

  it("T-OSM-07 unsupported blob: 'Unsupported or corrupt PBF file'; the worker contained the uncaught throw", async () => {
    const s = await setup();
    s.host.serve(KANSAS, { bytes: new Uint8Array(readFileSync(RAW)), lastModified: "Sun, 04 Oct 2026 21:00:00 GMT" });
    const r = await importRegion(s);
    expect(r.report.status).toBe("failed");
    expect(r.report.error?.message).toBe(UNSUPPORTED_PBF_MESSAGE);
    expect(runOf(s.t)).toMatchObject({ status: "failed", errorKind: "unsupported_pbf" });
    // still alive: a good file imports afterwards in the same process
    servePbf(s.host, KANSAS, PBF, { lastModified: "Mon, 05 Oct 2026 21:00:00 GMT" });
    expect((await importRegion(s)).report.status).toBe("succeeded");
  });

  it("T-OSM-01 region download from a loopback mirror: URL shape, cut at 40 % then Range resume, SHA-256 recorded; above the cap → needs_confirmation", async () => {
    const host = new MockFileHost();
    cleanup.push(() => host.close());
    const loop = await startLoopback(host);
    cleanup.push(() => loop.close());
    const s = await setup({ base: loop.origin });
    const bytes = new Uint8Array(readFileSync(PBF));
    const url = `${loop.origin}/north-america/us/kansas-latest.osm.pbf`;
    host.serve(url, { bytes, etag: '"ks-1"', cutOnceAt: Math.floor(bytes.length * 0.4) });
    const r = await importRegion(s, "north-america/us/kansas");
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    const gets = host.requests.filter((q) => q.method === "GET");
    expect(gets.map((q) => q.url)).toEqual([url, url]);
    expect(gets[0]?.headers.range).toBeUndefined();
    expect(gets[1]?.headers).toMatchObject({ range: `bytes=${Math.floor(bytes.length * 0.4)}-`, "if-range": '"ks-1"' });
    expect(runOf(s.t)).toMatchObject({ status: "succeeded", url, sha256: sha(bytes), bytes: bytes.length });
    // above the cap: confirmation before any GET
    s.t.settings.update((c) => {
      c.datasets.maxDownloadBytes = 1_000_000;
    });
    host.serve(url, { bytes, etag: '"ks-2"', contentLength: 2_000_000 });
    const before = host.count("GET");
    const big = await importRegion(s, "north-america/us/kansas");
    expect(big.report.status).toBe("needs_confirmation");
    expect(host.count("GET")).toBe(before);
  });

  it("T-OSM-05 vintage = the PBF header timestamp; records show the OSM extract statement", async () => {
    const s = await setup();
    servePbf(s.host, KANSAS, PBF);
    const r = await importRegion(s);
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    expect(runOf(s.t)).toMatchObject({ vintage: "2026-10-04T20:20:21Z", dataTimestamp: "2026-10-04T20:20:21Z" });
    const view = s.t.sources.browse({ q: "Example Yoga" })[0];
    expect(view?.statement.text).toContain("OpenStreetMap contributors (extract by Geofabrik)");
    expect(view?.statement.text).toContain("ODbL-1.0");
    expect(view?.statement.text).toContain("2026-10-04T20:20:21Z");
  });

  it("T-OSM-06 size rules: the whole country is refused 'Choose a state'; Texas 689 MB → estimate labelled estimate, confirmation required", async () => {
    const s = await setup();
    const e = (() => {
      try {
        s.datasets.importOsmRegion("north-america/us");
      } catch (x) {
        return x;
      }
      return null;
    })();
    expect(isServiceError(e) && e.httpStatus === 422 && e.message === "Choose a state").toBe(true);
    s.host.serve(`${GEOFABRIK}/north-america/us/texas-latest.osm.pbf`, {
      bytes: new Uint8Array(1),
      contentLength: 689_000_000,
    });
    const plan = await s.datasets.planOsmRegion("TX", new AbortController().signal);
    expect(plan).toMatchObject({
      region: "north-america/us/texas",
      bytes: 689_000_000,
      reference: OSM_IMPORT_REFERENCE,
      estimate: { label: "estimate", seconds: 115 },
      needsConfirmation: true,
    });
    expect(s.host.count("GET")).toBe(0);
  });

  it("T-OSM-03 cancel between pass 1 and pass 2 (way refs in the scratch table) → cancelled, nothing stale; a second run succeeds", async () => {
    let cancel: () => void = () => undefined;
    let wayRefsAtPass2 = -1;
    const s0 = await createTestServices();
    cleanup.push(() => s0.dispose());
    const s = await setup({
      t: s0,
      wrap: (inner) => ({
        run: (file, sink, signal) =>
          inner.run(
            file,
            {
              ...sink,
              progress: (p) => {
                if (p.pass === 2 && wayRefsAtPass2 < 0) {
                  const dir = s.scratch;
                  const f = readdirSync(dir).find((n) => n.startsWith(".osm-scratch-") && n.endsWith(".sqlite3"));
                  const db = new Database(path.join(dir, f as string), { readonly: true });
                  wayRefsAtPass2 = (db.prepare("SELECT count(*) AS n FROM way_refs").get() as { n: number }).n;
                  db.close();
                  cancel();
                }
                sink.progress?.(p);
              },
            },
            signal,
          ),
      }),
    });
    servePbf(s.host, KANSAS, PBF);
    const first = await importRegion(s);
    expect(first.report.status, JSON.stringify(first.report)).toBe("succeeded"); // first import (cancel is a no-op here)
    wayRefsAtPass2 = -1;
    servePbf(s.host, KANSAS, PBF_NO1002, { lastModified: "Mon, 05 Oct 2026 21:00:00 GMT" });
    const started = s.datasets.importOsmRegion("KS");
    cancel = () => s.t.ops.cancel(started.operationId);
    const r = await started.done;
    expect(r.report.status).toBe("cancelled");
    expect(wayRefsAtPass2).toBe(8); // way 2001 (5 refs) + way 2002 (3 refs), held in SQLite
    expect(runOf(s.t)?.status).toBe("cancelled");
    expect(
      s.t.store.repos.records.query({ sourceIds: ["osm_extract"], includeStale: true }).filter((x) => x.staleSince),
    ).toEqual([]);
    // the worker keeps no JS collection of refs
    const worker = readFileSync(path.resolve("src/adapters/osm-extract/pbf-worker.ts"), "utf8");
    expect(worker).not.toMatch(/new (Set|Map)\(/);
    cancel = () => undefined;
    const third = await importRegion(s);
    expect(third.report.status, JSON.stringify(third.report)).toBe("succeeded");
    // no scratch database is left behind
    expect(readdirSync(s.scratch).filter((n) => n.startsWith(".osm-scratch-"))).toEqual([]);
  });

  it("T-OSM-08 re-import staleness: 1002 missing from the new extract → stale, excluded from discovery, still linked", async () => {
    const s = await setup();
    servePbf(s.host, KANSAS, PBF);
    expect((await importRegion(s)).report.status).toBe("succeeded");
    const node = s.t.store.repos.records.findByKey("osm_extract", "node/1002");
    const pid = s.t.pipeline.create({ name: "Example Community Church", type: "church" }).id;
    s.t.store.repos.prospects.linkRecords(pid, [{ recordId: node?.id ?? -1, role: "primary" }], s.t.c.clock.nowIso());
    servePbf(s.host, KANSAS, PBF_NO1002, { lastModified: "Mon, 05 Oct 2026 21:00:00 GMT" });
    const r = await importRegion(s);
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    expect(r.report.counts).toMatchObject({ rowsUpserted: 10, rowsStale: 1 });
    expect(s.t.store.repos.records.findByKey("osm_extract", "node/1002")?.staleSince).not.toBeNull();
    expect(s.t.store.repos.records.query({ sourceIds: ["osm_extract"] }).map((x) => x.sourceKey)).not.toContain(
      "node/1002",
    );
    expect(s.t.store.repos.prospects.recordsOf(pid).map((l) => l.sourceKey)).toEqual(["node/1002"]);
    expect(s.t.store.repos.prospects.get(pid)?.name).toBe("Example Community Church");
    // the same file again: up to date by Last-Modified, no GET, no new run
    const runs = s.t.store.repos.importRuns.list({ sourceId: "osm_extract", limit: 10 }).length;
    const gets = s.host.count("GET");
    const again = await importRegion(s);
    expect(again.report.steps[0]?.message).toBe("Up to date");
    expect([
      s.host.count("GET"),
      s.t.store.repos.importRuns.list({ sourceId: "osm_extract", limit: 10 }).length,
    ]).toEqual([gets, runs]);
  });
});

describe("MS20a T-SRC-06 / T-CONT-19 re-run with the PBF imported for real", () => {
  const IP = "93.184.216.34";
  const FILLER = "Emporia High School welcomes families and community members to learn about our programs. ".repeat(3);
  const RESOLVED = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);

  it("T-SRC-06 (real PBF) CCD 200519000001 + OSM way 2001 + node 1009 → 1 prospect, CCD primary", async () => {
    const t = await createTestServices();
    cleanup.push(() => t.dispose());
    serveDatasets(t.c.downloader);
    expect((await t.datasets.importDataset("nces_ccd", { states: ["KS"] }).done).report.status).toBe("succeeded");
    const s = await setup({ t });
    servePbf(s.host, KANSAS, PBF);
    expect((await importRegion(s)).report.status).toBe("succeeded");
    const st = await t.discovery.run({ location: "Emporia", resolved: RESOLVED, types: ["school"], confirm: true });
    if (st.kind !== "started") throw new Error("not started");
    const r = await st.done;
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    const ids = (r.value as { prospectIds: number[] }).prospectIds;
    const ehs = ids.map((id) => t.store.repos.prospects.get(id)).filter((p) => p?.name === "Emporia High School");
    expect(ehs).toHaveLength(1);
    const links = t.store.repos.prospects.recordsOf(ehs[0]?.id as number).map((l) => [l.sourceId, l.sourceKey, l.role]);
    expect(links).toEqual([
      ["nces_ccd", "200519000001", "primary"],
      ["osm_extract", "node/1009", "merged"],
      ["osm_extract", "way/2001", "merged"],
    ]);
  });

  it("T-CONT-19 (real PBF) a prospect promoted from OSM way 2001 → Find contacts fetches https://ehs.example/ first; no search", async () => {
    const resolver = new FakeResolver({ "ehs.example": [IP] });
    const fetcher = new FakePageFetcher(
      { "https://ehs.example/": `<html><body><h1>Emporia High School</h1><p>${FILLER}</p></body></html>` },
      resolver,
    );
    const t = await createTestServices({ container: createTestContainer({ resolver, fetcher }) });
    cleanup.push(() => t.dispose());
    await configureProviders(t, { search: true });
    const s = await setup({ t });
    servePbf(s.host, KANSAS, PBF);
    expect((await importRegion(s)).report.status).toBe("succeeded");
    const rec = t.store.repos.records.findByKey("osm_extract", "way/2001");
    const { prospectId } = t.sources.promote(rec?.id as number);
    expect(t.store.repos.prospects.get(prospectId)).toMatchObject({
      website: "https://ehs.example/",
      provenance: "osm",
    });
    t.c.llm.push(FakeLlm.text(JSON.stringify({ contacts: [], general: null })));
    await (await t.contacts.find(prospectId)).done;
    expect(fetcher.requests[0]).toBe("https://ehs.example/");
    expect(t.c.search.requests).toEqual([]);
  });

  it("A04-F8 overlapping regions: removing one keeps the records the other imported region also contains", async () => {
    const s = await setup();
    const MISSOURI = `${GEOFABRIK}/north-america/us/missouri-latest.osm.pbf`;
    servePbf(s.host, KANSAS, PBF_NO1002); // 10 records
    servePbf(s.host, MISSOURI, PBF); // the same 10 + node/1002: an overlap of 10 border records
    expect((await importRegion(s, "KS")).report.status).toBe("succeeded");
    expect((await importRegion(s, "MO")).report.status).toBe("succeeded");
    const live = (region: string) => s.t.store.repos.records.countLive("osm_extract", { region });
    expect([live("north-america/us/kansas"), live("north-america/us/missouri")]).toEqual([0, 11]); // last upsert owns
    // removing Missouri deletes only what Kansas does not contain; the overlap is kept and owned by Kansas again
    expect(s.datasets.remove("osm_extract", { region: "north-america/us/missouri" }, { confirm: true })).toEqual({
      kind: "removed",
      removed: 1,
      keptLinked: 0,
    });
    const keys = s.t.store.repos.records
      .query({ sourceIds: ["osm_extract"], includeStale: true })
      .map((r) => r.sourceKey);
    expect(keys.sort()).toEqual(EXPECTED_KEYS.filter((k) => k !== "node/1002").sort());
    expect(live("north-america/us/kansas")).toBe(10);
    // Kansas' next update (unchanged file) is "Up to date" with all of its records present
    const upd = await importRegion(s, "KS");
    expect(upd.report.status).toBe("succeeded");
    expect(JSON.stringify(upd.report)).toMatch(/[Uu]p to date/);
    expect(live("north-america/us/kansas")).toBe(10);
    // the removed region's membership is gone: removing Kansas now removes everything
    expect(s.datasets.remove("osm_extract", { region: "north-america/us/kansas" }, { confirm: true })).toMatchObject({
      removed: 10,
    });
  });

  it("A04-F8 run membership is accepted for OSM extract runs only (the trigger of migration 0002)", async () => {
    const t = await createTestServices();
    cleanup.push(() => t.dispose());
    const db = (t.store as unknown as { db: Database.Database }).db;
    const run = (sourceId: string, kind: string) =>
      Number(
        db
          .prepare(
            "INSERT INTO import_runs(source_id, kind, scope_json, status, finished_at, vintage, url) VALUES (?, ?, '{}', 'succeeded', '2026-10-06T00:00:00Z', '2026-10', 'https://example.org/f') RETURNING id",
          )
          .pluck()
          .get(sourceId, kind),
      );
    const rec = (sourceId: string, runId: number, key: string) =>
      Number(
        db
          .prepare(
            "INSERT INTO source_records(source_id, source_key, import_run_id, name, status) VALUES (?, ?, ?, 'X', 'open') RETURNING id",
          )
          .pluck()
          .get(sourceId, key, runId),
      );
    const link = (runId: number, recordId: number) =>
      db.prepare("INSERT INTO import_run_records VALUES (?, ?)").run(runId, recordId);
    const osmRun = run("osm_extract", "download");
    expect(() => link(osmRun, rec("osm_extract", osmRun, "node/1"))).not.toThrow();
    const ccdRun = run("nces_ccd", "download");
    expect(() => link(ccdRun, rec("nces_ccd", ccdRun, "x1"))).toThrow(/run membership is recorded only/);
    // a record of another source never joins an OSM run
    expect(() => link(osmRun, rec("nces_ccd", ccdRun, "x2"))).toThrow(/run membership is recorded only/);
  });
});
