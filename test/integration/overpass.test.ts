// MS20 exit gate (part b): the Overpass online source (spec-M44, spec-R226…R233) — T-OVP-01..12 and T-KIT-04 for the
// real adapter. Answers come from an undici MockAgent on overpass-api.de (net connect disabled) or a 127.0.0.1 stub
// configured as a custom endpoint; time is a FakeClock whose sleeps advance it (`autoAdvance`). No public network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  LARGE_AREA_MESSAGE,
  OVERPASS_BUSY_MESSAGE,
  OverpassSource,
  PUBLIC_OVERPASS_ENDPOINT,
} from "../../src/adapters/overpass/index.js";
import type { OsmSelector } from "../../src/domain/catalogue/index.js";
import { isServiceError, type SearchArea } from "../../src/domain/model/index.js";
import type { SourceSelector } from "../../src/ports/sources.js";
import { toResolvedLocation } from "../../src/services/geocode/index.js";
import { OVERPASS_DISCLOSURE, SKIP_MESSAGES } from "../../src/services/sources/index.js";
import { EMPORIA_AREA, prospectSourceContract, type SourceScenario } from "../contract/prospect-source.js";
import type { FakeClock } from "../testkit/fake-clock.js";
import { nominatimFixture } from "../testkit/fake-geocoder.js";
import { type ApiHandler, MockApi, startStubApi } from "../testkit/mock-api.js";
import { createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";

const FIX = path.resolve(import.meta.dirname, "../fixtures/sources/overpass");
const fx = (f: string) => readFileSync(path.join(FIX, f), "utf8");
const STATUS_SLOTS = fx("status-slots.txt");
const STATUS_WAIT = fx("status-wait.txt");
const STATUS_300 = STATUS_WAIT.replace("in 45 seconds", "in 300 seconds");
const BODY_200 = fx("interpreter-200.json");
const BODY_504 = fx("interpreter-504.txt");
/** Synthetic responses in the shapes of the 2026-10-06 smoke test (test/fixtures/sources/shapes/README.md). */
const LIVE = path.resolve(import.meta.dirname, "../fixtures/sources/shapes/overpass");
const live = (f: string) => readFileSync(path.join(LIVE, f), "utf8");
const ORIGIN = "https://overpass-api.de";
const DAY = 24 * 60 * 60 * 1000;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

const sel = (typeId: string, s: OsmSelector): SourceSelector => ({ typeId, selector: s as Record<string, unknown> });
const SCHOOL = sel("school", { key: "amenity", values: ["school"] });
const CHILDCARE = sel("childcare", { key: "amenity", values: ["childcare", "kindergarten"] });
const YOGA = sel("studio", { key: "leisure", values: ["fitness_centre"], and: [{ key: "sport", values: ["yoga"] }] });
const CHURCH = sel("church", { key: "amenity", values: ["place_of_worship"] });

const elements = (ids: number[]) =>
  JSON.stringify({
    osm3s: { timestamp_osm_base: "2026-10-06T05:13:20Z", copyright: "ODbL" },
    elements: ids.map((id) => ({
      type: "node",
      id,
      lat: 38.4,
      lon: -96.2,
      tags: { amenity: "school", name: `S${id}` },
    })),
  });

interface Rig {
  t: TestServices;
  src: OverpassSource;
  clock: FakeClock;
}

/** Test services + a real OverpassSource on `api` (MockAgent) or a loopback `endpoint` (custom mode). */
async function rig(opts: { api?: MockApi; endpoint?: string; mode?: "off" | "public" | "custom" } = {}): Promise<Rig> {
  let src: OverpassSource | null = null;
  const c = createTestContainer();
  const t = await createTestServices({
    container: c,
    online: ({ store, usage, settings }) => {
      src = new OverpassSource({
        config: () => settings.current().osm.overpass,
        contact: () => settings.current().network.contact,
        version: "0.0.0-test",
        clock: c.clock,
        usage,
        store,
        redactor: c.redactor,
        logger: c.logger,
        ...(opts.api ? { dispatcher: opts.api.agent } : {}),
      });
      return { osm_overpass: src };
    },
  });
  cleanup.push(() => t.dispose());
  const clock = t.c.clock as FakeClock;
  clock.autoAdvance = true;
  const mode = opts.mode ?? (opts.endpoint ? "custom" : "public");
  if (mode === "public") t.sources.configureOverpass({ mode: "public", acknowledgePolicy: true });
  if (mode === "custom") t.sources.configureOverpass({ mode: "custom", endpoint: `${opts.endpoint}/api/interpreter` });
  return { t, src: src as unknown as OverpassSource, clock };
}

function api(handler: ApiHandler): MockApi {
  const a = new MockApi(ORIGIN, handler);
  cleanup.push(() => a.close());
  return a;
}
/** status: slots free; interpreter: `answers` in order (the last repeats). */
function scripted(answers: { status: number; body: string }[], status = STATUS_SLOTS): MockApi {
  let i = 0;
  return api((r) => {
    if (r.path.startsWith("/api/status")) return { status: 200, body: status };
    const a = answers[Math.min(i++, answers.length - 1)] as { status: number; body: string };
    return { status: a.status, body: a.body, headers: { "content-type": "application/json" } };
  });
}
const posts = (a: MockApi) => a.requests.filter((r) => r.method === "POST");
const sig = () => new AbortController().signal;

describe("MS20b Overpass (spec-M44)", () => {
  it("T-OVP-01 off by default; public needs the acknowledgement (422); then the disclosure says '50 requests' and self-host/paid", async () => {
    const a = scripted([{ status: 200, body: BODY_200 }]);
    const { t, src } = await rig({ api: a, mode: "off" });
    expect(t.settings.current().osm.overpass).toMatchObject({ mode: "off", endpoint: null });
    expect(src.endpoint()).toBeNull();
    expect(await src.query(EMPORIA_AREA, [SCHOOL], sig())).toEqual({ kind: "skipped", reason: "needs_opt_in" });
    // a discovery run on a fresh install sends nothing to Overpass
    const resolved = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);
    // no source is ready (nothing imported, Overpass off): refused before any traffic
    await expect(t.discovery.run({ location: "Emporia", resolved, types: ["school"], confirm: true })).rejects.toThrow(
      "No source is ready",
    );
    expect(a.requests).toEqual([]);
    let e: unknown = null;
    try {
      t.sources.configureOverpass({ mode: "public" });
    } catch (x) {
      e = x;
    }
    expect(isServiceError(e) && e.httpStatus).toBe(422);
    const v = t.sources.configureOverpass({ mode: "public", acknowledgePolicy: true });
    expect(v.disclosure).toBe(OVERPASS_DISCLOSURE);
    expect(v.disclosure).toContain("50 requests");
    expect(v.disclosure).toMatch(/self-hosted or paid/);
    expect(src.endpoint()).toBe(PUBLIC_OVERPASS_ENDPOINT);
  });

  it("T-OVP-02 two concurrent queries are strictly sequential; User-Agent with the contact, else '(+local install)'", async () => {
    let release: () => void = () => undefined;
    const stub = await startStubApi(async (r) => {
      if (r.path.startsWith("/api/status")) return { status: 200, body: STATUS_SLOTS };
      await new Promise<void>((res) => {
        release = res;
        setTimeout(res, 50);
      });
      return { status: 200, body: elements([1]) };
    });
    cleanup.push(() => stub.close());
    const { t, src } = await rig({ endpoint: stub.origin });
    const area2: SearchArea = { ...EMPORIA_AREA, osmRelationId: 129670 };
    const [a, b] = await Promise.all([src.query(EMPORIA_AREA, [SCHOOL], sig()), src.query(area2, [SCHOOL], sig())]);
    release();
    expect([a.kind, b.kind]).toEqual(["ok", "ok"]);
    expect(stub.maxInFlight).toBe(1);
    expect(stub.requests.map((r) => r.method)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(stub.requests[1]?.headers["user-agent"]).toBe("customer-finder/0.0.0-test (+local install)");
    t.settings.update((c) => {
      c.network.contact = "ops@example.org";
    });
    expect(src.userAgent).toBe("customer-finder/0.0.0-test (+ops@example.org)");
    expect(src.userAgent).not.toMatch(/github|https?:/i);
  });

  it("T-OVP-03 one POST whose body is the §Overpass protocol example", async () => {
    const a = scripted([{ status: 200, body: BODY_200 }]);
    const { src } = await rig({ api: a });
    await src.query(EMPORIA_AREA, [SCHOOL, CHILDCARE, YOGA], sig());
    const example = [
      "[out:json][timeout:25];",
      "area(id:3600129669)->.a;",
      "(",
      '  nwr["amenity"="school"]["name"](area.a);',
      '  nwr["amenity"~"^(childcare|kindergarten)$"]["name"](area.a);',
      '  nwr["leisure"="fitness_centre"]["sport"="yoga"]["name"](area.a);',
      ");",
      "out center tags;",
    ].join("\n");
    expect(posts(a)).toHaveLength(1);
    expect(posts(a)[0]?.body).toBe(`data=${encodeURIComponent(example)}`);
    expect(posts(a)[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });

  it("T-OVP-04 area rules: unresolved → needs_area; 5 000 km² → refused; non-relation → global bbox form", async () => {
    const a = scripted([{ status: 200, body: BODY_200 }]);
    const { t, src } = await rig({ api: a });
    expect(await src.query({ label: "Emporia" }, [SCHOOL], sig())).toEqual({ kind: "skipped", reason: "needs_area" });
    // ≈ 5 000 km²: 0.636° × 0.8° at 38.4° N
    const big: SearchArea = { label: "Big", bbox: { s: 38.0, w: -96.8, n: 38.636, e: -96.0 } };
    expect(await src.query(big, [SCHOOL], sig())).toEqual({ kind: "skipped", reason: "area_too_large" });
    expect(SKIP_MESSAGES.area_too_large).toBe(LARGE_AREA_MESSAGE);
    expect(a.requests).toEqual([]);
    const node: SearchArea = { label: "Emporia", bbox: EMPORIA_AREA.bbox as NonNullable<SearchArea["bbox"]> };
    const out = await src.query(node, [SCHOOL], sig());
    expect(out.kind).toBe("ok");
    expect(decodeURIComponent(posts(a)[0]?.body.slice(5) ?? "")).toBe(
      [
        "[out:json][timeout:25][bbox:38.317932,-96.242061,38.440708,-96.140525];",
        "(",
        '  nwr["amenity"="school"]["name"];',
        ");",
        "out center tags;",
      ].join("\n"),
    );
    expect(t.settings.current().osm.overpass.maxAreaKm2).toBe(2500);
  });

  it("T-OVP-05 status preflight: free slot → query; 45 s → waits 45 s on the clock; 300 s → skipped busy", async () => {
    const a1 = scripted([{ status: 200, body: BODY_200 }]);
    const r1 = await rig({ api: a1 });
    expect((await r1.src.query(EMPORIA_AREA, [SCHOOL], sig())).kind).toBe("ok");
    expect(r1.clock.sleeps).toEqual([]);
    expect(a1.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /api/status", "POST /api/interpreter"]);

    const a2 = scripted([{ status: 200, body: BODY_200 }], STATUS_WAIT);
    const r2 = await rig({ api: a2 });
    const sent = r2.src.sent;
    expect((await r2.src.query(EMPORIA_AREA, [SCHOOL], sig())).kind).toBe("ok");
    expect(r2.clock.sleeps).toEqual([45_000]);
    expect((sent[1]?.at ?? 0) - (sent[0]?.at ?? 0)).toBeGreaterThanOrEqual(45_000);

    const a3 = scripted([{ status: 200, body: BODY_200 }], STATUS_300);
    const r3 = await rig({ api: a3 });
    expect(await r3.src.query(EMPORIA_AREA, [SCHOOL], sig())).toEqual({ kind: "skipped", reason: "busy" });
    expect(posts(a3)).toHaveLength(0);
    expect(SKIP_MESSAGES.busy).toMatch(/skipped/);
  });

  it("T-OVP-06 backoff: 504 then 200 → retry after ≥ 30 s; 429 ×3 → 'Overpass is busy …'; never two POSTs < 30 s apart", async () => {
    const a1 = scripted([
      { status: 504, body: BODY_504 },
      { status: 200, body: BODY_200 },
    ]);
    const r1 = await rig({ api: a1 });
    expect((await r1.src.query(EMPORIA_AREA, [SCHOOL], sig())).kind).toBe("ok");
    const p1 = r1.src.sent.filter((s) => s.method === "POST").map((s) => s.at);
    expect(p1).toHaveLength(2);
    expect((p1[1] ?? 0) - (p1[0] ?? 0)).toBeGreaterThanOrEqual(30_000);

    const a2 = scripted([{ status: 429, body: "rate limited" }]);
    const r2 = await rig({ api: a2 });
    expect(await r2.src.query(EMPORIA_AREA, [SCHOOL], sig())).toEqual({
      kind: "error",
      message: OVERPASS_BUSY_MESSAGE,
      retryable: true,
    });
    const p2 = r2.src.sent.filter((s) => s.method === "POST").map((s) => s.at);
    expect(p2).toHaveLength(3);
    for (let i = 1; i < p2.length; i++) expect((p2[i] ?? 0) - (p2[i - 1] ?? 0)).toBeGreaterThanOrEqual(30_000);
  });

  it("LIVE-OVP-01 live shapes: /api/status text, the HTML 504 (dispatcher timeout) then the JSON 200 with node + way-center elements", async () => {
    const a = scripted(
      [
        { status: 504, body: live("interpreter-504.html") },
        { status: 200, body: live("interpreter-200-emporia-food_drink.json") },
      ],
      live("status.txt"),
    );
    const r = await rig({ api: a });
    const FOOD = sel("food_drink", { key: "amenity", values: ["restaurant", "cafe", "bar", "pub", "fast_food"] });
    const out = await r.src.query({ ...EMPORIA_AREA, osmRelationId: 129669 }, [FOOD], sig());
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") return;
    // the exact union query the live server answered
    const body = new URLSearchParams(posts(a)[1]?.body ?? "").get("data");
    expect(body).toBe(live("query-emporia-food_drink.txt"));
    expect(out.records).toHaveLength(46);
    expect(out.dataTimestamp).toBe("2026-10-06T13:03:34Z");
    const dq = out.records.find((x) => x.sourceKey === "node/9100000000");
    expect(dq).toMatchObject({ name: "Example Brand 1", city: "Emporia", state: "KS", postcode: "66801" });
    expect(dq?.phone).toMatch(/^\+1620\d{7}$/);
    expect(dq?.website).toMatch(/^https:\/\/www\.example-brand-1\.example\//);
    const way = out.records.find((x) => x.sourceKey === "way/910000037");
    expect(way).toMatchObject({ name: "Example Restaurant 37", street: "470 Sample Street" });
    expect(way?.lat).toBeCloseTo(38.4087575, 6);
  });

  it("T-OVP-07 daily caps: after 50 requests in 24 h the 51st is skipped_budget; 500/day on the public host → 422; meter 50/50", async () => {
    const a = scripted([{ status: 200, body: BODY_200 }]);
    const { t, src } = await rig({ api: a });
    for (let i = 0; i < 50; i++) {
      t.usage.record({
        operationId: "op",
        operationKind: "discover",
        service: "overpass",
        provider: "overpass-api.de",
        outcome: "ok",
        bytes: 10,
      });
    }
    expect(await src.query(EMPORIA_AREA, [SCHOOL], sig())).toEqual({ kind: "skipped", reason: "budget" });
    expect(a.requests).toEqual([]);
    const rows = t.store.repos.usage.forOperation("source_query");
    expect(rows.map((r) => r.outcome)).toEqual(["skipped_budget"]);
    const since = new Date(t.c.clock.now().getTime() - DAY).toISOString();
    expect(t.usage.meter("overpass", "overpass-api.de", since).requests).toBe(50);
    expect(t.settings.current().osm.overpass.maxRequestsPerDay).toBe(50);
    let e: unknown = null;
    try {
      t.settings.update((c) => {
        c.osm.overpass.maxRequestsPerDay = 500;
      });
    } catch (x) {
      e = x;
    }
    expect(isServiceError(e) && e.httpStatus).toBe(422);
    // a day later the window has rolled over
    t.c.clock.advance(DAY);
    expect((await src.query(EMPORIA_AREA, [SCHOOL], sig())).kind).toBe("ok");
  });

  it("T-OVP-08 cache: twice within 7 days → 0 requests, same records from the links; after 8 days → 1 query", async () => {
    const a = scripted([{ status: 200, body: BODY_200 }]);
    const { t, src } = await rig({ api: a });
    const first = await src.query(EMPORIA_AREA, [SCHOOL], sig());
    const keys = (o: typeof first) => (o.kind === "ok" ? o.records.map((r) => r.sourceKey).sort() : []);
    expect(keys(first)).toEqual(["node/1001", "way/2001"]);
    t.c.clock.advance(6 * DAY);
    const before = a.requests.length;
    const second = await src.query(EMPORIA_AREA, [SCHOOL], sig());
    expect(a.requests.length).toBe(before);
    expect(keys(second)).toEqual(keys(first));
    expect(second.kind === "ok" && second.dataTimestamp).toBe("2026-10-06T05:13:20Z");
    t.c.clock.advance(2 * DAY);
    await src.query(EMPORIA_AREA, [SCHOOL], sig());
    expect(posts(a)).toHaveLength(2);
  });

  it("T-OVP-09 response mapping: node 1001 + way 2001 (centre); data_timestamp; copyright stored", async () => {
    const a = scripted([{ status: 200, body: BODY_200 }]);
    const { t, src } = await rig({ api: a });
    const out = await src.query(EMPORIA_AREA, [SCHOOL], sig());
    if (out.kind !== "ok") throw new Error(out.kind);
    expect(out.dataTimestamp).toBe("2026-10-06T05:13:20Z");
    const way = out.records.find((r) => r.sourceKey === "way/2001");
    expect(way).toMatchObject({ sourceId: "osm_overpass", name: "Emporia High School", lat: 38.42185, lon: -96.2238 });
    expect(out.records.find((r) => r.sourceKey === "node/1001")).toMatchObject({ lat: 38.4300135, lon: -96.20833 });
    const run = t.store.repos.importRuns.list({ sourceId: "osm_overpass", limit: 1 })[0];
    expect(run).toMatchObject({
      kind: "online_query",
      status: "succeeded",
      dataTimestamp: "2026-10-06T05:13:20Z",
      rowsUpserted: 2,
    });
    expect(String((run?.scope as { copyright?: string } | undefined)?.copyright)).toContain("ODbL");
    expect(t.store.repos.records.findByKey("osm_overpass", "way/2001")?.website).toBe("https://ehs.example/");
  });

  it("T-OVP-10 failure is not empty: invalid JSON / remark → step error + warning; never 'No matching records'", async () => {
    for (const body of ["{not json", JSON.stringify({ elements: [], remark: "runtime error: Query timed out" })]) {
      const a = scripted([{ status: 200, body }]);
      const { t, src, clock } = await rig({ api: a });
      const out = await src.query(EMPORIA_AREA, [SCHOOL], sig());
      expect(out.kind).toBe("error");
      clock.autoAdvance = 120_000; // operation deadlines sleep on the clock too
      const resolved = toResolvedLocation(nominatimFixture()[0] as Parameters<typeof toResolvedLocation>[0]);
      t.c.clock.advance(1); // a new run (the failure was not cached)
      const st = await t.discovery.run({ location: "Emporia", resolved, types: ["school"], confirm: true });
      if (st.kind !== "started") throw new Error(st.kind);
      const r = await st.done;
      const step = r.report.steps.find((s) => s.step === "source osm_overpass");
      expect(step?.outcome).toBe("error");
      expect(step?.message?.length).toBeGreaterThan(0);
      expect(JSON.stringify(r.report)).not.toContain("No matching records");
      expect(r.report.warnings.some((w) => w.includes(step?.message ?? "?"))).toBe(true);
    }
  });

  it("T-OVP-11 overlapping queries never shrink a cache hit", async () => {
    const a = api((r) => {
      if (r.path.startsWith("/api/status")) return { status: 200, body: STATUS_SLOTS };
      const q = decodeURIComponent(r.body.slice(5));
      return { status: 200, body: elements(q.includes("place_of_worship") ? [2, 3] : [1, 2]) };
    });
    const { t, src } = await rig({ api: a });
    const keys = (o: Awaited<ReturnType<OverpassSource["query"]>>) =>
      o.kind === "ok" ? o.records.map((r) => r.sourceKey).sort() : [o.kind];
    expect(keys(await src.query(EMPORIA_AREA, [SCHOOL], sig()))).toEqual(["node/1", "node/2"]);
    expect(keys(await src.query(EMPORIA_AREA, [SCHOOL, CHURCH], sig()))).toEqual(["node/2", "node/3"]);
    const runs = t.store.repos.importRuns.list({ sourceId: "osm_overpass", limit: 5 });
    expect(t.store.repos.records.findByKey("osm_overpass", "node/2")?.importRunId).toBe(runs[0]?.id);
    const n = posts(a).length;
    expect(keys(await src.query(EMPORIA_AREA, [SCHOOL], sig()))).toEqual(["node/1", "node/2"]);
    expect(keys(await src.query(EMPORIA_AREA, [SCHOOL, CHURCH], sig()))).toEqual(["node/2", "node/3"]);
    expect(posts(a).length).toBe(n);
  });

  it("T-OVP-12 a damaged cache entry is a miss: 1 request, fresh result, new run, warning logged", async () => {
    const a = scripted([{ status: 200, body: elements([1, 2]) }]);
    const { t, src } = await rig({ api: a });
    await src.query(EMPORIA_AREA, [SCHOOL], sig());
    const db = (t.store as unknown as { db: { prepare(s: string): { run(...a: unknown[]): unknown } } }).db;
    db.prepare("DELETE FROM source_records WHERE source_id = 'osm_overpass' AND source_key = 'node/1'").run();
    const out = await src.query(EMPORIA_AREA, [SCHOOL], sig());
    expect(out.kind === "ok" && out.records.map((r) => r.sourceKey).sort()).toEqual(["node/1", "node/2"]);
    expect(posts(a)).toHaveLength(2);
    expect(t.store.repos.importRuns.list({ sourceId: "osm_overpass", limit: 5 })).toHaveLength(2);
    expect(t.c.logger.lines.some((l) => l.event === "overpass.cache_damaged")).toBe(true);
  });
});

// ---------------------------------------------------------------- T-KIT-04 for the real adapter (MS20)

const kitClose: (() => unknown)[] = [];
afterAll(async () => {
  for (const f of kitClose.splice(0)) await f();
});

prospectSourceContract(
  "OverpassSource (spec-M44)",
  async (s: SourceScenario) => {
    const body = s === "empty" ? elements([]) : s === "error" ? "{broken" : BODY_200;
    if (s === "slow") {
      const stub = await startStubApi(async (r) => {
        if (r.path.startsWith("/api/status")) return { status: 200, body: STATUS_SLOTS };
        await new Promise((res) => setTimeout(res, 2_000));
        return { status: 200, body: BODY_200 };
      });
      kitClose.push(() => stub.close());
      const r = await rig({ endpoint: stub.origin });
      kitClose.push(...cleanup.splice(0));
      return r.src;
    }
    const a = new MockApi(ORIGIN, (r) =>
      r.path.startsWith("/api/status") ? { status: 200, body: STATUS_SLOTS } : { status: 200, body },
    );
    kitClose.push(() => a.close());
    const r = await rig({ api: a, mode: s === "needs_opt_in" ? "off" : "public" });
    kitClose.push(...cleanup.splice(0));
    if (s === "budget") {
      r.t.settings.update((c) => {
        c.osm.overpass.maxRequestsPerDay = 1;
      });
      r.t.usage.record({
        operationId: "op",
        operationKind: "discover",
        service: "overpass",
        provider: "overpass-api.de",
        outcome: "ok",
      });
    }
    if (s === "needs_area") {
      // the contract's area carries a relation id; the adapter is asked with the area stripped to its label
      return {
        id: r.src.id,
        query: (area, sels, signal, ctx) => r.src.query({ label: area.label }, sels, signal, ctx),
      };
    }
    return r.src;
  },
  [SCHOOL],
  {
    unsupported: {
      truncated: "Overpass answers are never truncated (`out center tags;` has no limit; 16 MiB → error)",
    },
  },
);
