// Live smoke 2026-10-06: regression tests on trimmed REAL-SHAPE captures of the key-free sources
// (test/fixtures/sources/live/, README there). Each test pins a defect the first live run found against the
// synthetic fixtures — the live shape is served through the FakeDownloader (no network) and imported through the
// real DatasetsService, adapters and TabularReader.
import { afterEach, describe, expect, it } from "vitest";
import {
  bmfUrl,
  CCD_PINNED,
  ccdListingUrl,
  EDGE_BASE,
  EDGE_PINNED,
  EPOSTCARD_URL,
  IPEDS_URL,
  PSS_URL,
  USGS_LAYERS_V1,
  usgsQueryUrl,
} from "../../src/adapters/datasets/index.js";
import { osmElementToRecord } from "../../src/domain/osm/index.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import { fixtureBytes, zipStored } from "../helpers/zip.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import { seedRecords } from "../testkit/seed-records.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});

const L = "live/";
/** The directory ZIP URLs the live 2025-26 listing names (lower-case `/ccd/data/zip/`, unlike `CCD_BASE`). */
const LIVE_SCH = `https://nces.ed.gov/ccd/data/zip/${CCD_PINNED.school}`;
const LIVE_LEA = `https://nces.ed.gov/ccd/data/zip/${CCD_PINNED.lea}`;

async function setup(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  const d = t.c.downloader;
  d.serve(ccdListingUrl(41), { fixture: `${L}nces_ccd/ccd-listing-41.json` });
  d.serve(ccdListingUrl(40), { fixture: `${L}nces_ccd/ccd-listing-40.json` });
  d.serve(LIVE_SCH, {
    bytes: zipStored({
      "ccd_sch_029_2526_w_0a_050626.csv": fixtureBytes(`${L}nces_ccd/ccd_sch_029_2526_w_0a_050626.trimmed.csv`),
    }),
  });
  d.serve(LIVE_LEA, {
    bytes: zipStored({
      "ccd_lea_029_2526_w_0a_050626.csv": fixtureBytes(`${L}nces_ccd/ccd_lea_029_2526_w_0a_050626.trimmed.csv`),
    }),
  });
  d.serve(EDGE_BASE + EDGE_PINNED.school, {
    bytes: zipStored({
      "EDGE_GEOCODE_PUBLICSCH_2425.TXT": fixtureBytes(`${L}nces_ccd/EDGE_GEOCODE_PUBLICSCH_2425.trimmed.TXT`),
    }),
  });
  d.serve(EDGE_BASE + EDGE_PINNED.lea, {
    bytes: zipStored({
      "EDGE_GEOCODE_PUBLICLEA_2425.TXT": fixtureBytes(`${L}nces_ccd/EDGE_GEOCODE_PUBLICLEA_2425.trimmed.TXT`),
    }),
  });
  d.serve(PSS_URL, { bytes: zipStored({ "pss2324_pu.csv": fixtureBytes(`${L}nces_pss/pss2324_pu.trimmed.csv`) }) });
  d.serve(IPEDS_URL, { bytes: zipStored({ "hd2025.csv": fixtureBytes(`${L}ipeds_hd/hd2025.trimmed.csv`) }) });
  d.serve(bmfUrl("KS"), { fixture: `${L}irs_bmf/eo_ks.trimmed.csv`, lastModified: "Mon, 07 Sep 2026 04:12:24 GMT" });
  d.serve(EPOSTCARD_URL, {
    lastModified: "Mon, 05 Oct 2026 10:10:20 GMT",
    bytes: zipStored({
      "data-download-epostcard.txt": fixtureBytes(`${L}irs_990n/data-download-epostcard.trimmed.txt`),
    }),
  });
  for (const layer of USGS_LAYERS_V1) {
    const f =
      layer === 3
        ? `${L}usgs_structures/layer3_ks_offset0_count3.json`
        : layer === 16
          ? `${L}usgs_structures/layer16_ks_emporia.json`
          : undefined;
    d.serve(usgsQueryUrl(layer, "KS", 0), f ? { fixture: f } : { bytes: new TextEncoder().encode('{"features":[]}') });
  }
  // the live first page says exceededTransferLimit: true with 3 < 2 000 features → the adapter must fetch offset 3
  d.serve(usgsQueryUrl(3, "KS", 3), { fixture: `${L}usgs_structures/layer3_ks_offset586.json` });
  return t;
}

