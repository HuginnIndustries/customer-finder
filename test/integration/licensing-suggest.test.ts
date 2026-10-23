// MS18 (A01): licensing / attribution / export notices (spec-R241, R252…R256; M28 extension), type suggestions
// (spec-M50; spec-R217…R219) and the record-seeded website (spec-R211; M24) — T-LIC-01…T-LIC-07 (service level),
// T-SUG-02, T-SUG-05, T-SUG-06, T-SUG-07, T-CONT-19.
import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteStore } from "../../src/adapters/sqlite/index.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import { PROFILE_REQUIRED_MESSAGE } from "../../src/domain/prompts/index.js";
import { ExportEnvelopeSchema, ODBL_STATEMENT, ODBL_WARNING } from "../../src/services/export/index.js";
import {
  OSM_ADD_PLACE,
  OSM_COPYRIGHT_URL,
  OSM_CREDIT,
  OSM_SMALL_BUSINESS_NOTE,
  OSM_VOLUNTEER_NOTE,
  UNVERIFIED_BADGE,
} from "../../src/services/sources/index.js";
import { NO_NEW_TYPES_MESSAGE } from "../../src/services/type-suggest/index.js";
import { serveDatasets } from "../testkit/dataset-fixtures.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { FakePageFetcher } from "../testkit/fake-page-fetcher.js";
import { FakeResolver } from "../testkit/fake-resolver.js";
import { seedRecords } from "../testkit/seed-records.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";

const IP = "93.184.216.34";
const FILLER = "Emporia High School welcomes families and community members to learn about our programs. ".repeat(3);
const EHS_HOME = `<html><body><h1>Emporia High School</h1><p>${FILLER}</p><a href="/contact">Contact</a></body></html>`;
const EHS_CONTACT = `<html><body><h1>Contact</h1><p>${FILLER}</p><p>Principal: Dana Example — dana@ehs.example</p></body></html>`;

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});

