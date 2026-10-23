// Amendment A02 (review fixes of code review @0a0bdc0, orchestrator ruling D045): regression tests named after the
// review findings — F1 dedupe / merge keys in web and sources mode, F2 run finalisation after a failing COMMIT (sources
// discovery, CSV import, dataset import), F3 redaction of type-suggest failures + the OperationManager safety net, F4
// late enrichment writes after a cancel, F7 per-batch contact dedupe, F8 all-or-nothing type approval, F10 contacts
// late results, F11 within-run first-wins, CSV undo "edited", CSV match through linked records.
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import { osmElementToRecord } from "../../src/domain/osm/index.js";
import { Redactor } from "../../src/domain/redact/index.js";
import type { SearchRequest } from "../../src/ports/search.js";
import type { Store } from "../../src/ports/store.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import { OperationManager } from "../../src/services/operations/index.js";
import { SOURCES_DIR } from "../helpers/zip.js";
import { serveDatasets } from "../testkit/dataset-fixtures.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { SeqIds } from "../testkit/fake-misc.js";
import { FakePageFetcher } from "../testkit/fake-page-fetcher.js";
import { FakeResolver } from "../testkit/fake-resolver.js";
import { FakeSearch } from "../testkit/fake-search.js";
import { seedRecords } from "../testkit/seed-records.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});
const RESOLVED = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);
const LOC = "Springfield, IL";
const IP = "93.184.216.34";
const osm = (id: number, lat: number, lon: number, tags: Record<string, string>) =>
  osmElementToRecord("osm_extract", "node", id, tags, { lat, lon });

async function errOf(p: Promise<unknown> | (() => unknown)): Promise<ServiceError> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}

/** Makes the transaction that writes a `succeeded` run row fail at COMMIT time (the row update is rolled back). */
function failSuccessCommit(store: Store, which: "search" | "import"): void {
  const orig = store.transaction.bind(store);
  (store as { transaction: typeof orig }).transaction = ((fn, signal) =>
    orig((tx) => {
      const out = fn(tx);
      const newest = which === "search" ? tx.runs.list(1)[0]?.status : tx.importRuns.list({ limit: 1 })[0]?.status;
      if (newest === "succeeded") throw new Error("SQLITE_FULL: database or disk is full");
      return out;
    }, signal)) as typeof orig;
}

// ------------------------------------------------------------------------------------------------- web-mode helpers

interface Item {
  name: string;
  website: string;
  description?: string;
  source_ids?: string[];
}
async function webSetup(results: { title: string; link: string }[], hosts: string[]): Promise<TestServices> {
  const resolver = new FakeResolver(Object.fromEntries(hosts.map((h) => [h, [IP]])));
  const fetcher = new FakePageFetcher({}, resolver);
  const search = new FakeSearch("serper", {
    body: { organic: results.map((r, i) => ({ title: r.title, link: r.link, snippet: r.title, position: i + 1 })) },
  });
  const t = await createTestServices({ container: createTestContainer({ resolver, fetcher, search }) });
  live.push(t);
  await configureProviders(t);
  // no official-site lookups: every candidate keeps the website the AI cited (the review's web-mode path)
  t.settings.update((c) => {
    c.budgets.enrichmentLookups = 0;
  });
  return t;
}
const llmItems = (items: Item[]) =>
  FakeLlm.text(
    JSON.stringify({
      prospects: items.map((x, i) => ({
        name: x.name,
        type: "church",
        location: LOC,
        website: x.website,
        description: x.description ?? null,
        source_ids: x.source_ids ?? [`R${i + 1}`],
      })),
    }),
  );
async function webRun(t: TestServices) {
  const s = await t.discovery.run({ location: LOC, mode: "web", confirm: true, types: ["church"] });
  if (s.kind !== "started") throw new Error(`not started: ${s.kind}`);
  return s.done;
}

