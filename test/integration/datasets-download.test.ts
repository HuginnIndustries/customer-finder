// MS19 exit gate (part 2): the dataset adapters (spec-M45) and the datasets service (spec-M48) re-run on the real
// Downloader (spec-M41) under MockAgent on the real hostnames — T-DS-01 (per-source allow-lists), T-DS-02 (CCD
// listing + up to date), T-DS-04 (size cap), T-DS-11 (USGS paging), T-DS-14 (fixtures parse identically to the
// FakeDownloader runs), T-DS-16 (hosts without size or validators). No public network (net connect disabled).
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bmfUrl,
  CCD_BASE,
  CCD_PINNED,
  ccdListingUrl,
  createDatasetAdapters,
  EPOSTCARD_URL,
  IRS_HOSTS,
  USGS_LAYERS_V1,
  usgsQueryUrl,
} from "../../src/adapters/datasets/index.js";
import { HttpDownloader } from "../../src/adapters/download/index.js";
import type { SourceId } from "../../src/domain/model/index.js";
import type { Downloader } from "../../src/ports/sources.js";
import {
  compositeSha,
  DatasetsService,
  UP_TO_DATE_MESSAGE,
  UP_TO_DATE_UNCHANGED_MESSAGE,
} from "../../src/services/datasets/index.js";
import { fixtureBytes, zipStored } from "../helpers/zip.js";
import { ccdSchoolZip, serveDatasets } from "../testkit/dataset-fixtures.js";
import { MockFileHost } from "../testkit/mock-file-host.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const BMF = bmfUrl("KS");
const LM1 = "Mon, 14 Sep 2026 10:00:00 GMT";
const LM2 = "Mon, 05 Oct 2026 10:00:00 GMT";

async function realSetup(opts: { serve?: boolean } = {}) {
  const t = await createTestServices();
  cleanup.push(() => t.dispose());
  const host = new MockFileHost();
  cleanup.push(() => host.close());
  const cache = mkdtempSync(path.join(tmpdir(), "cf-dl-cache-"));
  cleanup.push(() => rmSync(cache, { recursive: true, force: true }));
  const dls = new Map<string, HttpDownloader>();
  const downloaderFor = (id: SourceId, hosts: readonly string[]): HttpDownloader => {
    let d = dls.get(id);
    if (!d) {
      d = new HttpDownloader({
        cacheDir: path.join(cache, id),
        hosts,
        version: "0.0.0-test",
        usage: t.usage,
        clock: t.c.clock,
        dispatcher: host.agent,
        retryDelaysMs: [0, 0, 0],
      });
      dls.set(id, d);
    }
    return d;
  };
  // the default Downloader allows no host at all: every request must go through its source's own Downloader
  const none: Downloader = new HttpDownloader({ cacheDir: cache, hosts: [], version: "0", dispatcher: host.agent });
  const adapters = createDatasetAdapters({ reader: t.reader, downloader: none, downloaderFor });
  const datasets = new DatasetsService({
    store: t.store,
    clock: t.c.clock,
    ops: t.ops,
    downloader: none,
    downloaderFor: (a) => downloaderFor(a.id, a.hosts),
    adapters,
    config: () => t.settings.current().datasets,
    redactor: t.c.redactor,
  });
  if (opts.serve ?? true) serveDatasets(host);
  return { t, host, datasets, dls, downloaderFor };
}

async function imp(datasets: DatasetsService, source: string, confirm = false) {
  return datasets.importDataset(source, { states: ["KS"], confirm }).done;
}
const gets = (host: MockFileHost, url?: string) => host.count("GET", url);
const runOf = (t: TestServices, source: string) => t.store.repos.importRuns.list({ sourceId: source, limit: 1 })[0];

