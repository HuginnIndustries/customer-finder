// MS18 (A01): dataset adapters (spec-M45) + datasets service (spec-M48) on the FakeDownloader with real parsing
// (spec-M42) — T-DS-01, T-DS-05, T-DS-07, T-DS-08, T-DS-09, T-DS-10, T-DS-13 (import part), T-DS-17.
import { afterEach, describe, expect, it } from "vitest";
import { createDatasetAdapters, DATASET_HOSTS } from "../../src/adapters/datasets/index.js";
import { isServiceError } from "../../src/domain/model/index.js";
import { DatasetsService, type ImportValue } from "../../src/services/datasets/index.js";
import type { OperationResult } from "../../src/services/operations/index.js";
import { fixtureBytes, zipStored } from "../helpers/zip.js";
import {
  BMF_KS_URL,
  CCD_SCHOOL_URL,
  ccdSchoolZip,
  EDGE_SCHOOL_URL,
  serveDatasets,
} from "../testkit/dataset-fixtures.js";
import { GatedDownloader } from "../testkit/fake-downloader.js";
import { seedRecords } from "../testkit/seed-records.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});

async function setup(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  serveDatasets(t.c.downloader);
  return t;
}

async function imp(
  t: TestServices,
  source: string,
  svc: DatasetsService = t.datasets,
): Promise<OperationResult<ImportValue>> {
  return svc.importDataset(source, { states: ["KS"] }).done;
}

const rec = (
  t: TestServices,
  source: Parameters<TestServices["store"]["repos"]["records"]["findByKey"]>[0],
  key: string,
) => t.store.repos.records.findByKey(source, key);
const typesOf = (t: TestServices, source: Parameters<typeof rec>[1], key: string) =>
  t.store.repos.records.typesOf(rec(t, source, key)?.id ?? -1).map((x) => x.orgTypeId);