const imp = (t: TestServices, source: string) => t.datasets.importDataset(source, { states: ["KS"] }).done;
const recs = (t: TestServices, source: Parameters<TestServices["store"]["repos"]["records"]["findByKey"]>[0]) =>
  t.store.repos.records.query({ sourceIds: [source] });
const types = (t: TestServices, id: number) => t.store.repos.records.typesOf(id).map((x) => x.orgTypeId);
const counts = (t: TestServices, source: string) => {
  const r = t.datasets.history({ sourceId: source })[0];
  return [r?.rowsIn, r?.rowsUpserted, r?.rowsRejected];
};

describe("live shapes (smoke 2026-10-06)", () => {
  it("LIVE-USGS-01 lowercase ArcGIS attribute keys are read; exceededTransferLimit pages are followed", async () => {
    const t = await setup();
    const r = await imp(t, "usgs_structures");
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    // before the fix: every live row was rejected (no NAME / PERMANENT_IDENTIFIER in lowercase attributes)
    expect(counts(t, "usgs_structures")).toEqual([7, 7, 0]);
    const all = recs(t, "usgs_structures");
    expect(all.map((x) => x.name).sort()).toEqual([
      "Belle Plaine Post Office",
      "Bennington Post Office",
      "Emporia Fire Department Station 1",
      "Emporia Fire Department Station 2",
      "Linn Post Office",
      "Mulvane Post Office",
      "Protection Post Office",
    ]);
    const fire = all.find((x) => x.name === "Emporia Fire Department Station 1");
    expect(fire).toMatchObject({ city: "Emporia", state: "KS", postcode: "66801", codes: { layer: 16, fcode: 74026 } });
    expect(fire?.street).toBeTruthy();
    expect(fire?.lat).toBeCloseTo(38.4, 1);
    expect(fire?.lon).toBeCloseTo(-96.18, 1);
    expect(types(t, fire?.id ?? -1)).toEqual(["public_safety"]);
    expect(fire?.extra?.vintage).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("LIVE-CCD-01 live listing → absolute fileURLs; EDGE LEA layout (34 fields) joins; FM/PW/MH agencies stay out of KS", async () => {
    const t = await setup();
    const r = await imp(t, "nces_ccd");
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    expect(r.report.warnings).toEqual([]); // before: "EDGE_GEOCODE_PUBLICLEA_2425.zip: join skipped (… 34 != 23)"
    const run = t.datasets.history({ sourceId: "nces_ccd" })[0];
    expect(run?.url).toBe(LIVE_SCH);
    expect(run?.vintage).toBe(CCD_PINNED.vintage);
    // 4 KS schools + 2 KS LEAs; before the fix the PW / MH / FM agencies (no US state code) were imported too
    expect(counts(t, "nces_ccd")).toEqual([6, 6, 0]);
    const all = recs(t, "nces_ccd");
    expect(all.every((x) => x.state === "KS")).toBe(true);
    expect(all.some((x) => /Palau|Marshall|Micronesia/.test(x.name))).toBe(false);
    const usd = all.find((x) => x.sourceKey === "2005940");
    expect(usd).toMatchObject({ name: "Emporia", city: "Emporia", countyFips: "20111" });
    expect(usd?.lat).toBeCloseTo(38.4, 1);
    expect(usd?.website).toMatch(/^https?:\/\/www\.usd253\.org\//);
    expect(types(t, usd?.id ?? -1)).toEqual(["school_district"]);
    const high = all.find((x) => x.sourceKey === "200594000226");
    expect(high).toMatchObject({ name: "Emporia High", status: "open", countyFips: "20111" });
    expect(high?.phone).toMatch(/^\+1620\d{7}$/);
    expect(types(t, high?.id ?? -1)).toEqual(["school"]);
  });

  it("LIVE-IPEDS-01 national file scoped on STABBR before normalising: rejects count only KS rows; IALIAS split on |", async () => {
    const t = await setup();
    expect((await imp(t, "ipeds_hd")).report.status).toBe("succeeded");
    // trimmed file: 3 active KS, 1 inactive KS, 1 inactive CA, 3 FM / PW / MH. Before: [8, 6, 2] incl. the islands
    expect(counts(t, "ipeds_hd")).toEqual([4, 3, 1]);
    const all = recs(t, "ipeds_hd");
    expect(all.map((x) => x.sourceKey).sort()).toEqual(["154642", "155025", "155052"]);
    const esu = all.find((x) => x.sourceKey === "155025");
    expect(esu).toMatchObject({ name: "Emporia State University", city: "Emporia", state: "KS" });
    expect(esu?.website).toMatch(/emporia\.edu/);
    expect(esu?.contactName).toBeTruthy();
    expect(types(t, esu?.id ?? -1)).toEqual(["college"]);
  });

  it("LIVE-IPEDS-02 multi-valued IALIAS becomes several alternative names", async () => {
    const t = await setup();
    const a = (await import("../../src/adapters/datasets/index.js")).createDatasetAdapters({
      reader: t.reader,
      downloader: t.c.downloader,
    });
    const rec = a
      .get("ipeds_hd")
      ?.normalise(
        { UNITID: "243638", INSTNM: "College of Micronesia-FSM", IALIAS: "COM-FSM|COMFSM| Sharks ", CYACTIVE: "1" },
        { url: IPEDS_URL, kind: "zip" },
      );
    expect(rec?.altNames).toEqual(["COM-FSM", "COMFSM", "Sharks"]);
  });

  it("LIVE-PSS-01 national PSS file: only KS rows count", async () => {
    const t = await setup();
    expect((await imp(t, "nces_pss")).report.status).toBe("succeeded");
    expect(counts(t, "nces_pss")).toEqual([2, 2, 0]);
    const names = recs(t, "nces_pss").map((x) => x.name);
    expect(names.sort()).toEqual(["EMPORIA CHRISTIAN SCHOOL", "SACRED HEART SCHOOL"]);
    for (const x of recs(t, "nces_pss")) {
      expect(x.lat).toBeCloseTo(38.4, 1);
      expect(types(t, x.id)).toEqual(["school"]);
    }
  });

  it("LIVE-990N-01 a few malformed 990-N rows (unescaped | in the website field) no longer skip the whole join", async () => {
    const t = await setup();
    const r = await imp(t, "irs_bmf");
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    expect(r.report.warnings).toEqual([]); // before: "join skipped (schema_drift: field count 27 != 26)"
    expect(counts(t, "irs_bmf")).toEqual([10, 10, 0]);
    const by = (ein: string) => t.store.repos.records.findByKey("irs_bmf", ein);
    // a real 990-N website + principal officer (officer name synthetic: see live/scrub.py)
    expect(by("204364310")).toMatchObject({
      website: "https://ksathletictrainers.org/",
      contactName: "Jordan Sample",
      contactTitle: "Principal Officer",
    });
    // junk in the website field ("N/A", "K of C 3067") is dropped, the officer is kept
    expect(by("237086754")?.website).toBeUndefined();
    expect(by("237086754")?.contactName).toBe("MORGAN SAMPLE");
    expect(by("237542058")?.website).toBeUndefined();
    // churches: X20 NTEE and blank NTEE with FOUNDATION 10
    for (const ein of ["204152450", "431622001", "480623889"]) expect(types(t, by(ein)?.id ?? -1)).toContain("church");
  });

  it("LIVE-REMOVE-01 remove then import re-imports unchanged files (was: 'Up to date' over an empty scope)", async () => {
    const t = await setup();
    expect((await imp(t, "irs_bmf")).report.status).toBe("succeeded");
    // unchanged validators, records present: still up to date (no download)
    const again = await imp(t, "irs_bmf");
    expect(again.value?.runs[0]?.message).toBe("Up to date");
    expect(t.datasets.remove("irs_bmf", { states: ["KS"] }, { confirm: true })).toMatchObject({ removed: 10 });
    expect(recs(t, "irs_bmf")).toEqual([]);
    const back = await imp(t, "irs_bmf");
    expect(back.report.status).toBe("succeeded");
    expect(back.value?.runs[0]?.errorKind).toBeUndefined();
    expect(back.value?.runs[0]?.rowsUpserted).toBe(10);
    expect(recs(t, "irs_bmf").length).toBe(10);
    // the content-unchanged (sha) shortcut is also bypassed after a removal
    t.c.downloader.serve(EPOSTCARD_URL, {
      bytes: zipStored({
        "data-download-epostcard.txt": fixtureBytes(`${L}irs_990n/data-download-epostcard.trimmed.txt`),
      }),
    });
    expect(t.datasets.remove("irs_bmf", { states: ["KS"] }, { confirm: true })).toMatchObject({ removed: 10 });
    expect((await imp(t, "irs_bmf")).report.status).toBe("succeeded");
    expect(recs(t, "irs_bmf").length).toBe(10);
  });

  it("LIVE-REMOVE-02 a stateless record leaked by an earlier import belongs to that run's state scope (remove cleans it)", async () => {
    const t = await setup();
    expect((await imp(t, "ipeds_hd")).report.status).toBe("succeeded");
    const run = t.store.repos.importRuns.lastSucceeded("ipeds_hd", { state: "KS" });
    const a = (await import("../../src/adapters/datasets/index.js")).createDatasetAdapters({
      reader: t.reader,
      downloader: t.c.downloader,
    });
    // what the pre-fix import stored for Palau Community College: no state (PW is not a US state code)
    const leaked = a
      .get("ipeds_hd")
      ?.normalise(
        { UNITID: "243647", INSTNM: "Palau Community College", CITY: "Koror", STABBR: "PW", CYACTIVE: "1" },
        { url: IPEDS_URL, kind: "zip" },
      );
    expect(leaked?.state).toBeUndefined();
    t.store.transaction((tx) =>
      tx.records.upsertBatch(run?.id ?? -1, [leaked as NonNullable<typeof leaked>], "2026-10-06T12:00:00.000Z"),
    );
    expect(t.store.repos.records.countLive("ipeds_hd", { state: "KS" })).toBe(4);
    expect(t.store.repos.records.countLive("ipeds_hd", { state: "TX" })).toBe(0);
    expect(t.datasets.remove("ipeds_hd", { states: ["KS"] }, { confirm: true })).toMatchObject({ removed: 4 });
    expect(t.store.repos.records.query({ sourceIds: ["ipeds_hd"], includeStale: true })).toEqual([]);
  });

  it("LIVE-D046-01 the live USGS fire stations merge with their address-less OSM copies; other names stay apart", async () => {
    const t = await setup();
    expect((await imp(t, "usgs_structures")).report.status).toBe("succeeded");
    const usgs = recs(t, "usgs_structures");
    const s1 = usgs.find((r) => r.name === "Emporia Fire Department Station 1");
    const s2 = usgs.find((r) => r.name === "Emporia Fire Department Station 2");
    if (!s1?.lat || !s1.lon || !s2?.lat || !s2.lon) throw new Error("live USGS stations without coordinates");
    const node = (id: number, lat: number, lon: number, tags: Record<string, string>) =>
      osmElementToRecord("osm_extract", "node", id, tags, { lat, lon });
    // as seen live: the OSM copies (imported from GNIS) carry no address; one ≈ 90 m, one ≈ 140 m away
    seedRecords(t.store, [
      node(9001, s1.lat + 0.0008, s1.lon, { amenity: "fire_station", name: "Emporia Fire Department Station 1" }),
      node(9002, s2.lat, s2.lon + 0.0016, { amenity: "fire_station", name: "Emporia Fire Department Station 2" }),
      node(9003, s1.lat + 0.00009, s1.lon, { amenity: "police", name: "Emporia Police Department" }),
    ]);
    const s = await t.discovery.run({
      location: "Emporia",
      resolved: toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]),
      types: ["public_safety"],
      mode: "sources",
      confirm: true,
    });
    if (s.kind !== "started") throw new Error(`not started: ${s.kind}`);
    const r = await s.done;
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    const ids = (r.value as { prospectIds: number[] }).prospectIds;
    const rows = ids.map((id) => {
      const p = t.store.repos.prospects.get(id);
      return [p?.name, t.store.repos.prospects.recordsOf(id).length, p?.address ?? null];
    });
    expect(rows.sort()).toEqual([
      ["Emporia Fire Department Station 1", 2, expect.stringContaining("120 East 5th Avenue")],
      ["Emporia Fire Department Station 2", 2, expect.stringContaining("1427 Industrial Road")],
      ["Emporia Police Department", 1, null],
    ]);
  });
});
