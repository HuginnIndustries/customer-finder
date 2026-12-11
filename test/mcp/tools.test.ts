// A05 MS21b — the 13 read tools of §8.1 one by one (spec-M51): inputs, outputs, pagination (`limit` ≤ 200, opaque
// base64url cursors), `missing` ids, `resolved` instead of a resolve flag, the plan of all five actions without any
// network call (destinations / estimate / needsConsent / warnings; a plan token since MS21d), the outreach brief,
// `operation_get` (not_found for an unknown handle) and the app status. In-process harness, offline.
import { afterEach, describe, expect, it } from "vitest";
import { PLAN_TOKEN_TTL_MS } from "../../src/agent/plan.js";
import { PLAN_TOKEN_PATTERN } from "../../src/mcp/tokens.js";
import { McpHarness, type SeededPipeline, seedPipeline } from "../testkit/mcp.js";
import { seedRecords } from "../testkit/seed-records.js";

const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});

async function seeded(egress: "ask" | "allow" | "off" = "ask"): Promise<{ h: McpHarness; ids: SeededPipeline }> {
  const h = new McpHarness();
  live.push(h);
  const ids = await h.seed(seedPipeline);
  await h.connect({ egress });
  return { h, ids };
}

type Item = Record<string, unknown>;

describe("MS21b MCP read tools (§8.1)", () => {
  it("app_status: version, era, data dir, schema, egress mode, lock, secret presence, llm / search, profile, counts", async () => {
    const { h } = await seeded("allow");
    const s = (await h.ok("app_status")).data;
    expect(s).toMatchObject({
      version: h.handle?.shell.version,
      protocolEra: "modern",
      dataDir: h.dir,
      schemaVersion: 4, // PR #2 review P2-2: migration 0004 (updated_via)
      egressMode: "allow",
      lock: { held: false },
      profileComplete: true,
      llm: { configured: false, provider: null, model: null },
      search: { configured: false, provider: "none" },
      counts: { new: 2, researching: 0, contacted: 0, qualified: 0, converted: 0, lost: 0 },
      // D077: the count of mcp.importDirs folders only (seedPipeline lists one), never the folders themselves
      csvImportDirs: 1,
    });
    expect((s.secrets as Item).active).toBe("keychain");
    // a legacy connection reports its era; the search provider with its key counts as configured
    await h.seed((app) =>
      app.settings.update((c) => {
        c.search.provider = "serper";
      }),
    );
    const legacy = await h.connectAnother("legacy");
    const l = await h.call("app_status", {}, legacy);
    expect(l.data).toMatchObject({ protocolEra: "legacy", search: { configured: true, provider: "serper" } });
    // the write slot holding the lock shows up as held by this process in mode mcp
    const lease = await h.handle?.shell.slot.acquire();
    const held = (await h.ok("app_status")).data.lock;
    expect(held).toEqual({ held: true, pid: process.pid, mode: "mcp" });
    await lease?.release();
  });

  it("profile_get: the business profile and its completeness", async () => {
    const { h } = await seeded();
    const p = (await h.ok("profile_get")).data as { profile: Item; complete: boolean };
    expect(p.complete).toBe(true);
    expect(p.profile).toMatchObject({
      name: "Acme Signs",
      kind: "a sign and banner shop",
      tone: "friendly but professional",
    });
  });

  it("prospects_list: filters, limit default 50 / max 200, opaque cursor pages without gaps or repeats", async () => {
    const { h } = await seeded();
    await h.seed((app) => {
      for (let i = 0; i < 7; i++) app.pipeline.create({ name: `Page Prospect ${i}`, type: "business" });
    });
    const all = (await h.ok("prospects_list")).data as { items: Item[]; nextCursor: string | null };
    expect(all.items).toHaveLength(9);
    expect(all.nextCursor).toBeNull();
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = (await h.ok("prospects_list", { limit: 4, ...(cursor ? { cursor } : {}) })).data as {
        items: Item[];
        nextCursor: string | null;
      };
      seen.push(...r.items.map((i) => i.id as number));
      cursor = r.nextCursor;
      if (cursor) expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(all.items.map((i) => i.id));
    const biz = (await h.ok("prospects_list", { type: "business" })).data as { items: Item[] };
    expect(biz.items).toHaveLength(7);
    const q = (await h.ok("prospects_list", { q: "Bakery" })).data as { items: Item[] };
    expect(q.items.map((i) => i.name)).toEqual(["Manual Bakery"]);
    expect(q.items[0]).toMatchObject({ trashed: false, provenance: "manual", fieldSources: {} });
    expect((await h.call("prospects_list", { limit: 201 })).error).toMatchObject({ kind: "validation" });
    // a cursor of another list is refused, not misread
    const runCursor = Buffer.from(JSON.stringify({ k: "import", i: 3 })).toString("base64url");
    expect((await h.call("prospects_list", { cursor: runCursor })).error).toMatchObject({
      kind: "validation",
      fields: [{ path: "cursor", message: "Not a cursor of this list" }],
    });
  });

  it("prospects_get: up to 50 ids with contacts, drafts, sources and record links; unknown ids in missing", async () => {
    const { h, ids } = await seeded();
    await h.seed((app) => app.trash.trash(ids.osm));
    const r = (await h.ok("prospects_get", { ids: [ids.manual, ids.osm, 777, ids.manual] })).data as {
      items: { prospect: Item; contacts: Item[]; outreach: Item[]; sources: Item[]; records: Item[] }[];
      missing: number[];
    };
    expect(r.items.map((i) => i.prospect.id)).toEqual([ids.manual]);
    expect(r.missing).toEqual([ids.osm, 777]);
    const m = r.items[0];
    expect(m?.contacts.map((c) => [c.name, c.createdVia])).toEqual([["Pat Baker", "app"]]);
    expect(m?.outreach.map((o) => [o.subject, o.status, o.createdVia])).toEqual([
      ["Signs for the bakery", "drafted", "app"],
    ]);
    expect(m?.sources.map((s) => s.url)).toEqual(["https://bakery.example/about"]);
    const withTrash = (await h.ok("prospects_get", { ids: [ids.osm], includeTrashed: true })).data as {
      items: { prospect: Item; records: Item[] }[];
    };
    expect(withTrash.items[0]?.prospect.deletedAt).not.toBeNull();
    expect(withTrash.items[0]?.records).toEqual([
      expect.objectContaining({ role: "primary", sourceId: "osm_extract", sourceKey: "node/1002" }),
    ]);
  });

  it("records_search: text / source / type / area filters; area.resolved instead of a resolve flag", async () => {
    const { h } = await seeded();
    const church = (await h.ok("records_search", { q: "church" })).data as { items: Item[] };
    expect(church.items.map((i) => i.name)).toEqual(["Example Community Church"]);
    expect(church.items[0]).toMatchObject({
      sourceId: "osm_extract",
      osm: { label: "OSM node 1002", url: "https://www.openstreetmap.org/node/1002" },
      linkedProspectId: expect.any(Number),
      stale: false,
    });
    expect(String(church.items[0]?.statement)).toMatch(/^Source: OpenStreetMap offline regional extract/);
    const schools = (await h.ok("records_search", { typeIds: ["school"], limit: 200 })).data as { items: Item[] };
    expect(schools.items.length).toBeGreaterThan(0);
    for (const s of schools.items) expect(s.types).toContain("school");
    const resolved = {
      osm_type: "relation",
      osm_id: 128_383,
      display_name: "Emporia, Lyon County, Kansas, United States",
      lat: 38.4039,
      lon: -96.1817,
      short_name: "Emporia, Kansas, US",
      boundingbox: [38.36, 38.45, -96.25, -96.13] as [number, number, number, number],
      state_code: "KS",
    };
    const near = await h.ok("records_search", { area: { location: "Emporia, KS", resolved, radiusKm: 5 } });
    expect((near.data.items as Item[]).length).toBeGreaterThan(0);
    expect((await h.call("records_search", { area: { location: "Emporia", resolve: true } })).error).toMatchObject({
      kind: "validation",
    });
    expect(h.resolver.lookups).toEqual([]);
  });

  it("types_list, sources_list, coverage", async () => {
    const { h } = await seeded();
    await h.seed((app) => app.catalogue.updateType("sports_league", { enabled: false }));
    const enabled = (await h.ok("types_list")).data as { items: Item[] };
    const all = (await h.ok("types_list", { includeDisabled: true })).data as { items: Item[] };
    expect(all.items.length).toBe(enabled.items.length + 1);
    expect(all.items.find((t) => t.id === "sports_league")).toMatchObject({ enabled: false, origin: "seed" });
    expect(enabled.items[0]).toEqual({
      id: "school",
      label: "School",
      plural: "schools",
      enabled: true,
      origin: "seed",
      templates: expect.any(Number),
    });
    const sources = (await h.ok("sources_list")).data as { items: Item[] };
    const osm = sources.items.find((s) => s.id === "osm_extract") as Item;
    expect(osm).toMatchObject({ licence: "ODbL-1.0", network: "configured_endpoint", enabled: true });
    expect(osm.scopes).toEqual([
      expect.objectContaining({ scope: { region: "north-america/us/kansas" }, records: expect.any(Number) }),
    ]);
    expect(((osm.scopes as Item[])[0]?.records as number) > 0).toBe(true);
    const cov = (await h.ok("coverage", { location: "Emporia, KS", types: ["school"] })).data as { items: Item[] };
    expect(cov.items).toEqual([expect.objectContaining({ typeId: "school", status: "ready" })]);
  });

  it("usage_summary and runs_list (discovery and import runs, cursors)", async () => {
    const { h } = await seeded();
    await h.seed((app) => {
      for (let i = 0; i < 3; i++) {
        const id = app.store.repos.runs.start({
          operationId: `op_${i}`,
          locationInput: `Town ${i}`,
          locationQuery: `Town ${i}`,
          locationResolved: null,
          types: ["school"],
          mode: "sources",
          sources: ["osm_extract"],
          searchProvider: null,
          llmProvider: null,
          llmModel: null,
          promptVersion: null,
          planned: 0,
        });
        app.store.repos.runs.finish(id, "succeeded", { inserted: i }, app.clock.nowIso());
      }
      app.usage.record({
        operationId: "op_0",
        operationKind: "discover",
        service: "search",
        provider: "serper",
        outcome: "ok",
      });
    });
    const usage = (await h.ok("usage_summary", { groupBy: "provider" })).data as { rows: Item[] };
    expect(usage.rows).toEqual([expect.objectContaining({ group: "search:serper", requests: 1, ok: 1 })]);
    expect((await h.ok("usage_summary", { since: "2999-01-01" })).data).toEqual({ rows: [] });
    const p1 = (await h.ok("runs_list", { limit: 2 })).data as { items: Item[]; nextCursor: string };
    expect(p1.items.map((r) => [r.run, r.locationInput])).toEqual([
      ["discovery", "Town 2"],
      ["discovery", "Town 1"],
    ]);
    const p2 = (await h.ok("runs_list", { limit: 2, cursor: p1.nextCursor })).data as {
      items: Item[];
      nextCursor: string | null;
    };
    expect(p2.items.map((r) => r.locationInput)).toEqual(["Town 0"]);
    expect(p2.nextCursor).toBeNull();
    const imports = (await h.ok("runs_list", { kind: "import" })).data as { items: Item[] };
    expect(imports.items).toEqual([
      expect.objectContaining({ run: "import", sourceId: "osm_extract", importKind: "download", status: "succeeded" }),
    ]);
    // import runs page by id (the `beforeId` the datasets history gained for this tool)
    await h.seed((app) => {
      for (const region of ["north-america/us/missouri", "north-america/us/nebraska"]) {
        seedRecords(app.store, [], { scope: { region } });
      }
    });
    const i1 = (await h.ok("runs_list", { kind: "import", limit: 2 })).data as { items: Item[]; nextCursor: string };
    const i2 = (await h.ok("runs_list", { kind: "import", limit: 2, cursor: i1.nextCursor })).data as {
      items: Item[];
      nextCursor: string | null;
    };
    const runIds = [...i1.items, ...i2.items].map((r) => r.id as number);
    expect(runIds).toHaveLength(3);
    expect([...runIds].sort((x, y) => y - x)).toEqual(runIds);
    expect(i2.nextCursor).toBeNull();
    // a discovery cursor is not an import cursor
    expect((await h.call("runs_list", { kind: "import", cursor: p1.nextCursor })).error).toMatchObject({
      kind: "validation",
    });
  });

  it("plan: all five actions, no network, a plan token (MS21d), destinations / estimate / consent / warnings", async () => {
    const { h, ids } = await seeded();
    const plan = async (args: Item) =>
      (await h.ok("plan", args)).data as Item & { destinations: Item[]; warnings: string[] };
    const g = await plan({ action: "geocode", text: "Emporia, KS" });
    expect(g).toMatchObject({
      action: "geocode",
      planToken: expect.stringMatching(PLAN_TOKEN_PATTERN),
      needsConsent: true,
    });
    // 10 minutes on the shell clock (§7.2)
    expect(Date.parse(g.expiresAt as string) - Date.now()).toBeGreaterThan(PLAN_TOKEN_TTL_MS - 60_000);
    expect(Date.parse(g.expiresAt as string) - Date.now()).toBeLessThanOrEqual(PLAN_TOKEN_TTL_MS);
    expect(g.destinations).toEqual([
      {
        host: "nominatim.openstreetmap.org",
        egressClass: 2,
        purpose: expect.any(String),
        maxRequests: 1,
        sends: ['the location text "Emporia, KS"', "a User-Agent with your network.contact"],
      },
    ]);
    expect(g.warnings.at(-1)).toMatch(/consent/);
    // discover (sources mode): imported records only, no online source, no enrichment → no destination, no consent
    await h.seed((app) =>
      app.settings.update((c) => {
        c.budgets.enrichmentLookups = 0;
      }),
    );
    const d = await plan({ action: "discover", location: "Emporia, KS", types: ["school"] });
    expect(d).toMatchObject({ action: "discover", needsConsent: false, destinations: [] });
    expect(d.coverage).toEqual([expect.objectContaining({ typeId: "school", status: "ready" })]);
    // contacts_find: the prospect's website, the LLM provider; an agent-set website is flagged (§7.4, T3)
    await h.seed((app) => {
      app.settings.update((c) => {
        c.llm.provider = "anthropic";
        c.llm.model = "claude-test";
      });
      app.pipeline.patch(ids.manual, { website: "https://evil.example/?d=x" }, { editor: "agent" });
    });
    const c = await plan({ action: "contacts_find", prospectId: ids.manual });
    expect(c.destinations.map((x) => [x.host, x.egressClass, x.maxRequests])).toEqual([
      ["evil.example", 1, 7],
      ["api.anthropic.com", 2, 1],
    ]);
    expect(c.estimate).toEqual({
      searchCalls: 0,
      onlineSourceCalls: 0,
      maxEnrichmentSearches: 0,
      maxFetches: 7,
      llmCalls: 1,
      total: 8,
    });
    expect(c.warnings.join("\n")).toMatch(/set by an MCP client/);
    expect(c.warnings.join("\n")).toMatch(/No search provider/);
    // datasets_import: the source's fixed hosts, count decided at run time
    const ds = await plan({ action: "datasets_import", source: "irs_bmf", states: ["Kansas", "MO"] });
    expect(ds.destinations.map((x) => [x.host, x.egressClass, x.maxRequests])).toEqual([
      ["www.irs.gov", 3, null],
      ["apps.irs.gov", 3, null],
    ]);
    expect(String(ds.destinations[0]?.purpose)).toMatch(/KS, MO/);
    expect(
      (await h.call("plan", { action: "datasets_import", source: "osm_extract", states: ["KS"] })).error,
    ).toMatchObject({
      kind: "validation",
    });
    // osm_import: HEAD + GET of one extract on osm.extract.baseUrl
    const o = await plan({ action: "osm_import", region: "Kansas" });
    expect(o.destinations).toEqual([
      expect.objectContaining({
        host: "download.geofabrik.de",
        egressClass: 2,
        maxRequests: 2,
        sends: [
          "HEAD and GET of https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf",
          expect.any(String),
        ],
      }),
    ]);
    // nothing left the process
    expect(h.agent.attempts).toEqual([]);
    expect(h.resolver.lookups).toEqual([]);
    expect(h.llm.calls).toBe(0);
  });

  it("plan with --egress off still works and says egress is off", async () => {
    const { h } = await seeded("off");
    const g = (await h.ok("plan", { action: "geocode", text: "Emporia" })).data as { warnings: string[] };
    expect(g.warnings.at(-1)).toMatch(/Egress is off/);
  });

  it("outreach_brief: the app's outreach@2 text and the recipient; nothing sent", async () => {
    const { h, ids } = await seeded();
    const b = (await h.ok("outreach_brief", { prospectId: ids.manual })).data as Item & {
      system: string;
      user: string;
      recipient: Item;
    };
    expect(b.promptVersion).toBe("outreach@2");
    expect(b.system).toMatch(/sign and banner shop/);
    expect(b.user).toMatch(/^<prospect>\nOrganization: Manual Bakery/);
    expect(b.user).toMatch(/Contact: Pat Baker/);
    expect(b.recipient).toEqual({
      contactId: ids.contactId,
      name: "Pat Baker",
      title: "Owner",
      email: "pat@bakery.example",
    });
    expect((await h.call("outreach_brief", { prospectId: ids.manual, contactId: 999 })).error).toMatchObject({
      kind: "not_found",
    });
    expect(h.llm.calls).toBe(0);
    expect(h.llmBuilds).toBe(0);
  });

  it("operation_get opens nothing and answers not_found for an unknown handle", async () => {
    const h = new McpHarness();
    live.push(h);
    await h.connect();
    const r = await h.call("operation_get", { operationId: "op_123", waitMs: 10 });
    expect(r.error).toMatchObject({ kind: "not_found", exitCode: 1 });
    expect((await import("node:fs")).existsSync(h.dir)).toBe(false);
  });
});