describe("A02 F1 (D045) dedupe keys: shared hosts and name-gated host collisions", () => {
  it("F1 web mode: two Facebook-page organisations are both saved; a district domain keeps differently named schools", async () => {
    const results = [
      { title: "First Baptist", link: "https://www.facebook.com/firstbaptistspringfield" },
      { title: "Lions Club", link: "https://facebook.com/lionsclubspringfield" },
      { title: "Lincoln Elementary", link: "https://district186.example/" },
      { title: "Walnut Middle School", link: "https://district186.example/" },
    ];
    const t = await webSetup(results, ["district186.example"]);
    t.c.llm.push(
      llmItems([
        { name: "First Baptist", website: "https://www.facebook.com/firstbaptistspringfield" },
        { name: "Lions Club", website: "https://facebook.com/lionsclubspringfield" },
        { name: "Lincoln Elementary", website: "https://district186.example/" },
        { name: "Walnut Middle School", website: "https://district186.example/" },
      ]),
    );
    const r = await webRun(t);
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    expect(r.report.counts).toMatchObject({ inserted: 4, duplicate: 0 });
    const names = t.pipeline
      .list({})
      .map((p) => p.name)
      .sort();
    expect(names).toEqual(["First Baptist", "Lincoln Elementary", "Lions Club", "Walnut Middle School"]);
    // a later run with the same organisations: every one is a duplicate (keys are stable)
    t.c.llm.push(
      llmItems([
        { name: "Lions Club", website: "https://facebook.com/lionsclubspringfield" },
        { name: "Walnut Middle School", website: "https://district186.example/" },
      ]),
    );
    const again = await webRun(t);
    expect(again.report.counts).toMatchObject({ inserted: 0, duplicate: 2 });
  });

  it("F1/F11 web mode within one run: first wins, sources merged; a same-host item of another name is kept", async () => {
    const results = [
      { title: "Grace Church", link: "https://grace.example/" },
      { title: "Grace Church events", link: "https://grace.example/events" },
      { title: "Grace Academy", link: "https://grace.example/academy" },
    ];
    const t = await webSetup(results, ["grace.example"]);
    t.c.llm.push(
      llmItems([
        { name: "Grace Church", website: "https://grace.example/", description: "first", source_ids: ["R1"] },
        { name: "GRACE CHURCH", website: "https://grace.example/", description: "second", source_ids: ["R2"] },
        { name: "Grace Academy", website: "https://grace.example/", description: "third", source_ids: ["R3"] },
      ]),
    );
    const r = await webRun(t);
    expect(r.report.counts).toMatchObject({ inserted: 2, duplicate: 0 });
    const ids = (r.value as { prospectIds: number[] }).prospectIds;
    const [church, academy] = ids.map((id) => t.store.repos.prospects.get(id));
    expect([church?.name, church?.description]).toEqual(["Grace Church", "first"]);
    expect(academy?.name).toBe("Grace Academy");
    const urls = (t.store.repos.prospects.sourcesOf(ids[0] as number) as { url: string }[]).map((s) => s.url).sort();
    expect(urls).toEqual(["https://grace.example/", "https://grace.example/events"]);
  });

  it("F1 sources mode: the review's R4 pair (two Facebook pages) and a shared school-district domain stay separate", async () => {
    const t = await createTestServices();
    live.push(t);
    seedRecords(t.store, [
      osm(9301, 38.41, -96.19, {
        amenity: "place_of_worship",
        name: "First Baptist",
        website: "https://www.facebook.com/firstbaptistemporia",
      }),
      osm(9302, 38.411, -96.191, {
        amenity: "place_of_worship",
        name: "Lions Club Chapel",
        website: "https://facebook.com/lionsclubemporia",
      }),
      osm(9303, 38.412, -96.192, { amenity: "school", name: "Lowther North", website: "https://usd253.example/" }),
      osm(9304, 38.413, -96.193, { amenity: "school", name: "Lowther South", website: "https://usd253.example/" }),
      // same host + matching name (token prefix) → the same organisation, merged
      osm(9305, 38.414, -96.194, { amenity: "school", name: "Lowther South Middle", website: "usd253.example" }),
    ]);
    const s = await t.discovery.run({
      location: "Emporia",
      resolved: RESOLVED,
      types: ["church", "school"],
      confirm: true,
    });
    if (s.kind !== "started") throw new Error("not started");
    const r = await s.done;
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    const names = (r.value as { prospectIds: number[] }).prospectIds
      .map((id) => t.store.repos.prospects.get(id)?.name)
      .sort();
    expect(names).toEqual(["First Baptist", "Lions Club Chapel", "Lowther North", "Lowther South"]);
    const south = t.store.repos.prospects
      .list({ trashed: "exclude", limit: 50 })
      .find((p) => p.name === "Lowther South");
    expect(t.store.repos.prospects.recordsOf(south?.id as number).map((l) => l.sourceKey)).toEqual([
      "node/9304",
      "node/9305",
    ]);
  });
});

