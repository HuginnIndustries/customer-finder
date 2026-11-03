// A05 MS21d — plan tokens, egress consent and the egress tools (spec-M51; §7, §8.3, §11 T2 / T3 / T7, §16 ruling 1):
// T-MCP-14 (tokens: format, single use, 10 min expiry on FakeClock, tool binding, the drift check after an endpoint /
// opt-in / website change with nothing sent, the 64-token cap), T-MCP-15 (`ask` + an elicitation-capable client:
// accept runs exactly the planned request, decline / cancel → `cancelled` with nothing sent, a tampered
// `requestState` → JSON-RPC -32602; both eras), T-MCP-16 (`ask` + a client without elicitation → `needs_confirmation`
// with the plan, nothing sent; both eras; `off` → plan without a token), T-MCP-17 (`allow`: a valid token runs; the plan
// and the consent message name the exact location text and host; geocode against a loopback Nominatim stub) and the
// §7.3 second consent round of an oversized OSM download (ask: a second elicitation in the same call; allow:
// `followUpPlanToken`). In-process harness (SDK client ↔ serveStdio over an in-memory pair); every network answer
// comes from the harness MockAgent or a 127.0.0.1 stub — nothing leaves the machine.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NO_ELICITATION_MESSAGE, NOMINATIM_ATTRIBUTION } from "../../src/agent/egress-tools.js";
import { PLAN_TOKEN_TTL_MS, type PlanRecord, planDrift } from "../../src/agent/plan.js";
import { MAX_PLAN_TOKENS, PLAN_TOKEN_PATTERN, PlanTokenStore } from "../../src/mcp/tokens.js";
import { FakeClock } from "../testkit/fake-clock.js";
import {
  blockOf,
  type ElicitHandler,
  type Era,
  McpHarness,
  seedPipeline,
  stubNominatim,
  toolCall,
  validateJson,
} from "../testkit/mcp.js";
import { MockFileHost } from "../testkit/mock-file-host.js";
import { StubWebServer } from "../testkit/stub-web-server.js";

type Item = Record<string, unknown>;

const live: McpHarness[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  for (const h of live.splice(0)) await h.dispose();
});
function harness(extra: ConstructorParameters<typeof McpHarness>[0] = {}): McpHarness {
  const h = new McpHarness(extra);
  live.push(h);
  return h;
}

const GEOCODE = { action: "geocode", text: "Emporia, KS" };
const accept: ElicitHandler = () => ({ action: "accept", content: {} });
const decline: ElicitHandler = () => ({ action: "decline" });
const cancel: ElicitHandler = () => ({ action: "cancel" });

/** Nominatim attempts the spy saw (the harness agent records every dispatch). */
const nominatimHits = (h: McpHarness) => h.agent.attempts.filter((a) => a.includes("/search?"));