describe("MS19 dataset adapters on the real Downloader", () => {
  it("T-DS-01 / T-DS-14 every v1 dataset imports through its own allow-listed Downloader with the same records as on the FakeDownloader", async () => {
    const fake = await createTestServices();
    cleanup.push(() => fake.dispose());
    serveDatasets(fake.c.downloader);
    const { t, datasets, dls, host } = await realSetup();
    const snapshot = (s: TestServices, source: string) =>
      s.store.repos.records
        .query({ sourceIds: [source as SourceId], includeStale: true })
        .map((r) => [
          r.sourceKey,
          r.name,
          r.website ?? null,
          r.phone ?? null,
          r.email ?? null,
          r.lat ?? null,
          r.lon ?? null,
        ])
        .sort();
    for (const source of ["nces_ccd", "nces_pss", "ipeds_hd", "irs_bmf", "usgs_structures"]) {
      const a = await fake.datasets.importDataset(source, { states: ["KS"] }).done;
      const b = await imp(datasets, source);
      expect(b.report.status, `${source}: ${JSON.stringify(b.report)}`).toBe("succeeded");
      expect(b.report.counts).toEqual(a.report.counts);
      expect(snapshot(t, source)).toEqual(snapshot(fake, source));
      expect(snapshot(t, source).length).toBeGreaterThan(0);
    }
    // each source's Downloader is limited to its own hosts
    expect([...dls.entries()].map(([id, d]) => [id, [...d.hosts].sort()])).toEqual(
      expect.arrayContaining([
        ["irs_bmf", [...IRS_HOSTS].sort()],
        ["nces_ccd", ["nces.ed.gov"]],
        ["usgs_structures", ["carto.nationalmap.gov"]],
      ]),
    );
    await expect(
      (dls.get("irs_bmf") as HttpDownloader).head("https://nces.ed.gov/ccd/x.zip", new AbortController().signal),
    ).rejects.toThrow(/not allowed/);
    // every request is an api_usage `download` row of the import operations
    const rows = t.store.repos.usage
      .between("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")
      .filter((u) => u.service === "download");
    expect(rows.length).toBe(host.requests.length);
    expect(new Set(rows.map((u) => u.operationKind))).toEqual(new Set(["dataset_import"]));
  });

  it("T-DS-11 USGS paging: 2 000, 2 000, 500 features → 3 sequential requests, resultOffset 0 / 2000 / 4000, outSR=4326, STATE='KS'", async () => {
    const { t, host, datasets } = await realSetup({ serve: false });
    const page = (n: number, from: number) =>
      new TextEncoder().encode(
        JSON.stringify({
          features: Array.from({ length: n }, (_, i) => ({
            attributes: {
              NAME: `Station ${from + i}`,
              STATE: "KS",
              FCODE: 74026,
              FTYPE: 740,
              LOADDATE: 1700000000000,
              PERMANENT_IDENTIFIER: `id-${from + i}`,
            },
            geometry: { x: -96.18, y: 38.4 },
          })),
          exceededTransferLimit: n === 2000,
        }),
      );
    for (const layer of USGS_LAYERS_V1) {
      if (layer !== 16)
        host.serve(usgsQueryUrl(layer, "KS", 0), { bytes: new TextEncoder().encode('{"features":[]}') });
    }
    host.serve(usgsQueryUrl(16, "KS", 0), { bytes: page(2000, 0) });
    host.serve(usgsQueryUrl(16, "KS", 2000), { bytes: page(2000, 2000) });
    host.serve(usgsQueryUrl(16, "KS", 4000), { bytes: page(500, 4000) });
    const r = await imp(datasets, "usgs_structures");
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    const layer16 = host.requests.filter((q) => q.url.includes("/MapServer/16/query"));
    expect(layer16.map((q) => q.method)).toEqual(["GET", "GET", "GET"]);
    const params = layer16.map((q) => new URL(q.url).searchParams);
    expect(params.map((p) => p.get("resultOffset"))).toEqual(["0", "2000", "4000"]);
    for (const p of params) {
      expect([p.get("outSR"), p.get("where"), p.get("resultRecordCount"), p.get("f")]).toEqual([
        "4326",
        "STATE='KS'",
        "2000",
        "json",
      ]);
    }
    expect(runOf(t, "usgs_structures")?.rowsUpserted).toBe(4500);
  });
});