describe("A02 F2 run rows are finalised `failed` when the success COMMIT fails", () => {
  it("F2 sources-mode discovery (review R1): the search_runs row ends `failed`, not `running`", async () => {
    const t = await createTestServices();
    live.push(t);
    seedRecords(t.store, [osm(9001, 38.41, -96.19, { amenity: "school", name: "Repro School" })]);
    failSuccessCommit(t.store, "search");
    const s = await t.discovery.run({ location: "Emporia", resolved: RESOLVED, types: ["school"], confirm: true });
    if (s.kind !== "started") throw new Error("not started");
    const r = await s.done;
    expect(r.report.status).toBe("failed");
    expect(r.report.error?.message).toMatch(/Saving the prospects failed: SQLITE_FULL/);
    expect(t.store.repos.runs.list(1)[0]).toMatchObject({ status: "failed", errorKind: "internal" });
    expect(t.pipeline.list({ trashed: "include" })).toHaveLength(0);
  });

  it("F2 CSV import (review R3): the import run ends `failed`, not `running`", async () => {
    const t = await createTestServices();
    live.push(t);
    const f = { path: path.join(SOURCES_DIR, "csv", "user-list-utf8-bom.csv"), fileName: "user-list-utf8-bom.csv" };
    const mapping = (await t.csvImport.preview(f)).mapping;
    failSuccessCommit(t.store, "import");
    const s = await t.csvImport.commit({ ...f, mapping });
    if (s.kind !== "started") throw new Error("not started");
    const r = await s.done;
    expect(r.report.status).toBe("failed");
    const run = t.store.repos.importRuns.list({ sourceId: "csv_import", limit: 1 })[0];
    expect(run).toMatchObject({ status: "failed", errorKind: "internal" });
    expect(run?.errorMessage).toMatch(/SQLITE_FULL/);
  });

  it("F2 dataset import: the import run ends `failed`, not `running`", async () => {
    const t = await createTestServices();
    live.push(t);
    serveDatasets(t.c.downloader);
    failSuccessCommit(t.store, "import");
    const r = await t.datasets.importDataset("nces_ccd", { states: ["KS"] }).done;
    expect(r.report.status).toBe("failed");
    const run = t.store.repos.importRuns.list({ sourceId: "nces_ccd", limit: 1 })[0];
    expect(run?.status).toBe("failed");
    expect(run?.errorMessage).toMatch(/SQLITE_FULL/);
  });
});

describe("A02 F3 redaction of operation reports", () => {
  it("F3 type-suggest provider error (review R5): redacted and cut at 500 characters (spec-R117)", async () => {
    const t = await createTestServices();
    live.push(t);
    await configureProviders(t);
    const secret = "sk-ant-api03-SENTINEL-A02-0001";
    await t.settings.setSecret("llm:anthropic", secret);
    t.c.llm.push({
      kind: "raw",
      raw: {
        stopReason: "error",
        text: "",
        errorMessage: `401 invalid x-api-key ${secret} ${"x".repeat(800)}`,
        status: 401,
      },
    });
    const r = await (await t.suggest.suggest()).done;
    const msg = r.report.error?.message ?? "";
    expect(r.report.status).toBe("failed");
    expect(msg).not.toContain(secret);
    expect(msg).toContain("***");
    expect(Array.from(msg).length).toBeLessThanOrEqual(501);
  });

  it("F3 safety net: OperationManager redacts error, step and warning texts of every final report", async () => {
    const redactor = new Redactor();
    const secret = "SENTINEL-OPS-SECRET-42";
    redactor.register(secret);
    const ops = new OperationManager({ clock: new FakeClock(), ids: new SeqIds(), redactor });
    const r = await ops.start("discover", async () => ({
      report: {
        status: "failed" as const,
        counts: {},
        steps: [{ step: "x", outcome: "error" as const, message: `step ${secret}` }],
        warnings: [`warn ${secret}`],
        error: { kind: "provider_error", message: `boom ${secret}` },
      },
    })).done;
    expect(JSON.stringify(r.report)).not.toContain(secret);
    expect(r.report.error?.message).toBe("boom ***");
  });
});