describe("MS21d T-MCP-14 plan tokens", () => {
  it("format, single use, 10-minute expiry on the shell clock, tool binding", async () => {
    const clock = new FakeClock();
    const h = harness({ clock });
    const seen = stubNominatim(h.agent);
    await h.connect({ egress: "allow" });
    // format: pln_ + 22 base64url characters (128 bits), expiresAt = clock + 10 min
    const p = (await h.ok("plan", GEOCODE)).data;
    expect(p.planToken).toMatch(PLAN_TOKEN_PATTERN);
    expect(p.expiresAt).toBe(new Date(clock.now().getTime() + PLAN_TOKEN_TTL_MS).toISOString());
    const token = p.planToken as string;
    // tool binding: a geocode token is unknown to discover — and stays valid for geocode
    const foreign = await h.call("discover", { planToken: token });
    expect(foreign.error).toMatchObject({
      kind: "not_found",
      exitCode: 1,
      message: expect.stringMatching(/plan again/),
    });
    expect(foreign.error.message).toMatch(/issued for geocode/);
    // single use: the first call runs, the second is not_found ("plan again"), nothing more is sent
    const first = await h.call("geocode", { planToken: token });
    expect(first.isError, JSON.stringify(first.sc)).toBe(false);
    expect(first.data).toMatchObject({ kind: "geocode", status: "succeeded" });
    expect(seen).toEqual(["Emporia, KS"]);
    const again = await h.call("geocode", { planToken: token });
    expect(again.error).toMatchObject({ kind: "not_found", exitCode: 1, message: expect.stringMatching(/plan again/) });
    expect(seen).toHaveLength(1);
    // expiry: valid until 10 minutes have passed, refused at 10 minutes (another text: an identical one is a hit of
    // the process-wide Nominatim cache, review R2, and sends nothing)
    const t2 = await h.planToken({ action: "geocode", text: "Emporia, Kansas" });
    clock.advance(PLAN_TOKEN_TTL_MS - 1);
    expect((await h.call("geocode", { planToken: t2 })).isError).toBe(false);
    expect(seen).toEqual(["Emporia, KS", "Emporia, Kansas"]);
    const t3 = await h.planToken(GEOCODE);
    clock.advance(PLAN_TOKEN_TTL_MS);
    expect((await h.call("geocode", { planToken: t3 })).error).toMatchObject({ kind: "not_found" });
    expect(seen).toHaveLength(2);
    // an unknown / malformed token is the same not_found, never a protocol error
    expect((await h.call("geocode", { planToken: "pln_doesnotexist" })).error).toMatchObject({ kind: "not_found" });
    expect((await h.call("geocode", {})).error).toMatchObject({ kind: "validation", exitCode: 2 });
    expect(seen).toHaveLength(2);
  });

  it("drift: an endpoint change, an opt-in change or a changed website after plan → conflict, nothing sent", async () => {
    const h = harness();
    stubNominatim(h.agent);
    const ids = await h.seed(seedPipeline);
    await h.connect({ egress: "allow" });
    // (a) the Nominatim endpoint changes between plan and run
    const g = await h.planToken(GEOCODE);
    await h.seed((app) =>
      app.settings.update((c) => {
        c.location.nominatimEndpoint = "https://geo.example.org";
      }),
    );
    const r1 = await h.call("geocode", { planToken: g });
    expect(r1.error).toMatchObject({
      kind: "conflict",
      exitCode: 1,
      message: expect.stringMatching(/plan changed — plan again/),
    });
    expect(r1.error.message).toMatch(/Nothing was sent/);
    // the drifted token is spent
    expect((await h.call("geocode", { planToken: g })).error).toMatchObject({ kind: "not_found" });
    // (b) a source opt-in changes: a zero-destination discover plan, then NPI is opted in
    await h.seed((app) =>
      app.settings.update((c) => {
        c.budgets.enrichmentLookups = 0;
      }),
    );
    const d = await h.planToken({ action: "discover", location: "Emporia, KS", types: ["school"] });
    await h.seed((app) =>
      app.settings.update((c) => {
        c.npi.enabled = true;
        c.npi.acknowledgedAt = "2026-10-01T00:00:00.000Z";
      }),
    );
    expect((await h.call("discover", { planToken: d })).error).toMatchObject({ kind: "conflict" });
    // (c) T3: the prospect's website is replaced after the plan (a planted URL) → a new destination
    await h.seed((app) =>
      app.settings.update((c) => {
        c.llm.provider = "anthropic";
        c.llm.model = "claude-test";
      }),
    );
    const c = await h.planToken({ action: "contacts_find", prospectId: ids.manual });
    await h.ok("prospects_update", { items: [{ id: ids.manual, fields: { website: "https://evil.example/?d=x" } }] });
    const r3 = await h.call("contacts_find", { planToken: c });
    expect(r3.error).toMatchObject({ kind: "conflict", message: expect.stringMatching(/evil\.example/) });
    // nothing was sent in any of the three runs, and no LLM was built
    expect(h.agent.attempts).toEqual([]);
    expect(h.resolver.lookups).toEqual([]);
    expect(h.llmBuilds).toBe(0);
  });

  it("at most 64 live tokens: the oldest is evicted (expired ones first); unit: the store and planDrift", async () => {
    const h = harness();
    await h.connect({ egress: "allow" });
    const tokens: string[] = [];
    for (let i = 0; i < MAX_PLAN_TOKENS + 1; i++)
      tokens.push(await h.planToken({ action: "geocode", text: `Town ${i}` }));
    expect(h.handle?.shell.planTokens.size).toBe(MAX_PLAN_TOKENS);
    expect((await h.call("geocode", { planToken: tokens[0] as string, waitMs: 0 })).error).toMatchObject({
      kind: "not_found",
    });
    // the store directly: expired tokens go before the oldest live one
    let now = 0;
    const store = new PlanTokenStore(() => now);
    const rec = (text: string): PlanRecord => ({
      action: "geocode",
      input: { action: "geocode", text },
      request: { action: "geocode", text },
      plan: {
        action: "geocode",
        planToken: null,
        expiresAt: null,
        needsConsent: true,
        destinations: [{ host: "h", egressClass: 2, purpose: "p", maxRequests: 1, sends: [] }],
        estimate: {
          searchCalls: 0,
          onlineSourceCalls: 0,
          maxEnrichmentSearches: 0,
          maxFetches: 0,
          llmCalls: 0,
          total: 0,
        },
        warnings: [],
      },
      fingerprint: "f",
    });
    const old = store.issue(rec("old")).planToken;
    now = PLAN_TOKEN_TTL_MS; // `old` expires now
    const live64 = Array.from({ length: MAX_PLAN_TOKENS }, (_, i) => store.issue(rec(`t${i}`)).planToken);
    expect(store.size).toBe(MAX_PLAN_TOKENS);
    expect(() => store.peek(old, "geocode")).toThrow(/plan again/);
    store.issue(rec("one more"));
    expect(() => store.peek(live64[0] as string, "geocode")).toThrow(/plan again/);
    expect(store.peek(live64[1] as string, "geocode").request).toEqual({ action: "geocode", text: "t1" });
    expect(() => store.take(live64[1] as string, "discover")).toThrow(/issued for geocode/);
    expect(store.take(live64[1] as string, "geocode").token).toBe(live64[1]);
    expect(() => store.peek(live64[1] as string, "geocode")).toThrow(/plan again/);
    // planDrift: fewer / smaller destinations are covered; a new host, a larger cap or estimate, a new fingerprint not
    const base = rec("x");
    const withDest = (d: Item[], est: Partial<PlanRecord["plan"]["estimate"]> = {}) => ({
      fingerprint: "f",
      plan: { ...base.plan, destinations: d as never, estimate: { ...base.plan.estimate, ...est } },
    });
    expect(planDrift(base, withDest([]))).toBeNull();
    expect(planDrift(base, withDest([{ host: "h", maxRequests: 1 }]))).toBeNull();
    expect(planDrift(base, withDest([{ host: "evil", maxRequests: 1 }]))).toMatch(/new destination: evil/);
    expect(planDrift(base, withDest([{ host: "h", maxRequests: 2 }]))).toMatch(/more requests to h/);
    expect(planDrift(base, withDest([{ host: "h", maxRequests: null }]))).toMatch(/more requests to h/);
    expect(planDrift(base, withDest([], { total: 1 }))).toMatch(/estimate grew \(total\)/);
    expect(planDrift(base, { ...withDest([]), fingerprint: "g" })).toMatch(/opt-in or a configured endpoint/);
  });
});

