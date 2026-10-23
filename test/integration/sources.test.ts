// MS18 (A01): sources service (spec-M47) and the sources mode of discovery (spec-M23, SM6) on local records
// (`seedRecords()` for OSM until MS20, the dataset fixtures through the FakeDownloader) and scripted online sources —
// T-SRC-01…T-SRC-15, T-KIT-04 (`LocalRecordSource`), T-DS-13 (discovery during an import).
import { afterEach, describe, expect, it } from "vitest";
import { createDatasetAdapters } from "../../src/adapters/datasets/index.js";
import type { SqliteStore } from "../../src/adapters/sqlite/index.js";
import { COVERAGE_ACTIONS, NO_STRUCTURED_SOURCE } from "../../src/domain/catalogue/index.js";
import { isServiceError, type NormalisedRecord, type ServiceError } from "../../src/domain/model/index.js";
import { osmElementToRecord } from "../../src/domain/osm/index.js";
import type { Store } from "../../src/ports/store.js";
import { DatasetsService } from "../../src/services/datasets/index.js";
import type { DiscoveryRequest, DiscoveryValue } from "../../src/services/discovery/index.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import type { OperationResult } from "../../src/services/operations/index.js";
import {
  IRS_CAVEATS,
  LocalRecordSource,
  MATCHED_BY_CITY,
  mergeIntoExisting,
  OPT_IN_REQUIRED_MESSAGE,
  UNVERIFIED_BADGE,
} from "../../src/services/sources/index.js";
import { EMPORIA_AREA, prospectSourceContract, type SourceScenario } from "../contract/prospect-source.js";
import { BMF_KS_URL, serveDatasets } from "../testkit/dataset-fixtures.js";
import { GatedDownloader } from "../testkit/fake-downloader.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import { FakePageFetcher } from "../testkit/fake-page-fetcher.js";
import { emporiaOsmRecords } from "../testkit/osm-synthetic.js";
import { seedRecords } from "../testkit/seed-records.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";
import { tempDb } from "../testkit/temp-db.js";
import { createTestContainer } from "../testkit/test-container.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});

async function setup(opts: { fetcher?: FakePageFetcher } = {}): Promise<TestServices> {
  const c = createTestContainer(opts.fetcher ? { fetcher: opts.fetcher } : {});
  const t = await createTestServices({ container: c });
  live.push(t);
  serveDatasets(t.c.downloader);
  return t;
}

const RESOLVED = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);
const EMPORIA = { location: "Emporia", resolved: RESOLVED };

async function importDataset(t: TestServices, source: string) {
  const r = await t.datasets.importDataset(source, { states: ["KS"] }).done;
  expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
}

async function discover(t: TestServices, req: Partial<DiscoveryRequest> = {}) {
  const s = await t.discovery.run({ ...EMPORIA, confirm: true, ...req });
  if (s.kind !== "started") throw new Error(`not started: ${s.kind}`);
  const r: OperationResult<DiscoveryValue> = await s.done;
  return { ...r, operationId: s.operationId, value: r.value as DiscoveryValue };
}

async function errOf(p: Promise<unknown> | (() => unknown)): Promise<ServiceError> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}

const osm = (id: number, lat: number, lon: number, tags: Record<string, string>) =>
  osmElementToRecord("osm_extract", "node", id, tags, { lat, lon });
const prospects = (t: TestServices, ids: readonly number[]) =>
  ids.map((id) => t.store.repos.prospects.get(id)).filter((p): p is NonNullable<typeof p> => p !== null);
const statusOf = (cov: { typeId: string; sources: { sourceId: string; status: string }[] }[], type: string) =>
  Object.fromEntries((cov.find((c) => c.typeId === type)?.sources ?? []).map((s) => [s.sourceId, s.status]));

