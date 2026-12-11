// MS12 exit gate (part 2): the Nominatim adapter (spec-M18) under MockAgent on the real hostname —
// T-LOC-02, T-LOC-03, T-LOC-04, T-LOC-07, T-LOC-08, T-KIT-03 (Geocoder contract on the real adapter), plus the
// down / timeout text of T-LOC-05 on the real adapter. Net connect is disabled; the rate limit runs on FakeClock.
import { readFileSync } from "node:fs";
import path from "node:path";
import { MockAgent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NominatimGeocoder } from "../../src/adapters/geocoder-nominatim/index.js";
import { isServiceError } from "../../src/domain/model/index.js";
import { Redactor } from "../../src/domain/redact/index.js";
import { GEOCODER_DOWN_MESSAGE, GeocodeService } from "../../src/services/geocode/index.js";
import { geocoderContract } from "../contract/geocoder.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const VERSION = "0.0.0-test";
const FIXTURE = readFileSync(
  path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"),
  "utf8",
);
/** The jsonv2 shape of the "Emporia, KS" answer seen in the 2026-10-06 smoke test (shapes/README.md). */
const LIVE = readFileSync(
  path.resolve(import.meta.dirname, "../fixtures/sources/shapes/nominatim/emporia-ks.jsonv2.json"),
  "utf8",
);
const DEFAULT = "https://nominatim.openstreetmap.org";

interface Hit {
  origin: string;
  path: string;
  ua: string;
  at: number;
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const f of cleanup.splice(0).reverse()) await f();
});

function setup(
  opts: {
    origin?: string;
    endpoint?: () => string;
    contact?: () => string;
    reply?: (q: string) => { status: number; body: string };
    clock?: FakeClock;
  } = {},
) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  cleanup.push(() => agent.close());
  const clock = opts.clock ?? new FakeClock();
  const hits: Hit[] = [];
  const origin = opts.origin ?? DEFAULT;
  const reply =
    opts.reply ?? ((q: string) => ({ status: 200, body: q.toLowerCase().startsWith("emporia") ? FIXTURE : "[]" }));
  agent
    .get(origin)
    .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
    .reply((o) => {
      const h = o.headers as Record<string, string>;
      hits.push({ origin, path: o.path, ua: h["user-agent"] ?? "", at: clock.now().getTime() });
      const r = reply(new URLSearchParams(o.path.split("?")[1]).get("q") ?? "");
      return { statusCode: r.status, data: r.body };
    })
    .persist();
  const geocoder = new NominatimGeocoder({
    endpoint: opts.endpoint ?? (() => DEFAULT),
    contact: opts.contact ?? (() => ""),
    version: VERSION,
    clock,
    redactor: new Redactor(),
    dispatcher: agent,
  });
  return { geocoder, hits, clock, agent };
}
const sig = () => new AbortController().signal;