async function setup(): Promise<TestServices> {
  const resolver = new FakeResolver({ "ehs.example": [IP] });
  const fetcher = new FakePageFetcher(
    { "https://ehs.example/": EHS_HOME, "https://ehs.example/contact": EHS_CONTACT },
    resolver,
  );
  const t = await createTestServices({ container: createTestContainer({ resolver, fetcher }) });
  live.push(t);
  serveDatasets(t.c.downloader);
  return t;
}
async function importDataset(t: TestServices, source: string) {
  const r = await t.datasets.importDataset(source, { states: ["KS"] }).done;
  expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
}
const recordId = (
  t: TestServices,
  source: Parameters<TestServices["store"]["repos"]["records"]["findByKey"]>[0],
  key: string,
) => {
  const r = t.store.repos.records.findByKey(source, key);
  if (!r) throw new Error(`no record ${source}:${key}`);
  return r.id;
};
/** EHS: CCD 200519000001 + OSM way 2001 + node 1009 merged into one prospect (CCD primary). */
async function ehsProspect(t: TestServices): Promise<number> {
  await importDataset(t, "nces_ccd");
  seedRecords(t.store, undefined, { vintage: "2026-10-04T20:20:21Z" });
  const r = await t.discovery.run({ location: "Emporia, KS", types: ["school"], confirm: true });
  if (r.kind !== "started") throw new Error("not started");
  const v = (await r.done).value as { prospectIds: number[] };
  const id = v.prospectIds.find((p) => t.store.repos.prospects.get(p)?.name === "Emporia High School");
  if (id === undefined) throw new Error("no EHS prospect");
  return id;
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

describe("MS18 licensing and attribution", () => {
  it("T-LIC-01 OSM credit: views with OSM rows carry the credit, note and per-row badge; views without none", async () => {
    const t = await setup();
    const ehs = await ehsProspect(t);
    const credit = { text: OSM_CREDIT, url: OSM_COPYRIGHT_URL, note: OSM_VOLUNTEER_NOTE };
    expect(OSM_COPYRIGHT_URL).toBe("https://www.openstreetmap.org/copyright");
    expect(OSM_VOLUNTEER_NOTE).toBe("Mapped by volunteers; may be incomplete or outdated");
    // prospect detail
    const a = t.sources.prospectAttribution(ehs);
    expect(a.osmCredit).toEqual(credit);
    expect(a.badges).toContainEqual({ label: "OSM way 2001", url: "https://www.openstreetmap.org/way/2001" });
    // results
    expect(t.sources.osmCreditForProspects([ehs])).toEqual(credit);
    // records browser
    const rows = t.sources.browse({ q: "emporia high" });
    expect(t.sources.osmCreditFor(rows.map((r) => r.sourceId))).toEqual(credit);
    // a view without OSM rows: no credit
    const lowther = t.store.repos.prospects
      .list({ trashed: "exclude", limit: 50 })
      .find((p) => p.name === "Lowther North Middle")?.id as number;
    expect(t.sources.prospectAttribution(lowther)).toMatchObject({ osmCredit: null, badges: [] });
    expect(t.sources.osmCreditFor(t.sources.browse({ q: "penasco" }).map((r) => r.sourceId))).toBeNull();
    expect(t.sources.osmCreditForProspects([lowther])).toBeNull();
  });

  it("T-LIC-02 export notices: OSM-backed export → warning, sources/licence columns, ATTRIBUTION text, JSON attribution; none without", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    const plain = t.sources.promote(recordId(t, "nces_ccd", "200519000003"), { type: "school" });
    expect(t.exporter.notice()).toEqual({ containsOsm: false, warning: null, attributionFile: null });
    expect(t.exporter.allJson().attribution.map((a) => a.text)).toEqual(["Source: NCES Common Core of Data"]);
    // an OSM-backed prospect: Lyndon Valley School (OSM primary)
    seedRecords(t.store, undefined, { vintage: "2026-10-04T20:20:21Z" });
    const lyndon = t.sources.promote(recordId(t, "osm_extract", "node/1001")).prospectId;
    const n = t.exporter.notice();
    expect(n.containsOsm).toBe(true);
    expect(n.warning).toBe(ODBL_WARNING);
    expect(n.attributionFile?.split("\n")).toEqual([
      ODBL_STATEMENT,
      `Exported: ${t.c.clock.nowIso()}`,
      "OpenStreetMap data as of: 2026-10-04T20:20:21Z",
      ODBL_WARNING,
      "",
    ]);
    const csv = t.exporter.prospectsCsv();
    const header = csv.split("\r\n")[0]?.split(",") ?? [];
    expect(header.slice(-2)).toEqual(["sources", "licence"]);
    const row = csv.split("\r\n").find((l) => l.includes("Lyndon Valley School")) ?? "";
    expect(row).toContain("osm_extract:node/1001");
    expect(row.endsWith(",ODbL-1.0")).toBe(true);
    const json = t.exporter.allJson();
    expect(ExportEnvelopeSchema.safeParse(json).success).toBe(true);
    const osmEntry = json.attribution.find((a) => a.source === "osm_extract");
    expect(osmEntry).toMatchObject({
      text: `${ODBL_STATEMENT}. ${ODBL_WARNING}`,
      licence: "ODbL-1.0",
      data_timestamp: "2026-10-04T20:20:21Z",
    });
    // the single-prospect notice follows the prospect
    expect(t.exporter.notice({ prospectId: plain.prospectId }).containsOsm).toBe(false);
    expect(t.exporter.notice({ prospectId: lyndon }).containsOsm).toBe(true);
  });

  it("T-LIC-03 vintage and publisher statements for CCD-, BMF- and USGS-backed prospects", async () => {
    const t = await setup();
    for (const s of ["nces_ccd", "irs_bmf", "usgs_structures"]) await importDataset(t, s);
    const ccd = t.sources.promote(recordId(t, "nces_ccd", "200519000003")).prospectId;
    const bmfRec = t.store.repos.records.query({ sourceIds: ["irs_bmf"] })[0];
    const usgsRec = t.store.repos.records.query({ sourceIds: ["usgs_structures"] })[0];
    const bmf = t.sources.promote(bmfRec?.id ?? -1).prospectId;
    const usgs = t.sources.promote(usgsRec?.id ?? -1).prospectId;
    const text = (id: number) => t.sources.prospectAttribution(id).statements.map((s) => s.text);
    expect(text(ccd)).toEqual([
      "Source: NCES Common Core of Data: public schools and districts (with EDGE geocodes) (U.S. Department of Education, National Center for Education Statistics), 2025-26 preliminary. Public domain (U.S. federal data)",
    ]);
    expect(text(bmf)[0]).toMatch(
      /^Source: IRS Exempt Organizations Business Master File \(\+ Form 990-N\) \(Internal Revenue Service\), .+\. U\.S\. federal data; no licence terms published$/,
    );
    expect(text(usgs)[0]).toMatch(
      /^Source: USGS National Map: Structures \(U\.S\. Geological Survey\), .+\. Public domain \(U\.S\. federal data\)$/,
    );
  });

  it("T-LIC-05 coverage messages: GNIS row 'Unverified (2009 import)'; trades via OSM small-business note + add link; hoa note", async () => {
    const t = await setup();
    seedRecords(t.store);
    const gnis = t.sources.record(recordId(t, "osm_extract", "node/1001"));
    expect(gnis.badges).toEqual([UNVERIFIED_BADGE]);
    const cov = t.sources.coverage({ location: "Emporia, KS", types: ["trades", "hoa"] });
    expect(cov.find((c) => c.typeId === "trades")?.notes).toEqual(
      expect.arrayContaining([
        "Typically sparse in OSM; home-based contractors are usually absent.",
        OSM_SMALL_BUSINESS_NOTE,
        OSM_ADD_PLACE,
      ]),
    );
    expect(OSM_SMALL_BUSINESS_NOTE).toBe(
      "OSM lists only a fraction of small businesses in small US towns (one study: 18.6%)",
    );
    expect(cov.find((c) => c.typeId === "hoa")?.notes?.[0]).toBe(
      "No key-free structured source: use web search or import a list.",
    );
  });

  it("T-LIC-06 excludeOsmValues: website from OSM blanked, phone from CCD kept, sources still name osm_extract:way/2001", async () => {
    const t = await setup();
    await importDataset(t, "nces_ccd");
    seedRecords(t.store);
    // a CCD record without a website + the OSM way that has one → website from OSM, phone from CCD
    const ccd = t.store.repos.records.findByKey("nces_ccd", "200519000001");
    const way = t.store.repos.records.findByKey("osm_extract", "way/2001");
    if (!ccd || !way) throw new Error("fixtures missing");
    const id = t.store.transaction((tx) => {
      const pid = tx.prospects.insertIfNew(
        {
          name: ccd.name,
          type: "school",
          location: "Emporia, KS",
          description: null,
          eventName: null,
          eventDate: null,
          eventDateText: null,
          website: "https://ehs.example/",
          calendarFeedUrl: null,
          mainEmail: null,
          mainPhone: "+16203412365",
          address: null,
          provenance: "dataset",
          fieldSources: { name: "nces_ccd", website: "osm_extract", main_phone: "nces_ccd", location: "nces_ccd" },
          searchRunId: null,
          dedupeKey: "host:ehs.example",
        },
        t.c.clock.nowIso(),
      ) as number;
      tx.prospects.linkRecords(
        pid,
        [
          { recordId: ccd.id, role: "primary" },
          { recordId: way.id, role: "merged" },
        ],
        t.c.clock.nowIso(),
      );
      return pid;
    });
    const [header = [], cells = []] = parse(t.exporter.prospectsCsv({ excludeOsmValues: true })) as string[][];
    const cell = (c: string) => cells[header.indexOf(c)];
    // the phone keeps the formula guard of spec-R197 (a leading + is prefixed with ')
    expect([cell("website"), cell("main_phone"), cell("name")]).toEqual(["", "'+16203412365", "Emporia High School"]);
    expect(cell("sources")).toBe("nces_ccd:200519000001; osm_extract:way/2001");
    const j = t.exporter.prospectJson(id, { excludeOsmValues: true }).prospects[0] as Record<string, unknown>;
    expect([j.website, j.main_phone]).toEqual([null, "+16203412365"]);
    expect(t.exporter.notice({ excludeOsmValues: true }).containsOsm).toBe(false);
    expect(t.exporter.notice().containsOsm).toBe(true);
    // without the option the value is exported
    expect(t.exporter.prospectsCsv()).toContain("https://ehs.example/");
  });

  it("T-LIC-07 records immutable: every source_records row hashes the same after find-contacts, a draft and edits", async () => {
    const t = await setup();
    await configureProviders(t, { search: false });
    const id = await ehsProspect(t);
    const hash = () =>
      createHash("sha256")
        .update(JSON.stringify((t.store as SqliteStore).db.prepare("SELECT * FROM source_records ORDER BY id").all()))
        .digest("hex");
    const before = hash();
    t.c.llm.push(
      FakeLlm.text(
        JSON.stringify({
          contacts: [
            {
              name: "Dana Example",
              title: "Principal",
              email: "dana@ehs.example",
              phone: null,
              source_url: "https://ehs.example/contact",
            },
          ],
          general: { email: "office@ehs.example", phone: null, address: null },
        }),
      ),
    );
    expect((await (await t.contacts.find(id)).done).report.status).toBe("succeeded");
    const contact = t.contacts.list(id).find((c) => c.name === "Dana Example");
    t.c.llm.push(FakeLlm.text(JSON.stringify({ subject: "Signs for EHS", body: "Hello Dana" })));
    const g = await (await t.outreach.generate(id, contact?.id ?? null)).done;
    expect(g.report.status).toBe("succeeded");
    t.outreach.save(id, {
      subject: "Signs for EHS",
      body: "Hello Dana",
      contactId: contact?.id ?? null,
      origin: "manual",
    });
    t.pipeline.patch(id, { name: "EHS (edited)", notes: "call in spring", website: "https://other.example/" });
    expect(hash()).toBe(before);
  });
});