describe("A02 F4 / F10 late results after a cancel are never written", () => {
  it("F4 sources-mode enrichment (review R2): a search answer after the cancel writes nothing", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => undefined;
    const enteredP = new Promise<void>((r) => {
      entered = r;
    });
    const late = new FakeSearch("serper", async (req: SearchRequest) => {
      entered();
      await gate; // a slow adapter that answers after the cancel (ignores the signal)
      return {
        kind: "ok" as const,
        results: [
          {
            id: "R1",
            title: "Late School - Official Website",
            snippet: "Late School Emporia",
            url: "https://lateschool.example/",
            kind: "organic" as const,
            provider: "serper" as const,
            sourceTag: "serper",
            query: req.query,
            rank: 1,
            retrievedAt: "2026-10-06T08:00:00.000Z",
          },
        ],
      };
    });
    const t = await createTestServices({ container: createTestContainer({ search: late }) });
    live.push(t);
    await configureProviders(t, { llm: false, profile: false });
    seedRecords(t.store, [osm(9002, 38.41, -96.19, { amenity: "school", name: "Late School" })]);
    const s = await t.discovery.run({ location: "Emporia", resolved: RESOLVED, types: ["school"], confirm: true });
    if (s.kind !== "started") throw new Error("not started");
    await enteredP;
    t.ops.cancel(s.operationId);
    const r = await s.done;
    release();
    for (let i = 0; i < 20; i++) await new Promise((x) => setTimeout(x, 5));
    expect(r.report.status).toBe("cancelled");
    const p = t.store.repos.prospects.list({ trashed: "exclude", limit: 10 }).find((x) => x.name === "Late School");
    expect(p?.website).toBeNull();
    expect(p?.fieldSources.website).toBeUndefined();
    expect(t.store.repos.runs.list(1)[0]?.searchProvider).toBeNull();
  });

  it("F10 contacts: an LLM answer after the cancel saves no contact and no feed", async () => {
    const filler = "The Springfield School welcomes families and community members. ".repeat(4);
    const home = `<html><body><h1>Springfield School</h1><p>${filler}</p><a href="/calendar.ics">Calendar</a></body></html>`;
    const resolver = new FakeResolver({ "school.example": [IP] });
    const fetcher = new FakePageFetcher({ "https://school.example/": home }, resolver);
    const t = await createTestServices({ container: createTestContainer({ resolver, fetcher }) });
    live.push(t);
    await configureProviders(t, { search: false });
    const id = t.pipeline.create({ name: "Springfield School", website: "https://school.example/" }).id;
    let cancelled: () => void = () => undefined;
    const cancelledP = new Promise<void>((r) => {
      cancelled = r;
    });
    t.c.llm.push(async () => {
      await cancelledP;
      return FakeLlm.text(
        JSON.stringify({
          contacts: [{ name: "Pat Example", title: "Principal", email: null, phone: null }],
          general: null,
        }),
      );
    });
    const s = await t.contacts.find(id);
    for (let i = 0; i < 50 && t.c.llm.calls === 0; i++) await new Promise((x) => setTimeout(x, 2));
    t.ops.cancel(s.operationId);
    cancelled();
    const r = await s.done;
    expect(r.report.status).toBe("cancelled");
    expect(t.store.repos.contacts.listFor(id)).toEqual([]);
    expect(t.store.repos.prospects.get(id)?.calendarFeedUrl).toBeNull();
  });
});