describe("Nominatim adapter (MS12)", () => {
  geocoderContract("NominatimGeocoder (MockAgent on nominatim.openstreetmap.org)", () => setup().geocoder);
  geocoderContract(
    "NominatimGeocoder (live-shape capture 2026-10-06)",
    () =>
      setup({
        reply: (q) => ({ status: 200, body: q.toLowerCase().startsWith("emporia") ? LIVE : "[]" }),
      }).geocoder,
  );

  it("LIVE-LOC-01 live jsonv2 extras (licence, place_rank, importance, name, ISO3166-2-lvl4) are tolerated", async () => {
    const { geocoder } = setup({ reply: () => ({ status: 200, body: LIVE }) });
    const out = await geocoder.search("Emporia, KS", sig());
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") return;
    expect(out.candidates).toHaveLength(1);
    expect(out.candidates[0]).toMatchObject({ osm_type: "relation", osm_id: 129669, lat: 38.4040054 });
    expect(out.candidates[0]?.boundingbox).toEqual([38.317932, 38.440708, -96.242061, -96.140525]);
  });

  it("T-LOC-02 one GET /search?q=…&format=jsonv2&addressdetails=1&limit=5 with the identifying UA; attribution", async () => {
    const { geocoder, hits } = setup({ contact: () => "owner@shop.example" });
    const out = await geocoder.search("Springfield", sig());
    expect(out).toMatchObject({ kind: "ok", attribution: "© OpenStreetMap contributors" });
    expect(hits.map((h) => h.path)).toEqual(["/search?q=Springfield&format=jsonv2&addressdetails=1&limit=5"]);
    expect(hits[0]?.ua).toBe(`customer-finder/${VERSION} (+owner@shop.example)`);
    const anon = setup();
    await anon.geocoder.search("Springfield", sig());
    expect(anon.hits[0]?.ua).toBe(`customer-finder/${VERSION} (+local install)`);
  });

  it("T-LOC-03 rate limit: 3 resolves at once are sent ≥ 1 s apart (FakeClock timestamps at the MockAgent)", async () => {
    const { geocoder, hits, clock } = setup();
    const all = Promise.all(["Emporia", "Topeka", "Wichita"].map((t) => geocoder.search(t, sig())));
    await vi.waitFor(() => expect(hits).toHaveLength(1));
    clock.advance(999);
    await new Promise((r) => setTimeout(r, 20));
    expect(hits).toHaveLength(1);
    clock.advance(1);
    await vi.waitFor(() => expect(hits).toHaveLength(2));
    clock.advance(1000);
    await vi.waitFor(() => expect(hits).toHaveLength(3));
    const outs = await all;
    expect(outs.map((o) => o.kind)).toEqual(["ok", "ok", "ok"]);
    const at = hits.map((h) => h.at);
    expect([(at[1] as number) - (at[0] as number), (at[2] as number) - (at[1] as number)]).toEqual([1000, 1000]);
    // a queued resolve can be cancelled while it waits
    const ac = new AbortController();
    const queued = geocoder.search("Lawrence", ac.signal);
    ac.abort();
    expect(await queued).toEqual({ kind: "cancelled" });
    expect(hits).toHaveLength(3);
  });

  it("T-LOC-04 endpoint config: requests go to the configured endpoint; ftp:// is refused with 422", async () => {
    const t: TestServices = await createTestServices();
    cleanup.push(() => t.dispose());
    t.settings.update((c) => {
      c.location.nominatimEndpoint = "https://geo.example.org";
    });
    const { geocoder, hits } = setup({
      origin: "https://geo.example.org",
      endpoint: () => t.settings.current().location.nominatimEndpoint,
    });
    expect((await geocoder.search("Emporia, KS", sig())).kind).toBe("ok");
    expect(hits.map((h) => `${h.origin}${h.path.split("?")[0]}`)).toEqual(["https://geo.example.org/search"]);
    let err: unknown;
    try {
      t.settings.update((c) => {
        c.location.nominatimEndpoint = "ftp://x";
      });
    } catch (e) {
      err = e;
    }
    expect(isServiceError(err) && err.httpStatus).toBe(422);
    expect(t.settings.current().location.nominatimEndpoint).toBe("https://geo.example.org");
  });

  it("T-LOC-07 cache: the same text twice (case / spacing aside) → one request", async () => {
    const { geocoder, hits, clock } = setup();
    const a = await geocoder.search("Emporia, KS", sig());
    clock.advance(5000);
    const b = await geocoder.search("  emporia,   KS ", sig());
    expect(hits).toHaveLength(1);
    expect(b).toMatchObject({ kind: "ok", cached: true });
    expect(a.kind === "ok" && b.kind === "ok" && b.candidates).toEqual(a.kind === "ok" ? a.candidates : null);
  });

  it("T-LOC-08 metered: a resolve writes one api_usage geocode row; a cache hit writes none", async () => {
    const t: TestServices = await createTestServices();
    cleanup.push(() => t.dispose());
    const { geocoder } = setup({ clock: t.c.clock });
    const svc = new GeocodeService({
      geocoder,
      usage: t.usage,
      clock: t.c.clock,
      endpointHost: () => new URL(t.settings.current().location.nominatimEndpoint).hostname,
    });
    const r = await svc.resolve("Emporia, KS", { id: "op-geo", signal: sig() });
    expect(r.value?.candidates[0]?.shortName).toBe("Emporia, Kansas, US");
    t.c.clock.advance(2000);
    await svc.resolve("Emporia, KS", { id: "op-geo-2", signal: sig() });
    const rows = t.store.repos.usage.between("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
    expect(rows.map((u) => [u.operationId, u.service, u.provider, u.outcome])).toEqual([
      ["op-geo", "geocode", "nominatim.openstreetmap.org", "ok"],
    ]);
  });

  it("T-LOC-05 (real adapter) 503, 429, timeout and a redirect fail with the down message; free text still works", async () => {
    const statuses: Record<string, number> = { down: 503, busy: 429, moved: 302 };
    const { geocoder, clock } = setup({ reply: (q) => ({ status: statuses[q] ?? 200, body: "[]" }) });
    const svc = new GeocodeService({
      geocoder,
      usage: { record: () => {}, meter: () => ({ requests: 0, bytes: 0 }) },
      clock: new FakeClock(),
      endpointHost: () => "x",
    });
    for (const q of ["down", "busy"]) {
      clock.advance(1000); // next rate-limit slot
      const out = await geocoder.search(q, sig());
      expect(out).toMatchObject({ kind: "error", retryable: true });
    }
    clock.advance(1000);
    expect(await geocoder.search("moved", sig())).toMatchObject({ kind: "error", retryable: false });
    clock.advance(1000);
    expect((await svc.resolve("down", { id: "op", signal: sig() })).report.error?.message).toBe(GEOCODER_DOWN_MESSAGE);
    // timeout at 10 s (fake timers drive both the MockAgent delay and the adapter timer)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const agent = new MockAgent();
    agent.disableNetConnect();
    cleanup.push(() => agent.close());
    agent
      .get(DEFAULT)
      .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
      .reply(200, "[]")
      .delay(20_000);
    const slow = new NominatimGeocoder({
      endpoint: () => DEFAULT,
      contact: () => "",
      version: VERSION,
      clock: new FakeClock(),
      redactor: new Redactor(),
      dispatcher: agent,
    });
    const p = slow.search("Emporia", sig());
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await p).toMatchObject({ kind: "error", retryable: true, message: "timeout after 10 s" });
    await vi.advanceTimersByTimeAsync(10_000);
  });

  it("response cap and defensive parsing: > 256 KiB refused; malformed candidates dropped; non-array refused", async () => {
    const big = setup({ reply: () => ({ status: 200, body: `[${'{"x":1},'.repeat(40_000)}{}]` }) });
    expect(await big.geocoder.search("big", sig())).toMatchObject({
      kind: "error",
      message: "response above the 256 KiB cap",
    });
    const odd = setup({
      reply: () => ({
        status: 200,
        body: JSON.stringify([
          {
            osm_type: "node",
            osm_id: "7",
            display_name: "Ok",
            lat: "1.5",
            lon: "2",
            boundingbox: ["1", "2", "3", "4"],
            address: { city: "A", foo: "bar", state: 3 },
          },
          { osm_type: "node", display_name: "No id", lat: "1", lon: "2" },
          "nonsense",
        ]),
      }),
    });
    const out = await odd.geocoder.search("odd", sig());
    expect(out).toMatchObject({
      kind: "ok",
      candidates: [
        {
          osm_type: "node",
          osm_id: 7,
          display_name: "Ok",
          lat: 1.5,
          lon: 2,
          boundingbox: [1, 2, 3, 4],
          address: { city: "A" },
        },
      ],
    });
    const obj = setup({ reply: () => ({ status: 200, body: '{"error":"x"}' }) });
    expect(await obj.geocoder.search("obj", sig())).toMatchObject({ kind: "error" });
  });
});