describe("MS18 sources: registry, area, coverage", () => {
  it("T-SRC-01 registry: 11 sources; Overpass / NPI disabled + opt-in; PATCH enabled → 409; DELETE impossible", async () => {
    const t = await setup();
    const list = t.sources.list();
    expect(list.map((s) => s.id)).toEqual([
      "csv_import",
      "nces_ccd",
      "nces_pss",
      "ipeds_hd",
      "irs_bmf",
      "usgs_structures",
      "npi_registry",
      "osm_extract",
      "osm_overpass",
      "web_search",
      "ai_knowledge",
    ]);
    expect(list.map((s) => s.precedence)).toEqual([10, 20, 20, 20, 30, 30, 30, 40, 40, 60, 90]);
    for (const id of ["osm_overpass", "npi_registry"]) {
      expect(t.sources.get(id)).toMatchObject({ enabled: false, optIn: true, optedIn: false });
      const e = await errOf(() => t.sources.setEnabled(id, true));
      expect([e.httpStatus, e.message]).toEqual([409, OPT_IN_REQUIRED_MESSAGE]);
    }
    expect(t.sources.setEnabled("nces_pss", false).enabled).toBe(false);
    expect(t.sources.setEnabled("nces_pss", true).enabled).toBe(true);
    expect(() => (t.store as SqliteStore).db.prepare("DELETE FROM sources WHERE id = 'nces_pss'").run()).toThrow(
      /built in/,
    );
    // opting in (PUT /sources/overpass with the acknowledgement) enables the source
    expect((await errOf(() => t.sources.configureOverpass({ mode: "public" }))).httpStatus).toBe(422);
    expect(t.sources.configureOverpass({ mode: "public", acknowledgePolicy: true })).toMatchObject({ enabled: true });
  });

  it("T-SRC-02 default mode is sources: no mode → sources; 0 network while planning; 0 LLM / search calls; provenance dataset", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    const downloads = t.c.downloader.requests.length;
    const plan = t.discovery.plan({ ...EMPORIA, types: ["school"] });
    expect(plan.mode).toBe("sources");
    expect(plan.sources?.local.map((l) => l.sourceId)).toEqual(["nces_ccd"]);
    expect([t.c.downloader.requests.length, t.c.search.requests.length, t.c.llm.calls]).toEqual([downloads, 0, 0]);
    const r = await discover(t, { types: ["school"] });
    expect(r.report.status).toBe("succeeded");
    expect(t.c.llm.calls).toBe(0);
    expect(t.c.search.requests).toEqual([]);
    const run = t.store.repos.runs.get(r.value.runId);
    expect(run).toMatchObject({ mode: "sources", sources: ["nces_ccd"], promptVersion: null, searchProvider: null });
    const ps = prospects(t, r.value.prospectIds);
    expect(ps.map((p) => p.name).sort()).toEqual([
      "Emporia High School",
      "Escuela Peñasco Elementary",
      "Lowther North Middle",
    ]);
    for (const p of ps) expect(p.provenance).toBe("dataset");
  });

  it("T-SRC-03 coverage: school ready via nces_ccd, osm_extract not_imported; hoa no structured source; trades actions", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    const cov = t.sources.coverage({ ...EMPORIA, types: ["school", "hoa", "trades"] });
    expect(cov.map((c) => c.typeId)).toEqual(["school", "trades", "hoa"]);
    const school = cov[0];
    expect(school?.status).toBe("ready");
    expect(statusOf(cov, "school")).toMatchObject({
      nces_ccd: "ready",
      osm_extract: "not_imported",
      nces_pss: "not_imported",
    });
    const hoa = cov.find((c) => c.typeId === "hoa");
    expect(hoa).toMatchObject({ status: "no_mapping", message: NO_STRUCTURED_SOURCE });
    expect(hoa?.coverageNote).toMatch(/No key-free structured source/);
    const trades = cov.find((c) => c.typeId === "trades");
    expect(trades?.status).toBe("not_ready");
    expect(trades?.actions).toEqual([...COVERAGE_ACTIONS]);
    // the plan for these types is still sources mode (school is ready) — never web or AI
    expect(t.discovery.plan({ ...EMPORIA, types: ["school", "hoa", "trades"] }).mode).toBe("sources");
    expect(t.discovery.plan({ ...EMPORIA, types: ["hoa", "trades"] }).mode).toBeNull();
  });

  it("T-SRC-04 search area: resolved → bbox + centre + relation + KS; 'Emporia, KS' / 'Emporia, Kansas' → city + state; 'Emporia' → needs_area", async () => {
    const t = await setup();
    expect(t.sources.area(EMPORIA)).toEqual({
      label: "Emporia, Kansas, US",
      bbox: { s: 38.317932, n: 38.440708, w: -96.242061, e: -96.140525 },
      centre: { lat: 38.4040054, lon: -96.181623 },
      osmRelationId: 129669,
      state: "KS",
      city: "emporia",
    });
    expect(t.sources.area({ location: "Emporia, KS" })).toEqual({ label: "Emporia, KS", state: "KS", city: "emporia" });
    expect(t.sources.area({ location: "Emporia, Kansas" })).toEqual({
      label: "Emporia, Kansas",
      state: "KS",
      city: "emporia",
    });
    expect(t.sources.area({ location: "Emporia" })).toEqual({ label: "Emporia" });
    await importDataset(t, "nces_ccd");
    const cov = t.sources.coverage({ location: "Emporia", types: ["school"] });
    expect(statusOf(cov, "school")).toMatchObject({
      nces_ccd: "needs_area",
      nces_pss: "needs_area",
      osm_extract: "needs_area",
    });
  });

  it("T-SRC-05 local query: bbox hits inside only; uncoded school matched by city with its label; radius applies haversine", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    seedRecords(t.store, [
      osm(9001, 38.4140054, -96.181623, { amenity: "school", name: "Inside One" }), // ~1.1 km north of the centre
      osm(9002, 38.4340054, -96.181623, { amenity: "school", name: "Inside Far" }), // ~3.3 km, inside the bbox
      osm(9003, 38.6, -96.0, { amenity: "school", name: "Outside School" }),
    ]);
    const src = t.sources.localSource("osm_extract");
    const sel = [{ typeId: "school", selector: {} }];
    const names = async (s: LocalRecordSource, area = t.sources.area(EMPORIA)) => {
      const out = await s.query(area, sel, new AbortController().signal);
      return out.kind === "ok" ? out.records.map((r) => r.name).sort() : out;
    };
    expect(await names(src)).toEqual(["Inside Far", "Inside One"]);
    expect(await names(src, t.sources.area({ ...EMPORIA, radiusKm: 2 }))).toEqual(["Inside One"]);
    const ccd = await t.sources
      .localSource("nces_ccd")
      .queryStored(t.sources.area(EMPORIA), sel, new AbortController().signal);
    const lowther = [...ccd.matches.values()].find((m) => m.record.name === "Lowther North Middle");
    expect(lowther?.record.lat).toBeUndefined();
    const r = await discover(t, { types: ["school"] });
    const low = prospects(t, r.value.prospectIds).find((p) => p.name === "Lowther North Middle");
    expect(r.value.badges?.[low?.id ?? -1]).toEqual([MATCHED_BY_CITY]);
    expect(t.sources.record(lowther?.record.id ?? -1).badges).toEqual([MATCHED_BY_CITY]);
  });

  it("T-SRC-06 cross-source merge: CCD 200519000001 + OSM way 2001 + node 1009 → 1 prospect, CCD primary, provenance dataset", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    seedRecords(t.store);
    const r = await discover(t, { types: ["school"] });
    expect(r.report.status).toBe("succeeded");
    const ehs = prospects(t, r.value.prospectIds).filter((p) => p.name === "Emporia High School");
    expect(ehs.length).toBe(1);
    const p = ehs[0] as NonNullable<(typeof ehs)[0]>;
    const links = t.store.repos.prospects.recordsOf(p.id).map((l) => [l.sourceId, l.sourceKey, l.role]);
    expect(links).toEqual([
      ["nces_ccd", "200519000001", "primary"],
      ["osm_extract", "node/1009", "merged"],
      ["osm_extract", "way/2001", "merged"],
    ]);
    expect(p).toMatchObject({ provenance: "dataset", website: "https://ehs.example/", mainPhone: "+16203412365" });
    expect(p.fieldSources).toMatchObject({ website: "nces_ccd", main_phone: "nces_ccd", name: "nces_ccd" });
  });

  it("T-SRC-07 cap and ordering: 120 records across 3 types, cap 50 → 50 round-robin, website first; more_available 70", async () => {
    const t = await setup();
    const recs: NormalisedRecord[] = [];
    const tags = {
      school: { amenity: "school" },
      church: { amenity: "place_of_worship" },
      dental: { amenity: "dentist" },
    };
    let id = 7000;
    for (const [type, tag] of Object.entries(tags)) {
      for (let i = 0; i < 40; i++) {
        const t2: Record<string, string> = { ...tag, name: `${type} ${String(i).padStart(2, "0")}` };
        if (i % 4 === 3) t2.website = `https://${type}${i}.example/`;
        recs.push(osm(++id, 38.41 + i * 0.0001, -96.19, t2));
      }
    }
    seedRecords(t.store, recs);
    const r = await discover(t, { types: ["dental", "church", "school"] });
    expect(r.value.prospectIds.length).toBe(50);
    const ps = prospects(t, r.value.prospectIds);
    expect(ps.slice(0, 6).map((p) => p.type)).toEqual(["school", "church", "dental", "school", "church", "dental"]);
    // website first within each type: the 10 records with a website (i = 3, 7, …) come before the rest
    expect(ps.filter((p) => p.type === "school").map((p) => p.website !== null)).toEqual([
      ...Array(10).fill(true),
      ...Array(7).fill(false),
    ]);
    expect(ps.find((p) => p.type === "school" && p.website === null)?.name).toBe("school 00");
    expect(t.store.repos.runs.get(r.value.runId)?.counts).toMatchObject({ inserted: 50, moreAvailable: 70 });
  });

  it("T-SRC-08 filters: closed / stale never; GNIS row included and labelled unless includeUnverified=false; chains only excluded on request", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    const main = seedRecords(t.store);
    const stale = seedRecords(t.store, [osm(9100, 38.41, -96.19, { amenity: "school", name: "Stale Academy" })]);
    expect(
      t.store.repos.records.markStaleNotInRun(
        "osm_extract",
        { region: "north-america/us/kansas" },
        main.importRunId,
        "2026-10-06T09:00:00.000Z",
      ),
    ).toBe(1);
    expect(stale.recordIds.length).toBe(1);
    const run = async () => {
      const r = await discover(t, { types: ["school", "food_drink"] });
      const ps = prospects(t, r.value.prospectIds);
      for (const id of r.value.prospectIds) t.store.repos.prospects.remove(id);
      return { names: ps.map((p) => p.name), badges: r.value.badges ?? {}, ps };
    };
    const a = await run();
    expect(a.names).not.toContain("Closed Valley School");
    expect(a.names).not.toContain("Stale Academy");
    expect(a.names).toContain("Burger Chain 123");
    const lyndon = a.ps.find((p) => p.name === "Lyndon Valley School");
    expect(a.badges[lyndon?.id ?? -1]).toEqual([UNVERIFIED_BADGE]);
    t.settings.update((c) => {
      c.sources.includeUnverified = false;
      c.sources.excludeChains = true;
    });
    const b = await run();
    expect(b.names).not.toContain("Lyndon Valley School");
    expect(b.names).not.toContain("Burger Chain 123");
    expect(b.names).toContain("Emporia High School");
  });

  it("T-SRC-09 no LLM; bounded enrichment: ≤ 10 official-site searches, the rest skipped_budget; feed sniff only with a website", async () => {
    const fetcher = new FakePageFetcher({ "https://ehs.example/": "<html><body>EHS</body></html>" });
    const t = await setup({ fetcher });
    seedRecords(t.store, [
      ...Array.from({ length: 12 }, (_, i) =>
        osm(8000 + i, 38.41, -96.19 + i * 0.001, { amenity: "school", name: `No Site ${i}` }),
      ),
      osm(8100, 38.42, -96.2, { amenity: "school", name: "Site School", website: "https://ehs.example/" }),
    ]);
    const plain = await discover(t, { types: ["school"] });
    expect(plain.report.status).toBe("succeeded");
    expect([t.c.llm.calls, t.c.search.requests.length]).toEqual([0, 0]);
    expect(fetcher.requests).toEqual(["https://ehs.example/"]);
    for (const id of plain.value.prospectIds) t.store.repos.prospects.remove(id);
    fetcher.requests.length = 0;

    await configureProviders(t, { llm: false, profile: false });
    t.settings.update((c) => {
      c.budgets.enrichmentLookups = 10;
    });
    const r = await discover(t, { types: ["school"] });
    expect(t.c.llm.calls).toBe(0);
    expect(t.c.search.requests.length).toBeLessThanOrEqual(10);
    const usage = t.store.repos.usage.forOperation(r.operationId);
    expect(usage.filter((u) => u.service === "search" && u.outcome !== "skipped_budget").length).toBe(
      t.c.search.requests.length,
    );
    expect(usage.filter((u) => u.outcome === "skipped_budget").length).toBe(3);
    expect(fetcher.requests.every((u) => u === "https://ehs.example/")).toBe(true);
    expect(t.store.repos.runs.get(r.value.runId)).toMatchObject({ searchProvider: "serper", promptVersion: null });
  });

  it("T-SRC-10 records browser: q=valley, q=penasco (diacritics folded); promote → prospect + link; again → 409 {existingId}", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    seedRecords(t.store);
    expect(t.sources.browse({ q: "valley" }).map((r) => r.name)).toContain("Lyndon Valley School");
    const pen = t.sources.browse({ q: "penasco" });
    expect(pen.map((r) => r.name)).toEqual(["Escuela Peñasco Elementary"]);
    expect(pen[0]?.statement.text).toMatch(/^Source: NCES Common Core of Data.*2025-26 preliminary\. Public domain/);
    const rec = pen[0] as NonNullable<(typeof pen)[0]>;
    const { prospectId } = t.sources.promote(rec.id);
    expect(t.store.repos.prospects.get(prospectId)).toMatchObject({
      name: "Escuela Peñasco Elementary",
      type: "school",
    });
    expect(t.store.repos.prospects.recordsOf(prospectId).map((l) => [l.recordId, l.role])).toEqual([
      [rec.id, "primary"],
    ]);
    const e = await errOf(() => t.sources.promote(rec.id));
    expect([e.httpStatus, e.kind, e.details]).toEqual([409, "duplicate", { existingId: prospectId }]);
    expect(t.sources.browse({ q: "penasco" })[0]?.linkedProspectId).toBe(prospectId);
    // an OSM row in the browser carries its badge
    const lyndon = t.sources.browse({ q: "lyndon" })[0];
    expect(lyndon?.osm).toEqual({ label: "OSM node 1001", url: "https://www.openstreetmap.org/node/1001" });
  });

  it("T-SRC-11 dataset contacts: IPEDS chief executive → dataset contact; a manual contact with the same key untouched", async () => {
    const t = await setup();
    await importDataset(t, "ipeds_hd");
    const rec = t.store.repos.records.findByKey("ipeds_hd", "999901");
    if (!rec) throw new Error("no IPEDS record");
    const { prospectId } = t.sources.promote(rec.id);
    const p = t.store.repos.prospects.get(prospectId);
    expect(p).toMatchObject({ type: "college", mainPhone: "+16205555000" });
    expect(t.store.repos.contacts.listFor(prospectId).map((c) => [c.name, c.title, c.provenance, c.verified])).toEqual([
      ["Pat Example", "President", "dataset", false],
    ]);
    // a prospect with a manual contact of the same key and its own phone: both untouched
    const manual = t.pipeline.create({ name: "ESU (manual)", type: "college", mainPhone: "+16205550000" });
    const cid = t.contacts.add(manual.id, { name: "Pat Example", title: "President", notes: "met at the fair" }).id;
    const before = t.store.repos.contacts.get(cid);
    t.store.transaction((tx) =>
      mergeIntoExisting(tx, manual.id, [{ recordId: rec.id, record: rec }], t.c.clock.nowIso()),
    );
    expect(t.store.repos.contacts.listFor(manual.id)).toEqual([before]);
    expect(t.store.repos.prospects.get(manual.id)?.mainPhone).toBe("+16205550000");
  });

  it("T-SRC-12 run logging: empty, partial (Overpass fails) → warning, all failed, cancelled — every row mode sources", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    // empty: a city with no records
    const e = await discover(t, { location: "Topeka, KS", resolved: null, types: ["school"] });
    expect(e.report.status).toBe("empty");
    expect(t.store.repos.runs.get(e.value.runId)).toMatchObject({
      status: "empty",
      mode: "sources",
      sources: ["nces_ccd"],
    });
    expect(t.store.repos.runs.get(e.value.runId)?.errorMessage).toMatch(
      /^No matching records in Topeka, KS for School/,
    );
    // Overpass opted in and failing; CCD succeeds
    t.sources.configureOverpass({ mode: "public", acknowledgePolicy: true });
    t.overpass.push({ kind: "error", message: "HTTP 504 from overpass-api.de", retryable: true });
    const partial = await discover(t, { types: ["school"] });
    expect(partial.report.status).toBe("succeeded");
    expect(partial.report.warnings.join(" ")).toMatch(/OpenStreetMap: HTTP 504/);
    expect(t.store.repos.runs.get(partial.value.runId)?.sources).toEqual(["nces_ccd", "osm_overpass"]);
    // every source fails: only Overpass is ready for `dental`
    t.overpass.push({ kind: "error", message: "HTTP 504", retryable: true });
    const failed = await discover(t, { types: ["dental"] });
    expect(failed.report.status).toBe("failed");
    expect(t.store.repos.runs.get(failed.value.runId)).toMatchObject({ status: "failed", sources: ["osm_overpass"] });
    // cancel mid-run (Overpass slow): no prospects, run cancelled
    t.overpass.delayMs = 5_000;
    t.overpass.push({ kind: "ok", records: [], truncated: false, warnings: [] });
    const s = await t.discovery.run({ ...EMPORIA, types: ["dental"], confirm: true });
    if (s.kind !== "started") throw new Error("not started");
    await new Promise((r) => setTimeout(r, 5));
    t.ops.cancel(s.operationId);
    const c = await s.done;
    expect(c.report.status).toBe("cancelled");
    const rows = t.store.repos.runs.list(10);
    expect(rows[0]).toMatchObject({ status: "cancelled", mode: "sources" });
    expect(rows.every((r) => r.mode === "sources" && r.sources.length > 0)).toBe(true);
    expect(t.store.repos.prospects.list({ trashed: "exclude", limit: 100 }).filter((p) => p.type === "dental")).toEqual(
      [],
    );
  });

  it("T-SRC-13 repeat run: 0 inserted, duplicates counted, a new run row", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    const a = await discover(t, { types: ["school"] });
    const b = await discover(t, { types: ["school"] });
    expect(b.value.runId).not.toBe(a.value.runId);
    expect(b.value.prospectIds).toEqual([]);
    expect(t.store.repos.runs.get(b.value.runId)?.counts).toMatchObject({
      inserted: 0,
      duplicate: a.value.prospectIds.length,
    });
  });

  it("T-SRC-14 nothing to run: 422 needs_coverage with coverage and actions; no run row, no operation, no network, no LLM", async () => {
    const t = await setup();
    const req = { location: "Emporia, KS", types: ["school", "church"] };
    const e = await errOf(t.discovery.run(req));
    expect([e.httpStatus, e.kind]).toEqual([422, "needs_coverage"]);
    const cov = (e.details as { coverage: { typeId: string; actions: string[] }[] }).coverage;
    expect(cov.map((c) => c.typeId)).toEqual(["school", "church"]);
    for (const c of cov) expect(c.actions).toEqual([...COVERAGE_ACTIONS]);
    expect(t.store.repos.runs.list(10)).toEqual([]);
    expect(t.ops.list()).toEqual([]);
    expect([
      t.c.downloader.requests.length,
      t.c.search.requests.length,
      t.c.fetcher.requests.length,
      t.c.llm.calls,
    ]).toEqual([0, 0, 0, 0]);
    const plan = t.discovery.plan(req);
    expect(plan.mode).toBeNull();
    expect(plan.coverage).toEqual(cov);
  });

  it("T-SRC-15 coverage with a resolved location equals the plan's; without it Overpass / datasets need an area", async () => {
    const t = await setup();
    t.sources.configureOverpass({ mode: "public", acknowledgePolicy: true });
    const withR = t.sources.coverage({ location: "Emporia", types: ["school"], resolved: RESOLVED });
    expect(statusOf(withR, "school")).toEqual({
      osm_extract: "not_imported",
      osm_overpass: "ready",
      nces_ccd: "not_imported",
      nces_pss: "not_imported",
    });
    expect(t.sources.area({ location: "Emporia", resolved: RESOLVED }).state).toBe("KS");
    const without = t.sources.coverage({ location: "Emporia", types: ["school"] });
    expect(statusOf(without, "school")).toEqual({
      osm_extract: "needs_area",
      osm_overpass: "needs_area",
      nces_ccd: "needs_area",
      nces_pss: "needs_area",
    });
    expect(t.discovery.plan({ location: "Emporia", types: ["school"], resolved: RESOLVED }).coverage).toEqual(withR);
    expect(t.discovery.plan({ location: "Emporia", types: ["school"], mode: "web" }).coverage).toEqual(without);
  });

  it("T-LIC-04 (service part) IRS caveats on church coverage and on BMF-backed church prospects", async () => {
    const t = await setup();
    await importDataset(t, "irs_bmf");
    const cov = t.sources.coverage({ ...EMPORIA, types: ["church"] });
    expect(cov[0]?.notes).toEqual(expect.arrayContaining([...IRS_CAVEATS]));
    const r = await discover(t, { types: ["church"] });
    const church = r.value.prospectIds[0] as number;
    expect(t.sources.prospectAttribution(church).caveats).toEqual([...IRS_CAVEATS]);
  });

  it("T-DS-13 discovery during an import reads committed rows only (no 409)", async () => {
    const t = await setup();
    await importDataset(t, "irs_bmf");
    const committed = t.store.repos.records.query({ sourceIds: ["irs_bmf"] }).length;
    const gate = new GatedDownloader(t.c.downloader);
    const svc = new DatasetsService({
      store: t.store,
      clock: t.c.clock,
      ops: t.ops,
      downloader: gate,
      adapters: createDatasetAdapters({ reader: t.reader, downloader: gate }),
      config: () => t.settings.current().datasets,
      redactor: t.c.redactor,
    });
    const imp = svc.importDataset("irs_bmf", { states: ["KS"] });
    await new Promise((r) => setTimeout(r, 5));
    expect(t.ops.isLocked("import")).toBe(true);
    const r = await discover(t, { types: ["church", "nonprofit", "civic_club"] });
    expect(r.report.status).toBe("succeeded");
    expect(r.value.prospectIds.length).toBeGreaterThan(0);
    expect(r.value.prospectIds.length).toBeLessThanOrEqual(committed);
    gate.release();
    expect((await imp.done).report.status).toBe("succeeded");
    expect(BMF_KS_URL).toMatch(/eo_ks\.csv$/);
  });
});