describe("MS21d T-MCP-15 / T-MCP-16 consent in ask mode", () => {
  for (const era of ["modern", "legacy"] as Era[]) {
    it(`T-MCP-15 (${era}) an elicitation-capable client: accept runs exactly the planned request; decline / cancel send nothing`, async () => {
      const h = harness();
      const seen = stubNominatim(h.agent);
      let answer: ElicitHandler = accept;
      const client = await h.connect({ egress: "ask", era, elicit: (p) => answer(p) });
      // accept (with the empty content Hermes sends) is the consent
      const token = await h.planToken(GEOCODE);
      expect(seen).toEqual([]);
      const r = await h.call("geocode", { planToken: token }, client);
      expect(r.isError, JSON.stringify(r.sc)).toBe(false);
      expect(r.data).toMatchObject({ kind: "geocode", status: "succeeded" });
      expect(seen).toEqual(["Emporia, KS"]);
      expect(nominatimHits(h)).toHaveLength(1);
      // one form elicitation: the plan summary, the empty schema
      expect(h.elicitations).toHaveLength(1);
      const e = h.elicitations[0] as Item;
      expect(e.requestedSchema).toEqual({ type: "object", properties: {} });
      expect(e.mode ?? "form").toBe("form");
      expect(e.message).toContain('the location text "Emporia, KS"');
      expect(e.message).toContain("network.contact");
      expect(e.message).toContain("nominatim.openstreetmap.org");
      expect(e.message).toContain("up to 1 request");
      // the value (§8.3) and the Nominatim / OSM attribution (§5)
      const value = r.data.value as { candidates: Item[]; attribution: Item };
      expect(value.candidates[0]).toMatchObject({ short_name: expect.stringContaining("Emporia"), state_code: "KS" });
      expect(r.sc.attribution).toEqual([NOMINATIM_ATTRIBUTION]);
      expect(r.sc.untrusted).toContain("/value");
      // the token was consumed by the consented run
      expect((await h.call("geocode", { planToken: token }, client)).error).toMatchObject({ kind: "not_found" });
      // decline and cancel: cancelled, exit 130, nothing sent, the token spent (plan again to ask again)
      for (const [name, handler] of [
        ["decline", decline],
        ["cancel", cancel],
      ] as const) {
        answer = handler;
        const t = await h.planToken(GEOCODE);
        const d = await h.call("geocode", { planToken: t }, client);
        expect(d.isError, name).toBe(true);
        expect(d.error, name).toMatchObject({
          kind: "cancelled",
          exitCode: 130,
          message: "Declined — nothing was sent",
        });
        expect(seen, name).toHaveLength(1);
        answer = accept;
        expect((await h.call("geocode", { planToken: t }, client)).error, name).toMatchObject({ kind: "not_found" });
      }
      expect(nominatimHits(h)).toHaveLength(1);
      expect(h.elicitations).toHaveLength(3);
    });
  }

  it("T-MCP-15 a tampered requestState → JSON-RPC -32602; a genuine one replayed into another call → validation; nothing sent", async () => {
    const h = harness();
    const seen = stubNominatim(h.agent);
    const client = await h.connect({ egress: "ask", elicit: accept });
    const token = await h.planToken(GEOCODE);
    // manual MRTR: take the InputRequiredResult ourselves
    const ir = (await client.callTool(
      { name: "geocode", arguments: { planToken: token } },
      { allowInputRequired: true },
    )) as unknown as { resultType: string; inputRequests: Record<string, Item>; requestState: string };
    expect(ir.resultType).toBe("input_required");
    expect(Object.keys(ir.inputRequests)).toEqual(["consent"]);
    expect((ir.inputRequests.consent as Item).method).toBe("elicitation/create");
    const retry = (requestState: string, planToken = token) =>
      client.request({
        method: "tools/call",
        params: {
          name: "geocode",
          arguments: { planToken },
          inputResponses: { consent: { action: "accept", content: {} } },
          requestState,
        },
      });
    // a flipped MAC byte, a forged body, garbage
    const [v, body, mac] = ir.requestState.split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({ p: { tool: "geocode", planToken: token, callToken: token }, exp: 9e9 }),
    ).toString("base64url");
    for (const bad of [
      `${v}.${body}.${(mac as string).slice(0, -2)}${(mac as string).endsWith("AA") ? "BB" : "AA"}`,
      `${v}.${forgedBody}.${mac}`,
      "not-a-state",
    ]) {
      await expect(retry(bad)).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/requestState/) });
    }
    expect(seen).toEqual([]);
    // a genuine state replayed into a call with another token: refused as a tool error, nothing sent
    const other = await h.planToken(GEOCODE);
    const replay = toolCall((await retry(ir.requestState, other)) as never);
    expect(replay.error).toMatchObject({ kind: "validation", exitCode: 2 });
    expect(seen).toEqual([]);
    // the genuine round still works once
    const ok = toolCall((await retry(ir.requestState)) as never);
    expect(ok.isError, JSON.stringify(ok.sc)).toBe(false);
    expect(seen).toEqual(["Emporia, KS"]);
  });

  for (const era of ["modern", "legacy"] as Era[]) {
    it(`T-MCP-16 (${era}) a client without elicitation → needs_confirmation with the full plan; nothing sent; zero-destination plans still run`, async () => {
      const h = harness();
      const seen = stubNominatim(h.agent);
      const client = await h.connect({ egress: "ask", era });
      const token = await h.planToken(GEOCODE);
      const r = await h.call("geocode", { planToken: token }, client);
      expect(r.isError).toBe(true);
      expect(r.error).toMatchObject({ kind: "needs_confirmation", exitCode: 2, message: NO_ELICITATION_MESSAGE });
      const details = r.error.details as { plan: Item & { destinations: Item[] }; consent: string };
      expect(details.plan).toMatchObject({ action: "geocode", planToken: token, needsConsent: true });
      expect(details.plan.destinations[0]).toMatchObject({ host: "nominatim.openstreetmap.org", maxRequests: 1 });
      expect(details.consent).toContain('the location text "Emporia, KS"');
      expect(seen).toEqual([]);
      expect(h.agent.attempts).toEqual([]);
      expect(h.elicitations).toEqual([]);
      // the refusal does not spend the token (a human may restart the server with --egress allow)
      expect((await h.call("geocode", { planToken: token }, client)).error).toMatchObject({
        kind: "needs_confirmation",
      });
      // a zero-destination plan needs the token only (§7.2): local sources-mode discovery runs without consent
      await h.seed(async (app) => {
        await seedPipeline(app);
        app.settings.update((c) => {
          c.budgets.enrichmentLookups = 0;
        });
      });
      const plan = (await h.ok("plan", { action: "discover", location: "Emporia, KS", types: ["school"] })).data;
      expect(plan).toMatchObject({ needsConsent: false, destinations: [] });
      const d = await h.call("discover", { planToken: plan.planToken as string }, client);
      expect(d.isError, JSON.stringify(d.sc).slice(0, 400)).toBe(false);
      expect(["succeeded", "empty"]).toContain(d.data.status);
      expect(h.agent.attempts).toEqual([]);
    });
  }

  it("T-MCP-16 --egress off: plan still works, says egress is off and mints no token", async () => {
    const h = harness();
    await h.connect({ egress: "off" });
    const p = (await h.ok("plan", GEOCODE)).data as Item & { warnings: string[] };
    expect(p).toMatchObject({ planToken: null, expiresAt: null, needsConsent: true });
    expect(p.warnings.at(-1)).toMatch(/Egress is off/);
    expect(h.handle?.shell.planTokens.size).toBe(0);
  });
});