describe("MS18 datasets", () => {
  it("T-DS-01 v1 adapter set: exactly the five datasets; https artefacts on their fixed hosts", async () => {
    const t = await setup();
    const adapters = createDatasetAdapters({ reader: t.reader, downloader: t.c.downloader });
    expect([...adapters.keys()]).toEqual(["nces_ccd", "nces_pss", "ipeds_hd", "irs_bmf", "usgs_structures"]);
    expect([...DATASET_HOSTS].sort()).toEqual(
      ["apps.irs.gov", "carto.nationalmap.gov", "nces.ed.gov", "npiregistry.cms.hhs.gov", "www.irs.gov"].sort(),
    );
    for (const a of adapters.values()) {
      for (const h of a.hosts) expect(DATASET_HOSTS as readonly string[]).toContain(h);
      for (const art of await a.resolve({ states: ["KS"] }, new AbortController().signal)) {
        const u = new URL(art.url);
        expect(u.protocol, art.url).toBe("https:");
        expect(a.hosts, art.url).toContain(u.hostname);
      }
    }
  });

  it("T-DS-07 upsert and stale: re-import without school …003 marks it stale; the rest bumped; counts on the run", async () => {
    const t = await setup();
    const r1 = await imp(t, "nces_ccd");
    expect(r1.report.status).toBe("succeeded");
    const run1 = r1.value?.runs[0];
    expect(run1).toMatchObject({ state: "KS", status: "succeeded", rowsIn: 5, rowsUpserted: 5, rowsStale: 0 });
    const before = rec(t, "nces_ccd", "200519000001");
    t.c.clock.advance(3_600_000);
    t.c.downloader.serve(CCD_SCHOOL_URL, { bytes: ccdSchoolZip({ dropKeys: ["200519000003"] }) });
    const r2 = await imp(t, "nces_ccd");
    expect(r2.value?.runs[0]).toMatchObject({ status: "succeeded", rowsIn: 4, rowsUpserted: 4, rowsStale: 1 });
    const after = rec(t, "nces_ccd", "200519000001");
    expect((after?.lastSeenAt ?? "") > (before?.lastSeenAt ?? "")).toBe(true);
    expect(after?.staleSince).toBeNull();
    expect(rec(t, "nces_ccd", "200519000003")?.staleSince).not.toBeNull();
    const runs = t.datasets.history({ sourceId: "nces_ccd" });
    expect(runs.map((r) => [r.status, r.rowsStale, r.vintage])).toEqual([
      ["succeeded", 1, "2025-26 preliminary"],
      ["succeeded", 0, "2025-26 preliminary"],
    ]);
  });

  it("T-DS-05 schema drift: CCD without WEBSITE; EDGE with 22 fields → run failed, previous rows intact", async () => {
    const t = await setup();
    expect((await imp(t, "nces_ccd")).report.status).toBe("succeeded");
    const countLive = () =>
      t.store.repos.records.query({ sourceIds: ["nces_ccd"] }).filter((r) => r.staleSince === null).length;
    expect(countLive()).toBe(5);

    t.c.downloader.serve(CCD_SCHOOL_URL, { bytes: ccdSchoolZip({ dropColumn: "WEBSITE" }) });
    const a = await imp(t, "nces_ccd");
    expect(a.report.status).toBe("failed");
    expect(a.report.error).toEqual({ kind: "schema_drift", message: "schema_drift: WEBSITE" });
    const runA = t.store.repos.importRuns.get(a.value?.runs[0]?.runId ?? -1);
    expect([runA?.status, runA?.errorKind, runA?.errorMessage]).toEqual([
      "failed",
      "schema_drift",
      "schema_drift: WEBSITE",
    ]);
    expect(countLive()).toBe(5);

    t.c.downloader.serve(CCD_SCHOOL_URL, { bytes: ccdSchoolZip() });
    serveDatasets(t.c.downloader, { edgeDrift: true });
    const b = await imp(t, "nces_ccd");
    expect(b.report.status).toBe("failed");
    expect(b.report.error?.message).toBe("schema_drift: field count 22 != 23");
    expect(t.store.repos.importRuns.get(b.value?.runs[0]?.runId ?? -1)?.errorKind).toBe("schema_drift");
    expect(countLive()).toBe(5);
    expect(
      t.store.repos.records.query({ sourceIds: ["nces_ccd"], includeStale: true }).every((r) => r.staleSince === null),
    ).toBe(true);
  });

  it("T-DS-08 EDGE join: …001, …002, …004 geocoded (source); …003 none", async () => {
    const t = await setup();
    expect((await imp(t, "nces_ccd")).report.status).toBe("succeeded");
    for (const k of ["200519000001", "200519000002", "200519000004"]) {
      expect(rec(t, "nces_ccd", k)?.geoPrecision, k).toBe("source");
    }
    expect(rec(t, "nces_ccd", "200519000001")).toMatchObject({ lat: 38.42185, lon: -96.2238, countyFips: "20111" });
    const r3 = rec(t, "nces_ccd", "200519000003");
    expect([r3?.geoPrecision, r3?.lat]).toEqual(["none", undefined]);
    // the LEA record (LEA geocode layout unmeasured: served empty → base record usable)
    expect(rec(t, "nces_ccd", "2005190")?.name).toBe("Emporia");
    expect(typesOf(t, "nces_ccd", "2005190")).toEqual(["school_district"]);
    expect(typesOf(t, "nces_ccd", "200519000001")).toEqual(["school"]);
  });

  it("T-DS-09 990-N join: Lions Club email + officer; youth baseball website; terminated EIN ignored", async () => {
    const t = await setup();
    const r = await imp(t, "irs_bmf");
    expect(r.report.status).toBe("succeeded");
    expect(r.report.warnings).toEqual([]);
    expect(rec(t, "irs_bmf", "480000003")).toMatchObject({
      email: "lionsclub@emporialions.example",
      contactName: "Jordan Officer",
      contactTitle: "Principal Officer",
    });
    expect(rec(t, "irs_bmf", "480000003")?.website).toBeUndefined();
    expect(rec(t, "irs_bmf", "480000004")?.website).toBe("https://www.eyb.example/");
    expect(rec(t, "irs_bmf", "480000099")).toBeNull();
    // a 990-N layout mismatch fails only that join (spec-R240): base records stay usable, warning reported
    t.c.downloader.serve("https://apps.irs.gov/pub/epostcard/data-download-epostcard.zip", {
      bytes: zipStored({ "x.txt": "480000003|2024|SHORT ROW\r\n" }),
    });
    const r2 = await imp(t, "irs_bmf");
    expect(r2.report.status).toBe("succeeded");
    expect(r2.report.warnings[0]).toMatch(/join skipped \(schema_drift: field count 3 != 26\)/);
    // vintage of a source without an edition name: the HTTP Last-Modified date
    expect(t.store.repos.importRuns.get(r2.value?.runs[0]?.runId ?? -1)?.vintage).toBe("2026-09-14");
  });

  it("T-DS-10 classification by mapping: BMF codes, USGS layer 16, IPEDS inactive row not imported", async () => {
    const t = await setup();
    for (const s of ["irs_bmf", "usgs_structures", "ipeds_hd"])
      expect((await imp(t, s)).report.status, s).toBe("succeeded");
    expect(typesOf(t, "irs_bmf", "480000001")).toEqual(["church", "nonprofit"]); // X21
    expect(typesOf(t, "irs_bmf", "480000002")).toEqual(["church", "nonprofit"]); // blank NTEE, FOUNDATION 10
    expect(typesOf(t, "irs_bmf", "480000003")).toEqual(["civic_club"]); // S80, subsection 04
    expect(typesOf(t, "irs_bmf", "480000004")).toEqual(["nonprofit", "sports_league", "sports_team"]); // N63
    expect(typesOf(t, "irs_bmf", "480000005")).toEqual(["business_association"]); // S41, subsection 06
    expect(typesOf(t, "irs_bmf", "480000006")).toEqual(["childcare", "nonprofit"]); // P33
    const fire = t.store.repos.records.query({ sourceIds: ["usgs_structures"] });
    expect(fire.map((r) => [r.name, r.lat !== undefined])).toEqual([
      ["Emporia Fire Department Station 1", true],
      ["Lyon County Fire District 2", true],
    ]);
    for (const f of fire)
      expect(t.store.repos.records.typesOf(f.id).map((x) => x.orgTypeId)).toEqual(["public_safety"]);
    const ipeds = t.store.repos.records.query({ sourceIds: ["ipeds_hd"] });
    expect(ipeds.map((r) => r.sourceKey)).toEqual(["999901"]);
    expect(typesOf(t, "ipeds_hd", "999901")).toEqual(["college"]);
    expect(ipeds[0]).toMatchObject({
      website: "https://www.esu.example/",
      contactName: "Pat Example",
      contactTitle: "President",
    });
    const run = t.datasets.history({ sourceId: "ipeds_hd" })[0];
    expect([run?.rowsIn, run?.rowsUpserted, run?.rowsRejected]).toEqual([2, 1, 1]);
  });

  it("T-DS-13 cancel / concurrency: a cancelled BMF import marks nothing stale; a second import is 409", async () => {
    const t = await setup();
    expect((await imp(t, "irs_bmf")).report.status).toBe("succeeded");
    // the re-import would drop 5 EINs — it is cancelled mid-way, so nothing may become stale
    const csv = Buffer.from(fixtureBytes("datasets/irs_bmf/eo_ks_sample.csv"))
      .toString("utf8")
      .split("\r\n")
      .slice(0, 2)
      .join("\r\n");
    t.c.downloader.serve(BMF_KS_URL, {
      bytes: new TextEncoder().encode(csv),
      lastModified: "Tue, 15 Sep 2026 10:00:00 GMT",
    });
    const gate = new GatedDownloader(t.c.downloader);
    const svc = new DatasetsService({
      store: t.store,
      clock: t.c.clock,
      ops: t.ops,
      downloader: gate,
      adapters: createDatasetAdapters({ reader: t.reader, downloader: gate }),
      config: () => t.settings.current().datasets,
    });
    const op = svc.importDataset("irs_bmf", { states: ["KS"] });
    for (let i = 0; i < 50 && gate.started === 0; i++) await new Promise((r) => setTimeout(r, 1));
    expect(gate.started).toBe(1);
    let busy: unknown;
    try {
      t.datasets.importDataset("nces_ccd", { states: ["KS"] });
    } catch (e) {
      busy = e;
    }
    expect(isServiceError(busy, "operation_busy")).toBe(true);
    expect(t.ops.cancel(op.operationId)).toBe(true);
    const r = await op.done;
    expect(r.report.status).toBe("cancelled");
    const runs = t.datasets.history({ sourceId: "irs_bmf" });
    expect(runs[0]).toMatchObject({ status: "cancelled", rowsStale: 0 });
    expect(
      t.store.repos.records.query({ sourceIds: ["irs_bmf"], includeStale: true }).every((x) => x.staleSince === null),
    ).toBe(true);
    // the lock is free again
    expect((await imp(t, "nces_ccd")).report.status).toBe("succeeded");
  });

  it("T-DS-17 removal: unlinked records deleted (FTS / R*Tree rows gone), linked kept stale; runs kept", async () => {
    const t = await setup();
    expect((await imp(t, "nces_ccd")).report.status).toBe("succeeded");
    const linked = rec(t, "nces_ccd", "200519000001");
    const pid = t.pipeline.create({ name: "Emporia High School", type: "school", website: "https://ehs.example/" }).id;
    t.store.repos.prospects.linkRecords(pid, [{ recordId: linked?.id ?? -1, role: "primary" }], t.c.clock.nowIso());
    expect(t.datasets.remove("nces_ccd", { states: ["KS"] })).toMatchObject({ kind: "needs_confirmation" });
    expect(t.datasets.remove("nces_ccd", { states: ["KS"] }, { confirm: true })).toEqual({
      kind: "removed",
      removed: 4,
      keptLinked: 1,
    });
    const left = t.store.repos.records.query({ sourceIds: ["nces_ccd"], includeStale: true });
    expect(left.map((r) => [r.sourceKey, r.staleSince !== null])).toEqual([["200519000001", true]]);
    expect(t.store.repos.records.query({ q: "penasco", includeStale: true })).toEqual([]);
    expect(t.store.repos.records.query({ sourceIds: ["nces_ccd"] })).toEqual([]); // excluded from discovery
    expect(t.store.repos.prospects.recordsOf(pid).map((l) => l.sourceKey)).toEqual(["200519000001"]);
    expect(t.store.repos.prospects.get(pid)?.name).toBe("Emporia High School");
    expect(t.datasets.history({ sourceId: "nces_ccd" }).length).toBe(1);
    // an OSM region with a linked node
    const seeded = seedRecords(t.store);
    const node = t.store.repos.records.findByKey("osm_extract", "node/1002");
    const p2 = t.pipeline.create({
      name: "Example Community Church",
      type: "church",
      website: "https://firstchurch.example/",
    }).id;
    t.store.repos.prospects.linkRecords(p2, [{ recordId: node?.id ?? -1, role: "primary" }], t.c.clock.nowIso());
    expect(t.datasets.remove("osm_extract", { region: "north-america/us/kansas" }, { confirm: true })).toEqual({
      kind: "removed",
      removed: seeded.recordIds.length - 1,
      keptLinked: 1,
    });
    expect(t.store.repos.importRuns.get(seeded.importRunId)?.status).toBe("succeeded");
    // geo index rows of deleted records are gone: only the two kept, linked records remain in the bbox
    const all = t.store.repos.records.query({
      includeStale: true,
      area: { label: "x", bbox: { s: 38, w: -97, n: 39, e: -96 } },
    });
    expect(all.map((r) => r.sourceKey).sort()).toEqual(["200519000001", "node/1002"]);
  });

  it("needs confirmation above the download cap; the run records why", async () => {
    const t = await setup();
    t.settings.update((c) => {
      c.datasets.maxDownloadBytes = 1_000_000;
    });
    t.c.downloader.serve(EDGE_SCHOOL_URL, { bytes: new Uint8Array(10), contentLength: 2_000_000 });
    const r = await imp(t, "nces_ccd");
    expect(r.report.status).toBe("needs_confirmation");
    expect(t.datasets.history({ sourceId: "nces_ccd" })[0]).toMatchObject({
      status: "failed",
      errorKind: "too_large_unconfirmed",
    });
  });
});