describe("MS18 record-seeded website (spec-R211, M24)", () => {
  it("T-CONT-19 a prospect promoted from OSM way 2001 → Find contacts fetches https://ehs.example/ first; no search call", async () => {
    const t = await setup();
    await configureProviders(t, { search: true });
    seedRecords(t.store);
    const { prospectId } = t.sources.promote(recordId(t, "osm_extract", "way/2001"));
    expect(t.store.repos.prospects.get(prospectId)).toMatchObject({
      website: "https://ehs.example/",
      provenance: "osm",
    });
    t.c.llm.push(FakeLlm.text(JSON.stringify({ contacts: [], general: null })));
    await (await t.contacts.find(prospectId)).done;
    const fetched = (t.c.fetcher as FakePageFetcher).requests;
    expect(fetched[0]).toBe("https://ehs.example/");
    expect(t.c.search.requests).toEqual([]);
  });
});

describe("MS18 type suggestions (spec-M50)", () => {
  const suggestion = (id: string, extra: Record<string, unknown> = {}) => ({
    type_id: id,
    label: id.replace(/_/g, " "),
    rationale: "They buy signs.",
    web_queries: [`${id.replace(/_/g, " ")} near me`, `${id.replace(/_/g, " ")} directory`],
    osm_tags: [],
    ...extra,
  });

  it("T-SUG-02 profile required: empty offering → config_error 'Describe your business …'; no LLM call", async () => {
    const t = await setup();
    await configureProviders(t, { profile: false, search: false });
    const e = await errOf(t.suggest.suggest());
    expect([e.kind, e.message]).toEqual(["config_error", PROFILE_REQUIRED_MESSAGE]);
    expect(t.c.llm.calls).toBe(0);
    expect(t.ops.list()).toEqual([]);
  });

  it("T-SUG-05 outcomes: 401 names the AI provider; empty list → 'No new types suggested'; prose → 'could not be read'", async () => {
    const t = await setup();
    await configureProviders(t, { search: false });
    t.c.llm.push({
      kind: "raw",
      raw: { stopReason: "error", text: "", errorMessage: "401 invalid x-api-key", status: 401 },
    });
    const a = await (await t.suggest.suggest()).done;
    expect([a.report.status, a.report.error?.message]).toEqual([
      "failed",
      "AI provider error (anthropic): 401 invalid x-api-key",
    ]);
    expect(JSON.stringify(a.report)).not.toContain(NO_NEW_TYPES_MESSAGE);
    t.c.llm.push(FakeLlm.text(JSON.stringify({ suggestions: [] })));
    const b = await (await t.suggest.suggest()).done;
    expect([b.report.status, b.report.steps[0]?.message]).toEqual(["empty", NO_NEW_TYPES_MESSAGE]);
    t.c.llm.push(FakeLlm.text("Sure! Gyms and dance studios would be great customers."));
    const c = await (await t.suggest.suggest()).done;
    expect([c.report.status, c.report.error?.message]).toEqual(["failed", "The AI response could not be read"]);
  });

  it("T-SUG-06 approval: nothing saved before approval; #1 and edited #2 saved as suggested with templates + OSM mappings; #3 absent", async () => {
    const t = await setup();
    await configureProviders(t, { search: false });
    seedRecords(t.store);
    const before = t.catalogue.list().length;
    t.c.llm.push(
      FakeLlm.text(
        JSON.stringify({
          suggestions: [
            suggestion("sign_buyers", { osm_tags: ["craft=sign_maker"] }),
            suggestion("yoga_studios", { osm_tags: ["leisure=fitness_centre"] }),
            suggestion("bakeries", { osm_tags: ["shop=bakery"] }),
          ],
        }),
      ),
    );
    const r = await (await t.suggest.suggest()).done;
    expect(r.report.status).toBe("succeeded");
    const items = (r.value as { suggestions: Record<string, unknown>[] }).suggestions;
    expect(items.map((s) => s.type_id)).toEqual(["sign_buyers", "yoga_studios", "bakeries"]);
    expect(t.catalogue.list().length).toBe(before);
    const edited = { ...items[1], label: "Yoga studio", plural_label: "Yoga studios" };
    const res = t.suggest.approve([items[0], edited]);
    expect(res).toMatchObject({ created: ["sign_buyers", "yoga_studios"], reclassify: "started" });
    await t.catalogue.idle();
    const a = t.catalogue.getType("sign_buyers");
    expect([a.origin, a.templates.map((x) => x.template), a.mappings.map((m) => m.sourceId)]).toEqual([
      "suggested",
      ["sign buyers near me", "sign buyers directory"],
      ["osm_overpass", "osm_extract"],
    ]);
    const b = t.catalogue.getType("yoga_studios");
    expect([b.label, b.pluralLabel, b.origin]).toEqual(["Yoga studio", "Yoga studios", "suggested"]);
    expect(t.catalogue.list().some((x) => x.id === "bakeries")).toBe(false);
    expect(t.ops.list().some((o) => o.kind === "reclassify")).toBe(true);
    // the extract mapping classified the seeded fitness centre (Prairie Yoga) under the new type
    expect(t.store.repos.records.query({ typeIds: ["yoga_studios"] }).map((x) => x.name)).toEqual(["Prairie Yoga"]);
    // an approval that fails validation saves nothing
    const e = await errOf(() => t.suggest.approve([{ ...items[2], web_queries: ["bad {{x}}"] }]));
    expect(e.httpStatus).toBe(422);
    expect(t.catalogue.list().some((x) => x.id === "bakeries")).toBe(false);
  });

  it("T-SUG-07 metered: one api_usage row operation_kind suggest_types, service llm, tokens", async () => {
    const t = await setup();
    await configureProviders(t, { search: false });
    t.c.llm.push(
      FakeLlm.text(JSON.stringify({ suggestions: [suggestion("sign_buyers")] }), { input: 120, output: 45 }),
    );
    const s = await t.suggest.suggest();
    await s.done;
    expect(
      t.store.repos.usage
        .forOperation(s.operationId)
        .map((u) => [u.operationKind, u.service, u.inputTokens, u.outputTokens]),
    ).toEqual([["suggest_types", "llm", 120, 45]]);
  });
});