describe("A02 F7 / F8 batches", () => {
  it("F7 contacts: one person twice in one answer is one new contact (nulls filled from the second)", async () => {
    const filler = "The Springfield School welcomes families and community members. ".repeat(4);
    const home = `<html><body><h1>Springfield School</h1><p>${filler}</p><p>Pat Example pat@school.example (217) 555-0123</p></body></html>`;
    const resolver = new FakeResolver({ "school.example": [IP] });
    const fetcher = new FakePageFetcher({ "https://school.example/": home }, resolver);
    const t = await createTestServices({ container: createTestContainer({ resolver, fetcher }) });
    live.push(t);
    await configureProviders(t, { search: false });
    const id = t.pipeline.create({ name: "Springfield School", website: "https://school.example/" }).id;
    t.c.llm.push(
      FakeLlm.text(
        JSON.stringify({
          contacts: [
            { name: "Pat Example", title: null, email: "pat@school.example", phone: null },
            { name: "Pat Example", title: "Principal", email: "PAT@school.example", phone: "(217) 555-0123" },
          ],
          general: null,
        }),
      ),
    );
    const r = await (await t.contacts.find(id)).done;
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    expect(r.value).toMatchObject({ inserted: 1, updated: 0, unchanged: 0 });
    expect(r.value?.contactIds).toHaveLength(1);
    const cs = t.store.repos.contacts.listFor(id);
    expect(cs.map((c) => [c.name, c.title, c.email])).toEqual([["Pat Example", "Principal", "pat@school.example"]]);
  });

  it("F8 type approval is all-or-nothing: a conflicting item saves nothing and names the failing item", async () => {
    const t = await createTestServices();
    live.push(t);
    const before = t.catalogue.mappings().length;
    const e = await errOf(() =>
      t.suggest.approve([
        {
          action: "new_type",
          type_id: "pottery_studio",
          label: "Pottery studio",
          plural_label: "Pottery studios",
          web_queries: ["pottery studios"],
          osm_tags: [{ key: "craft", values: ["pottery"] }],
        },
        {
          action: "new_type",
          type_id: "school",
          label: "School",
          plural_label: "Schools",
          web_queries: [],
          osm_tags: [],
        },
      ]),
    );
    expect(e.httpStatus).toBe(409);
    expect(e.message).toMatch(/nothing was saved/);
    expect(e.details).toMatchObject({ failedItem: 1, saved: [] });
    expect(t.catalogue.list().some((x) => x.id === "pottery_studio")).toBe(false);
    expect(t.catalogue.mappings().length).toBe(before);
  });
});

describe("A02 F11 CSV import gaps (surviving mutations M13, M14)", () => {
  const UTF8 = { path: path.join(SOURCES_DIR, "csv", "user-list-utf8-bom.csv"), fileName: "user-list-utf8-bom.csv" };

  it("F11 undo keeps an edited prospect (updated_at ≠ created_at) with reason 'edited' (spec-R250)", async () => {
    const t = await createTestServices();
    live.push(t);
    const mapping = (await t.csvImport.preview(UTF8)).mapping;
    const s = await t.csvImport.commit({ ...UTF8, mapping });
    if (s.kind !== "started") throw new Error("not started");
    const v = (await s.done).value as { runId: number; created: number[] };
    const edited = v.created[0] as number;
    t.c.clock.advance(60_000);
    t.pipeline.patch(edited, { description: "Edited by hand" });
    const u = t.csvImport.undo(v.runId, { removeProspects: true });
    expect(u.keptProspects).toEqual([{ id: edited, name: "Emporia High School", reason: "edited" }]);
    expect(u.removedProspects.sort()).toEqual(v.created.slice(1).sort());
  });

  it("F11 DB match through a prospect's linked record (spec-R249): the record's phone matches, the prospect's own fields do not", async () => {
    const t = await createTestServices();
    live.push(t);
    const seeded = seedRecords(t.store, [
      osm(9401, 38.41, -96.19, { amenity: "cafe", name: "Cafe Ole Downtown", phone: "+1 620 555 0140" }),
    ]);
    const pid = t.pipeline.create({ name: "Ole Coffee Co", type: "other" }).id;
    const recordId = seeded.recordIds[0] as number;
    t.store.repos.prospects.linkRecords(pid, [{ recordId, role: "primary" }], t.c.clock.nowIso());
    const mapping = (await t.csvImport.preview(UTF8)).mapping;
    const m = await t.csvImport.matches({ ...UTF8, mapping });
    expect(m).toEqual([{ row: 2, name: "Café Olé", prospectId: pid, by: "phone" }]);
  });
});
