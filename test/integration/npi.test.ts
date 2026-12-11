// MS20 exit gate (part c): the NPI Registry online source (spec-M46, spec-R245, R246) — T-NPI-01..05 and T-KIT-04 for
// the real adapter. Answers come from an undici MockAgent on npiregistry.cms.hhs.gov (net connect disabled) or a
// 127.0.0.1 stub (the hanging answer of the cancel case); pacing runs on a FakeClock that advances on short sleeps.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  NPI_TRUNCATED_WARNING,
  NpiSource,
  npiPageUrl,
  npiResultToRecord,
} from "../../src/adapters/npi-registry/index.js";
import { isServiceError, type SearchArea } from "../../src/domain/model/index.js";
import type { SourceSelector } from "../../src/ports/sources.js";
import type { Store } from "../../src/ports/store.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import { EMPORIA_AREA, prospectSourceContract, type SourceScenario } from "../contract/prospect-source.js";
import type { FakeClock } from "../testkit/fake-clock.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import { type ApiHandler, MockApi, startStubApi } from "../testkit/mock-api.js";
import { createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";

const ORIGIN = "https://npiregistry.cms.hhs.gov";
const CLINIC_JSON = readFileSync(
  path.resolve(import.meta.dirname, "../fixtures/sources/datasets/npi_registry/api-city-state-clinic.json"),
  "utf8",
);
/** Live capture 2026-10-06: `?version=2.1&enumeration_type=NPI-2&city=Emporia&state=KS&taxonomy_description=Dentist&limit=200&skip=0`. */
const LIVE_DENTIST = readFileSync(
  path.resolve(import.meta.dirname, "../fixtures/sources/shapes/npi_registry/api-emporia-ks-dentist.json"),
  "utf8",
);
const RESOLVED = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

const tile = (typeId: string, d: string): SourceSelector => ({ typeId, selector: { taxonomy_description: d } });
const CLINIC = tile("healthcare", "Clinic*");
const DENTIST = tile("dental", "Dentist");

/** `n` NPI-2 rows (distinct numbers per tile and page). */
function rows(n: number, base: number, desc: string): unknown[] {
  return Array.from({ length: n }, (_, i) => ({
    number: String(1_500_000_000 + base + i),
    enumeration_type: "NPI-2",
    basic: { organization_name: `${desc.replace("*", "")} ${base + i}`, status: "A" },
    addresses: [
      { address_purpose: "LOCATION", address_1: `${i} Main St`, city: "EMPORIA", state: "KS", postal_code: "66801" },
    ],
    taxonomies: [{ code: "261QP2300X", desc: "Clinic/Center", primary: true }],
  }));
}
/** A tiled API: `perPage(skip, desc)` rows per page. */
function tiled(perPage: (skip: number, desc: string) => number): ApiHandler {
  return (r) => {
    const q = new URL(r.url).searchParams;
    const skip = Number(q.get("skip"));
    const desc = q.get("taxonomy_description") ?? "";
    const base = (desc.startsWith("Dent") ? 100_000 : 0) + skip;
    return { status: 200, body: JSON.stringify({ result_count: 0, results: rows(perPage(skip, desc), base, desc) }) };
  };
}

interface Rig {
  t: TestServices;
  src: NpiSource;
  clock: FakeClock;
}
async function rig(
  opts: { api?: MockApi; endpoint?: string; enable?: boolean; wrapStore?: (s: Store) => Store } = {},
): Promise<Rig> {
  let src: NpiSource | null = null;
  const c = createTestContainer();
  const t = await createTestServices({
    container: c,
    online: ({ store, usage, settings }) => {
      src = new NpiSource({
        config: () => settings.current().npi,
        contact: () => settings.current().network.contact,
        version: "0.0.0-test",
        clock: c.clock,
        usage,
        store: opts.wrapStore ? opts.wrapStore(store) : store,
        redactor: c.redactor,
        ...(opts.api ? { dispatcher: opts.api.agent } : {}),
        ...(opts.endpoint ? { endpoint: `${opts.endpoint}/api/` } : {}),
      });
      return { npi_registry: src };
    },
  });
  cleanup.push(() => t.dispose());
  c.clock.autoAdvance = 120_000; // pacing sleeps advance the clock; operation deadlines do not
  if (opts.enable !== false) t.sources.configureNpi({ enabled: true, acknowledge: true });
  return { t, src: src as unknown as NpiSource, clock: c.clock };
}
function api(handler: ApiHandler): MockApi {
  const a = new MockApi(ORIGIN, handler);
  cleanup.push(() => a.close());
  return a;
}
async function discover(t: TestServices, types: string[]) {
  const st = await t.discovery.run({ location: "Emporia", resolved: RESOLVED, types, confirm: true });
  if (st.kind !== "started") throw new Error(st.kind);
  const r = await st.done;
  return { ...r, operationId: st.operationId };
}
const sig = () => new AbortController().signal;

describe("MS20c NPI Registry (spec-M46)", () => {
  it("LIVE-NPI-01 live shape (result_count, string `number`, NPI-2, LOCATION address, taxonomies, official): 9 dentists", async () => {
    const a = api(() => ({ status: 200, body: LIVE_DENTIST }));
    const { src } = await rig({ api: a });
    const out = await src.query(EMPORIA_AREA, [DENTIST], sig());
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") return;
    expect(a.requests).toHaveLength(1); // 9 < 200: one page
    expect(out.truncated).toBe(false);
    expect(out.records).toHaveLength(9);
    const cas = out.records.find((x) => x.sourceKey === "1999000000");
    expect(cas).toMatchObject({
      name: "EXAMPLE DENTAL GROUP PA",
      street: "100 EXAMPLE ST",
      city: "EMPORIA",
      state: "KS",
      postcode: "66801",
      contactName: "ALEX SAMPLE",
      contactTitle: "Dentist",
      codes: { taxonomy_query: "Dentist", taxonomy_code: "1223G0001X" },
    });
    expect(cas?.phone).toMatch(/^\+1620\d{7}$/);
  });

  it("T-NPI-01 off by default: zero NPI traffic; enabling without acknowledge → 422", async () => {
    const a = api(() => ({ status: 200, body: CLINIC_JSON }));
    const { t, src } = await rig({ api: a, enable: false });
    expect(t.settings.current().npi).toMatchObject({ enabled: false, acknowledgedAt: null });
    expect(await src.query(EMPORIA_AREA, [CLINIC], sig())).toEqual({ kind: "skipped", reason: "needs_opt_in" });
    await discover(t, ["healthcare"]).catch(() => undefined);
    expect(a.requests).toEqual([]);
    let e: unknown = null;
    try {
      t.sources.configureNpi({ enabled: true });
    } catch (x) {
      e = x;
    }
    expect(isServiceError(e) && e.httpStatus).toBe(422);
    expect(t.settings.current().npi.enabled).toBe(false);
  });

  it("T-NPI-02 query shape and tiling: 2 tiles × ≤ 6 pages with budget 20; truncated warning; ≥ 1 s apart; never state alone", async () => {
    const a = api(tiled(() => 200));
    const { t, src } = await rig({ api: a });
    t.settings.update((c) => {
      c.budgets.onlineSourceQueries = 20;
    });
    const r = await discover(t, ["healthcare", "dental"]);
    expect(a.requests).toHaveLength(12);
    for (const q of a.requests) {
      const u = new URL(q.url);
      expect(u.origin + u.pathname).toBe("https://npiregistry.cms.hhs.gov/api/");
      expect(Object.fromEntries(u.searchParams)).toMatchObject({
        version: "2.1",
        enumeration_type: "NPI-2",
        city: "Emporia",
        state: "KS",
        limit: "200",
      });
      expect(u.searchParams.get("city")).not.toBe("");
      expect(q.url).toMatch(
        /version=2\.1&enumeration_type=NPI-2&city=Emporia&state=KS&taxonomy_description=.+&limit=200&skip=\d+$/,
      );
    }
    const skips = a.requests.map((q) => Number(new URL(q.url).searchParams.get("skip")));
    expect(skips).toEqual([0, 200, 400, 600, 800, 1000, 0, 200, 400, 600, 800, 1000]);
    const at = src.sent.map((s) => s.at);
    for (let i = 1; i < at.length; i++) expect((at[i] ?? 0) - (at[i - 1] ?? 0)).toBeGreaterThanOrEqual(1_000);
    expect(r.report.warnings.some((w) => w.includes(NPI_TRUNCATED_WARNING))).toBe(true);
    expect(npiPageUrl("https://npiregistry.cms.hhs.gov/api/", "Emporia", "KS", "Dentist", 0)).toContain("city=Emporia");
  });

  it("T-NPI-02 (default budget 10): 10 requests, then skipped_budget for the rest", async () => {
    const a = api(tiled(() => 200));
    const { t } = await rig({ api: a });
    expect(t.settings.current().budgets.onlineSourceQueries).toBe(10);
    const r = await discover(t, ["healthcare", "dental"]);
    expect(a.requests).toHaveLength(10);
    const usage = t.store.repos.usage.forOperation(r.operationId).filter((u) => u.service === "registry");
    expect(usage.map((u) => u.outcome)).toEqual([...Array(10).fill("ok"), "skipped_budget"]);
    expect(r.report.warnings.some((w) => w.includes("skipped_budget"))).toBe(true);
  });

  it("T-NPI-03 individuals are never stored: only the NPI-2 clinic; no trace of the NPI-1 row anywhere", async () => {
    const a = api(() => ({ status: 200, body: CLINIC_JSON }));
    const { t } = await rig({ api: a });
    const r = await discover(t, ["healthcare"]);
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    const recs = t.store.repos.records.query({ sourceIds: ["npi_registry"], includeStale: true });
    expect(recs.map((x) => x.sourceKey)).toEqual(["1999999901"]);
    const db = (t.store as unknown as { db: { prepare(s: string): { all(): unknown[] } } }).db;
    const dump = JSON.stringify(
      ["source_records", "prospects", "contacts", "import_runs", "api_usage", "prospect_records"].map((tb) =>
        db.prepare(`SELECT * FROM ${tb}`).all(),
      ),
    );
    for (const trace of ["1999999902", "SAM", "INDIVIDUAL", "1 HOME ST", "620-555-0199", "6205550199"]) {
      expect(dump).not.toContain(trace);
      expect(JSON.stringify(t.c.logger.lines)).not.toContain(trace);
      expect(JSON.stringify(r.report)).not.toContain(trace);
    }
    expect(npiResultToRecord(JSON.parse(CLINIC_JSON).results[1], "Clinic*")).toBeNull();
    // A04 (review F11/M20): an NPI-1 row that DOES carry an organization_name (sole proprietor) is still dropped —
    // only the enumeration_type filter can stop it (the missing-name guard does not apply)
    const withOrg = JSON.parse(CLINIC_JSON) as { results: Record<string, unknown>[] };
    const npi1 = withOrg.results[1] as { basic: Record<string, string> };
    npi1.basic.organization_name = "SAM INDIVIDUAL SOLE PRACTICE";
    expect(npiResultToRecord(npi1, "Clinic*")).toBeNull();
    const rig2 = await rig({ api: api(() => ({ status: 200, body: JSON.stringify(withOrg) })) });
    const r2 = await discover(rig2.t, ["healthcare"]);
    expect(r2.report.status, JSON.stringify(r2.report)).toBe("succeeded");
    const recs2 = rig2.t.store.repos.records.query({ sourceIds: ["npi_registry"], includeStale: true });
    expect(recs2.map((x) => x.sourceKey)).toEqual(["1999999901"]);
    expect(JSON.stringify(recs2)).not.toContain("SOLE PRACTICE");
  });

  it("A04-F12 the abort signal reaches the cache write: cancelled at the write → 'Cancelled', no run committed", async () => {
    const ac = new AbortController();
    const { t, src } = await rig({
      api: api(() => ({ status: 200, body: CLINIC_JSON })),
      // the user cancels exactly when the cache write starts (the transaction must see the signal)
      wrapStore: (store) =>
        new Proxy(store, {
          get(target, prop, recv) {
            if (prop !== "transaction") return Reflect.get(target, prop, recv);
            return (fn: Parameters<Store["transaction"]>[0], signal?: AbortSignal) => {
              ac.abort();
              return target.transaction(fn, signal);
            };
          },
        }),
    });
    const out = await src.query(EMPORIA_AREA, [CLINIC], ac.signal);
    expect(out).toEqual({ kind: "error", message: "Cancelled", retryable: false });
    expect(t.store.repos.importRuns.list({ sourceId: "npi_registry", limit: 10 })).toEqual([]);
    expect(t.store.repos.records.query({ sourceIds: ["npi_registry"], includeStale: true })).toEqual([]);
  });

  it("T-NPI-04 mapping and cache: clinic → healthcare, official → dataset contact on promotion; second run 0 requests", async () => {
    const a = api(() => ({ status: 200, body: CLINIC_JSON }));
    const { t } = await rig({ api: a });
    const first = await discover(t, ["healthcare"]);
    const ids = (first.value as { prospectIds: number[] }).prospectIds;
    const p = t.store.repos.prospects.get(ids[0] as number);
    expect(p).toMatchObject({ type: "healthcare" });
    expect(p?.name.toUpperCase()).toContain("FLINT HILLS FAMILY CLINIC");
    const contacts = t.store.repos.contacts.listFor(p?.id as number);
    expect(contacts.map((c) => [c.name.toUpperCase(), c.title?.toUpperCase(), c.provenance])).toEqual([
      ["ROBIN EXAMPLE", "ADMINISTRATOR", "dataset"],
    ]);
    const rec = t.store.repos.records.findByKey("npi_registry", "1999999901");
    expect(rec).toMatchObject({ street: "10 HEALTH WAY", postcode: "66801" });
    expect(rec?.phone?.replace(/\D/g, "")).toBe("16205550132"); // LOCATION phone, not the MAILING one
    expect(rec?.altNames).toEqual(["FH FAMILY CLINIC"]);
    const n = a.requests.length;
    t.c.clock.advance(29 * 24 * 3600 * 1000);
    const second = await discover(t, ["healthcare"]);
    expect(a.requests.length).toBe(n);
    expect(second.report.steps.find((s) => s.step === "source npi_registry")?.message).toBe("1 records");
  });

  it("T-NPI-05 truncation survives the cache: 1 200 records, warning repeated, 0 requests", async () => {
    const a = api(tiled(() => 200));
    const { src } = await rig({ api: a });
    const first = await src.query(EMPORIA_AREA, [CLINIC], sig(), {
      operationId: "op",
      operationKind: "source_query",
      budget: { remaining: 10 },
    });
    expect(first.kind === "ok" && [first.records.length, first.truncated]).toEqual([1200, true]);
    const n = a.requests.length;
    expect(n).toBe(6);
    const again = await src.query(EMPORIA_AREA, [CLINIC], sig());
    expect(a.requests.length).toBe(n);
    if (again.kind !== "ok") throw new Error(again.kind);
    expect(again.records).toHaveLength(1200);
    expect(again.truncated).toBe(true);
    expect(again.warnings).toContain(NPI_TRUNCATED_WARNING);
    expect(new Set(again.records.map((r) => r.sourceKey))).toEqual(
      new Set(first.kind === "ok" ? first.records.map((r) => r.sourceKey) : []),
    );
  });

  it("a tile shorter than 200 stops paging; an error answer is an error, never empty (C02)", async () => {
    const a = api(tiled((skip) => (skip === 0 ? 200 : 37)));
    const { src } = await rig({ api: a });
    const out = await src.query(EMPORIA_AREA, [CLINIC], sig());
    expect(out.kind === "ok" && [out.records.length, out.truncated]).toEqual([237, false]);
    expect(a.requests).toHaveLength(2);
    const b = api(() => ({
      status: 200,
      body: JSON.stringify({ Errors: [{ description: "No valid search criteria" }] }),
    }));
    const r2 = await rig({ api: b });
    const err = await r2.src.query({ ...EMPORIA_AREA, osmRelationId: 1 } as SearchArea, [DENTIST], sig());
    expect(err.kind).toBe("error");
  });
});

// ---------------------------------------------------------------- T-KIT-04 for the real adapter (MS20)

const kitClose: (() => unknown)[] = [];
afterAll(async () => {
  for (const f of kitClose.splice(0)) await f();
});

prospectSourceContract(
  "NpiSource (spec-M46)",
  async (s: SourceScenario) => {
    if (s === "slow") {
      const stub = await startStubApi(async () => {
        await new Promise((res) => setTimeout(res, 2_000));
        return { status: 200, body: CLINIC_JSON };
      });
      kitClose.push(() => stub.close());
      const r = await rig({ endpoint: stub.origin });
      kitClose.push(...cleanup.splice(0));
      return r.src;
    }
    const handler: ApiHandler =
      s === "empty"
        ? () => ({ status: 200, body: JSON.stringify({ result_count: 0, results: [] }) })
        : s === "error"
          ? () => ({ status: 500, body: "oops" })
          : s === "truncated"
            ? tiled(() => 200)
            : () => ({ status: 200, body: CLINIC_JSON });
    const a = new MockApi(ORIGIN, handler);
    kitClose.push(() => a.close());
    const r = await rig({ api: a, enable: s !== "needs_opt_in" });
    kitClose.push(...cleanup.splice(0));
    if (s === "needs_area") {
      return {
        id: r.src.id,
        query: (area, sels, signal, ctx) => r.src.query({ label: area.label }, sels, signal, ctx),
      };
    }
    if (s === "budget") {
      return {
        id: r.src.id,
        query: (area, sels, signal) =>
          r.src.query(area, sels, signal, {
            operationId: "op",
            operationKind: "source_query",
            budget: { remaining: 0 },
          }),
      };
    }
    return r.src;
  },
  [CLINIC],
);