// ---------------------------------------------------------------- T-KIT-04 (LocalRecordSource)

const kitStores: { dispose(): void }[] = [];
afterEach(() => {
  for (const d of kitStores.splice(0)) d.dispose();
});

async function kitStore(records: NormalisedRecord[]): Promise<Store> {
  const db = await tempDb({ memory: true });
  kitStores.push(db);
  if (records.length > 0) seedRecords(db.store, records);
  return db.store;
}

prospectSourceContract(
  "LocalRecordSource (spec-M47)",
  async (s: SourceScenario) => {
    const schools = emporiaOsmRecords();
    switch (s) {
      case "ok":
        return new LocalRecordSource("osm_extract", await kitStore(schools));
      case "empty":
        return new LocalRecordSource("osm_extract", await kitStore([]));
      case "truncated":
        return new LocalRecordSource("osm_extract", await kitStore(schools), { maxRecords: 1 });
      case "needs_area":
      case "needs_opt_in":
      case "budget":
        return new LocalRecordSource("osm_extract", await kitStore(schools), { gate: () => s });
      case "error": {
        const store = await kitStore(schools);
        const broken = {
          ...store,
          repos: {
            ...store.repos,
            records: {
              ...store.repos.records,
              query: () => {
                throw new Error("database is locked");
              },
            },
          },
        } as unknown as Store;
        return new LocalRecordSource("osm_extract", broken);
      }
      case "slow":
        return new LocalRecordSource("osm_extract", await kitStore(schools), {
          pace: (signal) =>
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2_000);
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            }),
        });
    }
  },
  [{ typeId: "school", selector: { key: "amenity", values: ["school"] } }],
);

describe("T-KIT-04 LocalRecordSource never serves online sources (review F08)", () => {
  it("refuses osm_overpass / npi_registry", async () => {
    const store = await kitStore([]);
    expect(() => new LocalRecordSource("osm_overpass", store)).toThrow(/own source/);
    expect(() => new LocalRecordSource("npi_registry", store)).toThrow(/own source/);
    expect(EMPORIA_AREA.state).toBe("KS");
  });
});
