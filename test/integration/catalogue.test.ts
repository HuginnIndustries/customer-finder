// MS18 (A01): catalogue mappings, re-classification queue, coverage view, restore built-ins (spec-M22 extension) —
// T-CAT-05…T-CAT-12 (service level; the pure parts of T-CAT-06 / T-CAT-12 are in test/unit/source-domain.test.ts).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { createDatasetAdapters } from "../../src/adapters/datasets/index.js";
import { NAME_PATTERN_MESSAGE, NO_STRUCTURED_SOURCE, OSM_NOT_KEPT_MESSAGE } from "../../src/domain/catalogue/index.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import { osmElementToRecord } from "../../src/domain/osm/index.js";
import type { MappingRow } from "../../src/ports/store.js";
import { CatalogueService } from "../../src/services/catalogue/index.js";
import { DatasetsService } from "../../src/services/datasets/index.js";
import { OperationManager } from "../../src/services/operations/index.js";
import { serveDatasets } from "../testkit/dataset-fixtures.js";
import { GatedDownloader } from "../testkit/fake-downloader.js";
import { FilePendingStore } from "../testkit/pending-store.js";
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
async function errOf(p: () => unknown): Promise<ServiceError> {
  try {
    await p();
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}
const typedAs = (t: TestServices, typeId: string) =>
  t.store.repos.records
    .query({ typeIds: [typeId] })
    .map((r) => r.name)
    .sort();
const reclassifyOps = (t: TestServices) => t.ops.list().filter((o) => o.kind === "reclassify");

// ---------------------------------------------------------------- §Type catalogue (generated table) renderer

function renderSelector(sourceId: string, s: Record<string, unknown>): string {
  if (sourceId === "osm_extract") {
    const tag = (k: unknown, v: unknown) => `${k}=${(v as string[]).join("/")}`;
    let out = tag(s.key, s.values);
    for (const a of (s.and as { key: string; values: string[] }[] | undefined) ?? []) out += `+${tag(a.key, a.values)}`;
    if (s.name_regex) out += ` name~/${s.name_regex}/`;
    if (s.exclude_values) out += ` (not ${(s.exclude_values as string[]).join("/")})`;
    return out;
  }
  const v = (x: unknown): string =>
    Array.isArray(x) ? x.map((y) => (Array.isArray(y) ? y.join("+") : String(y))).join("/") : String(x);
  return `${sourceId} ${Object.entries(s)
    .map(([k, x]) => `${k}=${v(x)}`)
    .join(", ")}`;
}

function specCatalogueTable(): Map<
  string,
  { label: string; templates: number; osm: string; datasets: string; note: string }
> {
  const spec = readFileSync(path.resolve(import.meta.dirname, "../../docs/spec/reimplementation-spec.md"), "utf8");
  const start = spec.indexOf("### Type catalogue (spec-R212");
  const rows = spec
    .slice(start)
    .split("\n")
    .filter((l) => l.startsWith("| `"));
  const out = new Map<string, { label: string; templates: number; osm: string; datasets: string; note: string }>();
  for (const row of rows) {
    const cells = row
      .replaceAll("\\|", "\u{e000}")
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim().replaceAll("\u{e000}", "|"));
    const [id, label, tpl, osm, ds, note] = cells as [string, string, string, string, string, string];
    out.set(id.replace(/`/g, ""), { label, templates: Number(tpl.split(":")[0]), osm, datasets: ds, note });
    if (id === "`other`") break;
  }
  return out;
}

describe("MS18 catalogue mappings (spec-M22 A01)", () => {
  it("T-CAT-05 expanded seed: 33 types, 70 templates incl. the 22 v1, ≥ 2 per type, mappings equal §Type catalogue", async () => {
    const t = await setup();
    const types = t.catalogue.list();
    expect(types.length).toBe(33);
    expect(types.reduce((n, x) => n + x.templates.length, 0)).toBe(70);
    for (const x of types) if (x.id !== "other") expect(x.templates.length, x.id).toBeGreaterThanOrEqual(2);
    expect(t.store.repos.catalogue.listMappings().length).toBe(98);
    const table = specCatalogueTable();
    expect([...table.keys()]).toEqual(types.map((x) => x.id));
    for (const x of types) {
      const row = table.get(x.id);
      const osm = x.mappings.filter((m) => m.sourceId === "osm_extract");
      const overpass = x.mappings.filter((m) => m.sourceId === "osm_overpass");
      // every OSM selector is mirrored for Overpass
      expect(overpass.map((m) => m.selector)).toEqual(osm.map((m) => m.selector));
      const ds = x.mappings.filter((m) => m.sourceId !== "osm_extract" && m.sourceId !== "osm_overpass");
      const render = (ms: MappingRow[]) =>
        ms.length === 0 ? "—" : ms.map((m) => renderSelector(m.sourceId, m.selector)).join("; ");
      expect({ label: x.label, templates: x.templates.length, osm: render(osm), datasets: render(ds) }, x.id).toEqual({
        label: row?.label,
        templates: row?.templates,
        osm: row?.osm,
        datasets: row?.datasets,
      });
      expect(x.coverageNote ?? "—", x.id).toBe(row?.note);
    }
  });

  it("T-CAT-06 mapping validation: Overpass tag saved; building=yes for the extract 422; bad key / NTEE 422 with fields; web_search 422", async () => {
    const t = await setup();
    t.catalogue.addType({
      id: "sign_makers",
      label: "Sign maker",
      pluralLabel: "Sign makers",
      templates: ["sign makers", "sign shops"],
    });
    const ok = t.catalogue.addMapping("sign_makers", {
      sourceId: "osm_overpass",
      selector: { key: "craft", values: ["sign_maker"] },
    });
    expect(ok.saved).toMatchObject({
      orgTypeId: "sign_makers",
      sourceId: "osm_overpass",
      selector: { key: "craft", values: ["sign_maker"] },
    });
    const e1 = await errOf(() =>
      t.catalogue.addMapping("sign_makers", {
        sourceId: "osm_extract",
        selector: { key: "building", values: ["yes"] },
      }),
    );
    expect([e1.httpStatus, e1.message]).toEqual([422, OSM_NOT_KEPT_MESSAGE]);
    const e2 = await errOf(() =>
      t.catalogue.addMapping("sign_makers", { sourceId: "osm_overpass", selector: { key: "Foo Bar" } }),
    );
    expect(e2.httpStatus).toBe(422);
    expect(e2.fields?.map((f) => f.path)).toEqual(expect.arrayContaining(["selector.key"]));
    const e3 = await errOf(() =>
      t.catalogue.addMapping("sign_makers", { sourceId: "irs_bmf", selector: { ntee_prefix: ["X2!"] } }),
    );
    expect(e3.httpStatus).toBe(422);
    expect(e3.fields?.some((f) => f.path.startsWith("selector.ntee_prefix"))).toBe(true);
    const e4 = await errOf(() =>
      t.catalogue.addMapping("sign_makers", { sourceId: "web_search", selector: { q: "signs" } }),
    );
    expect(e4.httpStatus).toBe(422);
    expect(t.catalogue.getType("sign_makers").mappings.length).toBe(1);
  });

  it("T-CAT-07 re-classification: a dentist mapping on a custom type → records appear; deleted → they disappear; one op per source", async () => {
    const t = await setup();
    seedRecords(t.store);
    seedRecords(t.store, [
      osmElementToRecord(
        "osm_extract",
        "node",
        9500,
        { amenity: "dentist", name: "Smile Dental" },
        { lat: 38.41, lon: -96.19 },
      ),
    ]);
    t.catalogue.addType({
      id: "dental_practice",
      label: "Dental practice",
      pluralLabel: "Dental practices",
      templates: ["dentists", "dental offices"],
    });
    const added = t.catalogue.addMapping("dental_practice", {
      sourceId: "osm_extract",
      selector: { key: "amenity", values: ["dentist"] },
    });
    expect(added.reclassify).toBe("started");
    await t.catalogue.idle();
    expect(typedAs(t, "dental_practice")).toEqual(["Smile Dental"]);
    expect(typedAs(t, "dental")).toEqual(["Smile Dental"]); // the seeded mapping still classifies too
    const ops1 = reclassifyOps(t);
    expect(ops1.length).toBe(1);
    expect(ops1[0]?.report).toMatchObject({ status: "succeeded", counts: { classified: expect.any(Number) } });
    const removed = t.catalogue.deleteMapping(added.saved?.id ?? -1);
    expect(removed.reclassify).toBe("started");
    await t.catalogue.idle();
    expect(typedAs(t, "dental_practice")).toEqual([]);
    expect(reclassifyOps(t).length).toBe(2);
    // a type deletion re-classifies its sources too
    t.catalogue.addMapping("dental_practice", {
      sourceId: "osm_extract",
      selector: { key: "amenity", values: ["dentist"] },
    });
    await t.catalogue.idle();
    expect(t.catalogue.deleteType("dental_practice").reclassify).toBe("started");
    await t.catalogue.idle();
    expect(
      t.store.repos.records.typesOf(t.store.repos.records.findByKey("osm_extract", "node/9500")?.id ?? -1),
    ).toEqual([{ orgTypeId: "dental", via: "mapping" }]);
  });

  it("T-CAT-08 coverage view: hoa shows its note and 'no structured source'; school shows nces_pss: disabled", async () => {
    const t = await setup();
    t.sources.setEnabled("nces_pss", false);
    const cov = t.sources.coverage({ location: "Emporia, KS", types: ["school", "hoa"] });
    const hoa = cov.find((c) => c.typeId === "hoa");
    expect(hoa?.notes).toEqual([
      "No key-free structured source: use web search or import a list.",
      NO_STRUCTURED_SOURCE,
    ]);
    const school = cov.find((c) => c.typeId === "school");
    expect(school?.sources.find((s) => s.sourceId === "nces_pss")?.status).toBe("disabled");
  });

  it("T-CAT-09 one type drives every source: web plan uses the school templates; sources plan lists OSM, CCD and PSS selectors", async () => {
    const t = await setup();
    seedRecords(t.store);
    for (const s of ["nces_ccd", "nces_pss"]) {
      expect((await t.datasets.importDataset(s, { states: ["KS"] }).done).report.status).toBe("succeeded");
    }
    const loc = { location: "Emporia, KS", types: ["school"] };
    const web = t.discovery.plan({ ...loc, mode: "web" });
    expect(web.queries.map((q) => q.template)).toEqual([
      "high schools",
      "school district",
      "middle schools elementary schools",
    ]);
    const src = t.discovery.plan({ ...loc, mode: "sources" });
    expect(src.sources?.local.map((l) => [l.sourceId, l.selectors.map((s) => s.selector)])).toEqual([
      ["osm_extract", [{ key: "amenity", values: ["school"] }]],
      ["nces_ccd", [{ file: "school" }]],
      ["nces_pss", [{ all: true }]],
    ]);
    expect(src.queries).toEqual([]);
  });

  it("T-CAT-10 restore built-ins: deleted veterinary comes back with templates + mappings; edited school label kept", async () => {
    const t = await setup();
    const vet = t.catalogue.getType("veterinary");
    t.catalogue.deleteType("veterinary");
    await t.catalogue.idle();
    t.catalogue.updateType("school", { label: "K-12 school" });
    const r = t.catalogue.restoreBuiltins();
    expect(r).toMatchObject({ types: ["veterinary"], templates: 2, mappings: 2, reclassify: "started" });
    await t.catalogue.idle();
    const back = t.catalogue.getType("veterinary");
    expect([
      back.label,
      back.templates.map((x) => x.template),
      back.mappings.map((m) => [m.sourceId, m.selector]),
    ]).toEqual([vet.label, vet.templates.map((x) => x.template), vet.mappings.map((m) => [m.sourceId, m.selector])]);
    expect(t.catalogue.getType("school").label).toBe("K-12 school");
    // idempotent: a second restore inserts nothing
    expect(t.catalogue.restoreBuiltins()).toMatchObject({ types: [], templates: 0, mappings: 0, reclassify: "none" });
  });

  it("T-CAT-11 mapping edit during an import: saved + queued (no 409), pending shown, runs after the import; a restart re-queues it", async () => {
    const t = await setup();
    const dir = mkdtempSync(path.join(tmpdir(), "cf-pending-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const file = path.join(dir, "state", "reclassify-pending.json");
    const pending = new FilePendingStore(file);
    const catalogue = new CatalogueService({ store: t.store, ops: t.ops, pending });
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
    const bmf = () => catalogue.mappings({ sourceId: "irs_bmf" })[0] as MappingRow;

    // (a) the queue runs after the import finishes
    const imp = svc.importDataset("irs_bmf", { states: ["KS"] });
    await new Promise((r) => setTimeout(r, 5));
    const res = catalogue.updateMapping(bmf().id, { enabled: false });
    expect([res.reclassify, res.saved?.enabled]).toEqual(["queued", false]);
    expect(catalogue.pendingSources()).toEqual(new Set(["irs_bmf"]));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(["irs_bmf"]);
    expect(reclassifyOps(t)).toEqual([]);
    gate.release();
    expect((await imp.done).report.status).toBe("succeeded");
    await new Promise((r) => setTimeout(r, 0));
    await catalogue.idle();
    expect(reclassifyOps(t).length).toBe(1);
    expect(catalogue.pendingSources().size).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);

    // (b) stop the app while the import runs; a restart re-queues the pending source
    const gate2 = new GatedDownloader(t.c.downloader);
    const svc2 = new DatasetsService({
      store: t.store,
      clock: t.c.clock,
      ops: t.ops,
      downloader: gate2,
      adapters: createDatasetAdapters({ reader: t.reader, downloader: gate2 }),
      config: () => t.settings.current().datasets,
      redactor: t.c.redactor,
    });
    const imp2 = svc2.importDataset("irs_bmf", { states: ["KS"] });
    await new Promise((r) => setTimeout(r, 5));
    expect(catalogue.updateMapping(bmf().id, { enabled: true }).reclassify).toBe("queued");
    catalogue.stop();
    t.ops.cancelAll();
    expect((await imp2.done).report.status).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(["irs_bmf"]);
    const ops2 = new OperationManager({ clock: t.c.clock, ids: t.c.ids });
    const restarted = new CatalogueService({ store: t.store, ops: ops2, pending: new FilePendingStore(file) });
    expect(restarted.resumePending().reclassify).toBe("started");
    await restarted.idle();
    expect(
      ops2
        .list()
        .filter((o) => o.kind === "reclassify")
        .map((o) => o.report?.status),
    ).toEqual(["succeeded"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
  });

  it("T-CAT-12 name patterns are literal: 'Rotary|Lions' saved; '(a+)+$', 'Rot.*', 201 chars → 422 'Use words separated by |'", async () => {
    const t = await setup();
    t.catalogue.addType({ id: "clubs", label: "Club", pluralLabel: "Clubs", templates: ["clubs", "service clubs"] });
    const sel = (name_regex: string) => ({
      sourceId: "osm_overpass",
      selector: { key: "club", values: ["*"], name_regex },
    });
    expect(t.catalogue.addMapping("clubs", sel("Rotary|Lions")).saved?.selector).toMatchObject({
      name_regex: "Rotary|Lions",
    });
    for (const bad of ["(a+)+$", "Rot.*", `${"a".repeat(40)}|`.repeat(5).slice(0, 201).padEnd(201, "b")]) {
      const e = await errOf(() => t.catalogue.addMapping("clubs", sel(bad)));
      expect([e.httpStatus, e.message], bad).toEqual([422, NAME_PATTERN_MESSAGE]);
    }
    // classification through the saved literal pattern: case-insensitive substring
    seedRecords(t.store, [
      osmElementToRecord(
        "osm_extract",
        "node",
        9600,
        { club: "social", name: "Emporia LIONS Club" },
        { lat: 38.41, lon: -96.19 },
      ),
    ]);
    t.catalogue.addMapping("clubs", {
      sourceId: "osm_extract",
      selector: { key: "club", values: ["*"], name_regex: "Rotary|Lions" },
    });
    await t.catalogue.idle();
    expect(typedAs(t, "clubs")).toEqual(["Emporia LIONS Club"]);
  });
});