describe("MS19 resolve, up to date, size (T-DS-02, T-DS-04, T-DS-16)", () => {
  it("T-DS-02 CCD listing: newest school-year files chosen; identical HEAD validators → 'Up to date', 0 downloads; unparseable listing → pinned fallback with a warning", async () => {
    const { t, host, datasets } = await realSetup();
    const newer = { sch: "ccd_sch_029_2526_w_1a_080126.zip", lea: "ccd_lea_029_2526_w_1a_080126.zip" };
    host.serve(ccdListingUrl(41), { status: 404 });
    host.serve(ccdListingUrl(40), {
      bytes: new TextEncoder().encode(
        JSON.stringify({
          files: [
            { fileName: CCD_PINNED.school, url: `${CCD_BASE}${CCD_PINNED.school}` },
            { fileName: CCD_PINNED.lea },
            { fileName: newer.sch, url: `${CCD_BASE}${newer.sch}` },
            { fileName: newer.lea },
            { fileName: "ccd_sch_029_2526_w_1a_080126_sas.zip" },
          ],
        }),
      ),
      etag: '"listing-1"',
    });
    host.serve(CCD_BASE + newer.sch, { bytes: ccdSchoolZip(), etag: '"sch-2"' });
    host.serve(CCD_BASE + newer.lea, {
      bytes: zipStored({
        "ccd_lea_029_2526_w_1a_sample.csv": fixtureBytes("datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv"),
      }),
      etag: '"lea-2"',
    });
    // EDGE files get validators too, so the whole artefact set can be up to date
    for (const [u, e] of [
      ["https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICSCH_2425.zip", '"edge-s"'],
      ["https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICLEA_2425.zip", '"edge-l"'],
    ] as const) {
      host.patch(u, { etag: e });
    }
    const first = await imp(datasets, "nces_ccd");
    expect(first.report.status, JSON.stringify(first.report)).toBe("succeeded");
    expect(runOf(t, "nces_ccd")?.url).toBe(CCD_BASE + newer.sch);
    expect(first.report.warnings.join(" ")).not.toMatch(/listing/);
    const zipGets = () => host.requests.filter((q) => q.method === "GET" && q.url.endsWith(".zip")).length;
    const before = zipGets();
    const second = await imp(datasets, "nces_ccd");
    expect(second.report.status).toBe("succeeded");
    expect(second.report.steps[0]?.message).toBe(UP_TO_DATE_MESSAGE);
    expect(zipGets()).toBe(before);
    expect(t.store.repos.importRuns.list({ sourceId: "nces_ccd", limit: 10 }).length).toBe(1); // no new run
    // a listing that is not JSON: the pinned names are used with a warning
    host.serve(ccdListingUrl(40), { bytes: new TextEncoder().encode("<html>maintenance</html>") });
    const third = await imp(datasets, "nces_ccd");
    expect(third.report.status, JSON.stringify(third.report)).toBe("succeeded");
    expect(third.report.warnings.join(" ")).toMatch(
      /CCD file listing could not be read \(year 41: not published; year 40: not JSON\); using the pinned 2025-26 preliminary files/,
    );
    expect(runOf(t, "nces_ccd")?.url).toBe(CCD_BASE + CCD_PINNED.school);
  });

  it("T-DS-04 size cap: HEAD announces 600 MB → needs_confirmation before any GET", async () => {
    const { t, host, datasets } = await realSetup();
    host.serve(BMF, { bytes: new Uint8Array(10), contentLength: 600_000_000, lastModified: LM1 });
    const r = await imp(datasets, "irs_bmf");
    expect(r.report.status).toBe("needs_confirmation");
    expect(gets(host, BMF)).toBe(0);
    expect(runOf(t, "irs_bmf")).toMatchObject({ status: "failed", errorKind: "too_large_unconfirmed" });
  });

  it("T-DS-16 a host without size or validators (the measured www.irs.gov shape): (a)…(f)", async () => {
    const { t, host, datasets } = await realSetup();
    t.settings.update((c) => {
      c.datasets.maxDownloadBytes = 1_000_000;
    });
    const bmfBytes = fixtureBytes("datasets/irs_bmf/eo_ks_sample.csv");
    const serveBmf = (lastModified: string | undefined, bytes: Uint8Array = bmfBytes) =>
      host.serve(BMF, {
        bytes,
        contentLength: null,
        acceptRanges: false,
        setCookie: "ak_bmsc=abc; Domain=.irs.gov; Path=/",
        ...(lastModified ? { lastModified } : {}),
      });
    const epost = zipStored({
      "data-download-epostcard.txt": fixtureBytes("datasets/irs_990n/data-download-epostcard_sample.txt"),
    });
    const serveEpost = (lastModified: string | undefined) =>
      host.serve(EPOSTCARD_URL, { bytes: epost, ...(lastModified ? { lastModified } : {}) });
    serveBmf(LM1);
    serveEpost(LM1);
    // (a) first import: no size question, streamed with the byte cap; bytes + SHA-256 recorded
    const a = await imp(datasets, "irs_bmf");
    expect(a.report.status, JSON.stringify(a.report)).toBe("succeeded");
    const runA = runOf(t, "irs_bmf");
    expect(runA).toMatchObject({ status: "succeeded", bytes: bmfBytes.length + epost.length });
    expect(runA?.sha256).toBe(compositeSha([sha(bmfBytes), sha(epost)]));
    expect(runA?.rowsUpserted).toBeGreaterThan(0);
    for (const q of host.requests) expect(q.headers.cookie).toBeUndefined();
    // (b) same Last-Modified → "Up to date", 0 GET
    const getsB = gets(host);
    const b = await imp(datasets, "irs_bmf");
    expect(b.report.steps[0]?.message).toBe(UP_TO_DATE_MESSAGE);
    expect(gets(host)).toBe(getsB);
    // (c) changed Last-Modified, identical bytes → downloaded, SHA equal → up to date (content unchanged)
    serveBmf(LM2);
    const c = await imp(datasets, "irs_bmf");
    expect(gets(host)).toBeGreaterThan(getsB);
    expect(c.report.steps[0]?.message).toBe(UP_TO_DATE_UNCHANGED_MESSAGE);
    const runC = runOf(t, "irs_bmf");
    expect(runC).toMatchObject({
      status: "succeeded",
      rowsIn: 0,
      rowsUpserted: 0,
      rowsStale: 0,
      errorKind: "up_to_date",
      vintage: runA?.vintage,
    });
    expect(
      t.store.repos.records.query({ sourceIds: ["irs_bmf"], includeStale: true }).filter((r) => r.staleSince),
    ).toEqual([]);
    // (d) no validators at all, identical bytes → the same
    serveBmf(undefined);
    serveEpost(undefined);
    const d = await imp(datasets, "irs_bmf");
    expect(d.report.steps[0]?.message).toBe(UP_TO_DATE_UNCHANGED_MESSAGE);
    expect(runOf(t, "irs_bmf")?.errorKind).toBe("up_to_date");
    // (e) a body of maxDownloadBytes + 1 with no Content-Length → aborted at the cap, needs_confirmation
    const big = new Uint8Array(1_000_001).fill(0x41);
    serveBmf(LM2, big);
    const e = await imp(datasets, "irs_bmf");
    expect(e.report.status).toBe("needs_confirmation");
    expect(e.value?.runs[0]?.message).toBe("size not announced; larger than 1 MB");
    // (f) the same after confirmation: re-downloaded with the confirmed cap (10 × maxDownloadBytes)
    const f = await imp(datasets, "irs_bmf", true);
    // the 1 MB of "A"s is not a BMF file: the download succeeded and the parse reports drift
    expect(f.value?.runs[0]?.errorKind).toBe("schema_drift");
    expect(runOf(t, "irs_bmf")?.status).toBe("failed");
    const lastGet = host.requests.filter((q) => q.url === BMF && q.method === "GET").length;
    expect(lastGet).toBeGreaterThanOrEqual(4);
  });
});