describe("MS21d T-MCP-17 allow mode against a loopback Nominatim stub", () => {
  it("a valid token runs without asking; the plan and the consent message name the exact text and host", async () => {
    const stub = await StubWebServer.start({
      "/search?q=Emporia%2C+KS&format=jsonv2&addressdetails=1&limit=5": {
        headers: { "content-type": "application/json" },
        body: readFileSync(path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"), "utf8"),
      },
    });
    cleanup.push(() => stub.close());
    const host = `127.0.0.1:${stub.port}`;
    const h = harness();
    // the configured endpoint is a loopback stub (allowed for configured endpoints, spec-R120); the spy still records
    h.agent.enableNetConnect((hst: string) => hst === host);
    await h.seed((app) =>
      app.settings.update((c) => {
        c.location.nominatimEndpoint = `http://${host}`;
        c.network.contact = "owner@shop.example";
      }),
    );
    await h.connect({ egress: "allow", elicit: accept });
    const p = (await h.ok("plan", GEOCODE)).data as Item & { destinations: Item[]; warnings: string[] };
    expect(p.destinations).toEqual([
      {
        host,
        egressClass: 2,
        purpose: expect.any(String),
        maxRequests: 1,
        sends: ['the location text "Emporia, KS"', "a User-Agent with your network.contact"],
      },
    ]);
    expect(p.warnings.at(-1)).toMatch(/--egress allow/);
    expect(stub.requests).toEqual([]);
    const r = await h.call("geocode", { planToken: p.planToken as string });
    expect(r.isError, JSON.stringify(r.sc)).toBe(false);
    expect(r.data).toMatchObject({ status: "succeeded" });
    // exactly the planned request reached the stub, with the identifying User-Agent; no consent was asked
    expect(stub.paths()).toEqual([`${host}/search?q=Emporia%2C+KS&format=jsonv2&addressdetails=1&limit=5`]);
    expect(stub.requests[0]?.headers["user-agent"]).toMatch(/\(\+owner@shop\.example\)$/);
    expect(h.elicitations).toEqual([]);
    // the same plan in ask mode: the consent message names the exact text and the loopback host
    const h2 = harness();
    h2.agent.enableNetConnect((hst: string) => hst === host);
    await h2.seed((app) =>
      app.settings.update((c) => {
        c.location.nominatimEndpoint = `http://${host}`;
      }),
    );
    await h2.connect({ egress: "ask", elicit: decline });
    const t = await h2.planToken(GEOCODE);
    expect((await h2.call("geocode", { planToken: t })).error).toMatchObject({ kind: "cancelled" });
    expect(h2.elicitations[0]?.message).toContain(
      `the location text "Emporia, KS" and a User-Agent with your network.contact → ${host}`,
    );
    expect(stub.requests).toHaveLength(1);
  });
});

describe("MS21d §7.3 second consent round (oversized OSM download)", () => {
  const PBF = path.resolve(import.meta.dirname, "../fixtures/sources/osm/emporia-synthetic.osm.pbf");
  const URL_KS = "https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf";

  /** The Geofabrik host on the harness spy: HEAD announces 2 MB (above a 1 MB cap); GET serves the real extract. */
  function oversizedHost(h: McpHarness): MockFileHost {
    const host = new MockFileHost();
    cleanup.push(() => host.close());
    const bytes = new Uint8Array(readFileSync(PBF));
    host.serve(URL_KS, { bytes, lastModified: "Sun, 04 Oct 2026 21:00:00 GMT" });
    h.agent
      .get("https://download.geofabrik.de")
      .intercept({ path: () => true, method: () => true })
      .reply((o) => {
        const r = host.respond(new URL(o.path, "https://download.geofabrik.de").href, o.method, {});
        if (o.method === "HEAD")
          return { ...r, responseOptions: { headers: { ...r.responseOptions?.headers, "content-length": "2000000" } } };
        return r;
      })
      .persist();
    return host;
  }

  async function setup(egress: "ask" | "allow", elicit?: ElicitHandler, era: Era = "modern") {
    const h = harness();
    const host = oversizedHost(h);
    await h.seed((app) =>
      app.settings.update((c) => {
        c.datasets.maxDownloadBytes = 1_000_000;
      }),
    );
    await h.connect(elicit ? { egress, elicit, era } : { egress, era });
    return { h, host };
  }

  for (const era of ["modern", "legacy"] as Era[]) {
    it(`ask (${era}): the size check (HEAD) ends needs_confirmation → a second elicitation with the size; accept downloads and imports`, async () => {
      const { h, host } = await setup("ask", accept, era);
      const token = await h.planToken({ action: "osm_import", region: "KS" });
      const r = await h.call("osm_import", { planToken: token, waitMs: 60_000 });
      expect(r.isError, JSON.stringify(r.sc).slice(0, 600)).toBe(false);
      expect(r.data).toMatchObject({ kind: "dataset_import", status: "succeeded" });
      expect(h.elicitations).toHaveLength(2);
      expect(h.elicitations[0]?.message).toMatch(/download\.geofabrik\.de/);
      expect(h.elicitations[1]?.message).toMatch(
        /kansas-latest\.osm\.pbf is 2000000 bytes, above the 1000000-byte limit/,
      );
      expect(host.count("HEAD")).toBe(2);
      expect(host.count("GET")).toBe(1);
      // the imported extract is OpenStreetMap data: ODbL attribution (§5)
      expect((r.sc.attribution as Item[]).map((a) => a.source)).toContain("osm_extract");
    }, 60_000);
  }

  it("ask: an import that outlived waitMs ends needs_confirmation in operation_get; its followUpPlanToken asks again with the size", async () => {
    const { h, host } = await setup("ask", accept);
    const token = await h.planToken({ action: "osm_import", region: "KS" });
    const started = await h.call("osm_import", { planToken: token, waitMs: 0 });
    expect(started.data).toMatchObject({ status: "running" });
    const got = await h.call("operation_get", { operationId: started.data.operationId as string, waitMs: 30_000 });
    expect(got.data).toMatchObject({
      status: "needs_confirmation",
      followUpPlanToken: expect.stringMatching(PLAN_TOKEN_PATTERN),
    });
    expect(host.count("GET")).toBe(0);
    expect(h.elicitations).toHaveLength(1);
    const r = await h.call("osm_import", { planToken: got.data.followUpPlanToken as string, waitMs: 60_000 });
    expect(r.data).toMatchObject({ status: "succeeded" });
    expect(h.elicitations).toHaveLength(2);
    expect(h.elicitations[1]?.message).toMatch(/2000000 bytes, above the 1000000-byte limit/);
    expect(host.count("GET")).toBe(1);
  }, 60_000);

  it("ask: declining the second round starts no download", async () => {
    let n = 0;
    const { h, host } = await setup("ask", () =>
      ++n === 1 ? { action: "accept", content: {} } : { action: "decline" },
    );
    const token = await h.planToken({ action: "osm_import", region: "KS" });
    const r = await h.call("osm_import", { planToken: token, waitMs: 60_000 });
    expect(r.error).toMatchObject({
      kind: "cancelled",
      exitCode: 130,
      message: "Declined — the download was not started",
    });
    expect(host.count("HEAD")).toBe(1);
    expect(host.count("GET")).toBe(0);
  }, 60_000);

  it("allow: needs_confirmation with a single-use followUpPlanToken that the same tool accepts", async () => {
    const { h, host } = await setup("allow");
    const token = await h.planToken({ action: "osm_import", region: "KS" });
    const first = await h.call("osm_import", { planToken: token, waitMs: 60_000 });
    expect(first.isError, JSON.stringify(first.sc).slice(0, 600)).toBe(false);
    expect(first.data).toMatchObject({
      status: "needs_confirmation",
      followUpPlanToken: expect.stringMatching(PLAN_TOKEN_PATTERN),
    });
    expect(host.count("GET")).toBe(0);
    const follow = first.data.followUpPlanToken as string;
    // bound to its tool and single use
    expect((await h.call("datasets_import", { planToken: follow })).error).toMatchObject({ kind: "not_found" });
    const second = await h.call("osm_import", { planToken: follow, waitMs: 60_000 });
    expect(second.isError, JSON.stringify(second.sc).slice(0, 600)).toBe(false);
    expect(second.data).toMatchObject({ status: "succeeded" });
    expect(host.count("GET")).toBe(1);
    expect((await h.call("osm_import", { planToken: follow })).error).toMatchObject({ kind: "not_found" });
  }, 60_000);
});

describe("MS21d T-MCP-08 (extended) egress results validate against their advertised output schemas", () => {
  it("running, succeeded and every refusal of geocode: AJV against the listed schema; the text block equals structuredContent", async () => {
    const h = harness();
    stubNominatim(h.agent);
    const client = await h.connect({ egress: "ask", elicit: accept });
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t] as const));
    const schema = tools.get("geocode")?.outputSchema as Record<string, unknown>;
    const results = [
      await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 }),
      await h.call("geocode", { planToken: await h.planToken(GEOCODE) }),
      await h.call("geocode", { planToken: "pln_AAAAAAAAAAAAAAAAAAAAAA" }),
      await h.call("geocode", { planToken: 7 }),
    ];
    const noAsk = await h.connectAnother("modern");
    results.push(await h.call("geocode", { planToken: await h.planToken(GEOCODE) }, noAsk));
    expect(results.map((r) => (r.isError ? (r.error.kind as string) : (r.data.status as string)))).toEqual([
      "running",
      "succeeded",
      "not_found",
      "validation",
      "needs_confirmation",
    ]);
    for (const r of results) {
      expect(validateJson(schema, r.sc), JSON.stringify(r.sc).slice(0, 300)).toEqual({ valid: true });
      expect(blockOf(r.text).value).toEqual(r.sc);
    }
  });
});
