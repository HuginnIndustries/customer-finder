// A05 MS21b–d — no network from the MCP shell's read and local-write side (spec-M51; §3, §8.1, §8.2, §11 T2/T6):
// T-MCP-02 (the MCP server opens no socket other than stdio — the T-ARCH-06 spy on net / dns / fetch / listen, plus a
// static check of src/mcp) and T-MCP-13 (every read tool, with arguments that name hosts, places and websites, and every
// local write tool, under a disallow-all MockAgent dispatcher and a resolver spy: zero dispatches, zero lookups, no LLM
// built; MS21d: the five egress tools called without a valid token, without an elicitation-capable client in `ask`
// mode, or declined, make zero attempts too).
import dns from "node:dns";
import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractImports } from "../arch/rings.js";
import { everyWriteCall, McpHarness, runWriteSequence, seedPipeline, writeCsvList } from "../testkit/mcp.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});

/** Every read tool with arguments that would reach the network if a tool resolved, geocoded or fetched. */
function everyReadCall(ids: { osm: number; manual: number; contactId: number }): [string, Record<string, unknown>][] {
  return [
    ["app_status", {}],
    ["profile_get", {}],
    ["prospects_list", { q: "bakery.example" }],
    ["prospects_get", { ids: [ids.manual, ids.osm] }],
    ["records_search", { q: "church", area: { location: "Emporia, KS", radiusKm: 10 } }],
    ["types_list", { includeDisabled: true }],
    ["sources_list", {}],
    ["coverage", { location: "Emporia, KS" }],
    ["usage_summary", { groupBy: "service" }],
    ["runs_list", { kind: "import" }],
    ["plan", { action: "geocode", text: "Emporia, KS" }],
    ["plan", { action: "discover", location: "Emporia, KS", types: ["school"] }],
    ["plan", { action: "contacts_find", prospectId: ids.manual }],
    ["plan", { action: "datasets_import", source: "irs_bmf", states: ["KS"] }],
    ["plan", { action: "osm_import", region: "north-america/us/kansas" }],
    ["outreach_brief", { prospectId: ids.manual, contactId: ids.contactId }],
    ["operation_get", { operationId: "op_1", waitMs: 0 }],
  ];
}

describe("MS21b MCP: no network on the read side", () => {
  it("T-MCP-02 the MCP server opens no socket other than stdio (connect / listen / dns / fetch spy)", async () => {
    const opened: string[] = [];
    const origConnect = net.Socket.prototype.connect;
    const origListen = net.Server.prototype.listen;
    const origLookup = dns.lookup;
    const origFetch = globalThis.fetch;
    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      opened.push(`connect:${JSON.stringify(args[0])}`);
      return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    } as typeof net.Socket.prototype.connect;
    net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
      opened.push(`listen:${JSON.stringify(args[0])}`);
      return (origListen as (...a: unknown[]) => net.Server).apply(this, args);
    } as typeof net.Server.prototype.listen;
    (dns as { lookup: unknown }).lookup = (...args: unknown[]) => {
      opened.push(`dns:${String(args[0])}`);
      return (origLookup as (...a: unknown[]) => void)(...args);
    };
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      opened.push(`fetch:${String(args[0])}`);
      return origFetch(...args);
    }) as typeof fetch;
    try {
      // the real adapters (no dispatcher / resolver seam): only the keychain is in memory
      const h = new McpHarness();
      live.push(h);
      h.hooks = { keyring: h.keyring };
      const ids = await h.seed(seedPipeline);
      const c = await h.connect({ egress: "allow" });
      await c.listTools();
      for (const [name, args] of everyReadCall(ids)) await h.call(name, args);
      // MS21c: every local write tool too (real adapters: the tabular reader for csv_import, the export writer)
      const done = await runWriteSequence(everyWriteCall(ids, writeCsvList(h.base, 3)), (name, args) =>
        h.call(name, args),
      );
      // PR #2 review P2-8: every write really ran (a per-item failure is no proof that the success path sends nothing)
      for (const { name, r } of done) {
        expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(false);
        expect((r.sc.data as { failed?: number } | undefined)?.failed ?? 0, name).toBe(0);
      }
      await h.connectAnother("legacy");
      await h.handle?.close();
    } finally {
      net.Socket.prototype.connect = origConnect;
      net.Server.prototype.listen = origListen;
      (dns as { lookup: unknown }).lookup = origLookup;
      globalThis.fetch = origFetch;
    }
    expect(opened).toEqual([]);
  });

  it("T-MCP-02 (static) src/mcp imports no network module (A06: node:http in agent-client.ts only, to 127.0.0.1); stdio is the only transport", () => {
    const dir = path.join(ROOT, "src/mcp");
    const NETWORK = /^(node:)?(net|http|https|http2|dgram|tls|dns)(\/|$)/;
    // A06 (D064): the router's client of serve's agent route — node:http, to the loopback listener only
    const ROUTE_CLIENT = "agent-client.ts";
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files).toEqual(
      expect.arrayContaining(["main.ts", "run.ts", "server.ts", "shell.ts", "slot.ts", "envelope.ts", "tools.ts"]),
    );
    const seen = new Set<string>();
    for (const f of files) {
      const src = readFileSync(path.join(dir, f), "utf8");
      for (const i of extractImports(src)) {
        seen.add(i.specifier);
        if (f === ROUTE_CLIENT && i.specifier === "node:http") continue;
        expect(NETWORK.test(i.specifier), `${f}: ${i.specifier}`).toBe(false);
        // the SDK's HTTP transports are not used (stdio only, §3)
        expect(i.specifier, f).not.toMatch(/@modelcontextprotocol\/server\/(streamable|sse|http|express|hono)/i);
      }
      expect(src, f).not.toMatch(/createMcpHandler|StreamableHTTP|SSEServerTransport/);
    }
    expect(seen).toContain("@modelcontextprotocol/server/stdio");
    // the route client dials 127.0.0.1 and nothing else (no host from outside the file)
    const client = readFileSync(path.join(dir, ROUTE_CLIENT), "utf8");
    const hosts = [...client.matchAll(/\bhost: ([^,\n]+)/g)].map((m) => m[1]);
    expect(hosts).toHaveLength(2);
    expect(hosts[0]).toBe('"127.0.0.1"');
    expect(hosts[1]).toMatch(/^`127\.0\.0\.1:\$\{target\.port\}`$/);
    expect(client).not.toMatch(/https|globalThis\.fetch|\bfetch\(/);
  });

  it("T-MCP-13 every read tool under a disallow-all dispatcher and a resolver spy: zero egress", async () => {
    for (const egress of ["ask", "allow", "off"] as const) {
      const h = new McpHarness();
      live.push(h);
      const ids = await h.seed(async (app) => {
        const s = await seedPipeline(app);
        // providers configured, so a tool that wanted to call one could
        app.settings.update((c) => {
          c.search.provider = "serper";
          c.llm.provider = "anthropic";
          c.llm.model = "claude-test";
        });
        await app.settings.setSecret("llm:anthropic", "sk-ant-T-MCP-13-0123456789");
        return s;
      });
      await h.connect({ egress });
      let calls = 0;
      for (const [name, args] of everyReadCall(ids)) {
        const r = await h.call(name, args);
        if (name !== "operation_get") expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 200)}`).toBe(false);
        calls++;
      }
      expect(calls).toBe(17);
      expect(h.agent.attempts, egress).toEqual([]);
      expect(h.resolver.lookups, egress).toEqual([]);
      expect(h.llm.calls, egress).toBe(0);
    }
  });

  it("T-MCP-13 every local write tool under a disallow-all dispatcher and a resolver spy: zero egress (MS21c)", async () => {
    for (const egress of ["ask", "allow", "off"] as const) {
      const h = new McpHarness();
      live.push(h);
      const ids = await h.seed(async (app) => {
        const s = await seedPipeline(app);
        app.settings.update((c) => {
          c.search.provider = "serper";
          c.llm.provider = "anthropic";
          c.llm.model = "claude-test";
        });
        await app.settings.setSecret("llm:anthropic", "«redacted:sk-…»");
        return s;
      });
      await h.connect({ egress });
      const seq = everyWriteCall(ids, writeCsvList(h.base, 5));
      const done = await runWriteSequence(seq, (name, args) => h.call(name, args));
      for (const { name, r } of done) {
        expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(false);
        // PR #2 review P2-8: no per-item failure either — every batch item took its success path (records_promote too)
        expect((r.sc.data as { failed?: number } | undefined)?.failed ?? 0, name).toBe(0);
      }
      expect(new Set(done.map((d) => d.name)).size).toBe(19);
      expect(h.agent.attempts, egress).toEqual([]);
      expect(h.resolver.lookups, egress).toEqual([]);
      expect(h.llm.calls, egress).toBe(0);
      expect(h.llmBuilds, egress).toBe(0);
    }
  });

  it("T-MCP-13 (MS21d) the egress tools without a valid token, without elicitation or declined: zero egress attempts", async () => {
    const EGRESS = ["geocode", "discover", "contacts_find", "datasets_import", "osm_import"] as const;
    for (const egress of ["ask", "allow"] as const) {
      for (const client of ["none", "declining"] as const) {
        const h = new McpHarness();
        live.push(h);
        const ids = await h.seed(async (app) => {
          const s = await seedPipeline(app);
          app.settings.update((c) => {
            c.search.provider = "serper";
            c.llm.provider = "anthropic";
            c.llm.model = "claude-test";
          });
          await app.settings.setSecret("llm:anthropic", "«redacted:sk-…»");
          return s;
        });
        await h.connect(client === "declining" ? { egress, elicit: () => ({ action: "decline" }) } : { egress });
        // a plan of every action, each with at least one destination (so ask mode needs consent)
        const plans: Record<(typeof EGRESS)[number], Record<string, unknown>> = {
          geocode: { action: "geocode", text: "Emporia, KS" },
          discover: { action: "discover", location: "Emporia, KS", types: ["school"] },
          contacts_find: { action: "contacts_find", prospectId: ids.manual },
          datasets_import: { action: "datasets_import", source: "irs_bmf", states: ["KS"] },
          osm_import: { action: "osm_import", region: "KS" },
        };
        const tokens: Record<string, string> = {};
        for (const name of EGRESS) {
          const p = (await h.ok("plan", plans[name])).data as { planToken: string; needsConsent: boolean };
          expect(p.needsConsent, name).toBe(true);
          tokens[name] = p.planToken;
        }
        for (const name of EGRESS) {
          // no token, an unknown token, another tool's token: refused before anything else
          expect((await h.call(name, {})).error, name).toMatchObject({ kind: "validation" });
          expect((await h.call(name, { planToken: "pln_AAAAAAAAAAAAAAAAAAAAAA" })).error, name).toMatchObject({
            kind: "not_found",
          });
          const foreign = EGRESS.find((n) => n !== name) as string;
          expect((await h.call(name, { planToken: tokens[foreign] as string })).error, name).toMatchObject({
            kind: "not_found",
          });
          if (egress === "ask") {
            // ask: refused without an elicitation-capable client, cancelled when the human declines
            const r = await h.call(name, { planToken: tokens[name] as string });
            expect(r.error, `${name} ${client}`).toMatchObject(
              client === "none"
                ? { kind: "needs_confirmation", exitCode: 2 }
                : { kind: "cancelled", exitCode: 130, message: "Declined — nothing was sent" },
            );
          }
        }
        expect(h.agent.attempts, `${egress} ${client}`).toEqual([]);
        expect(h.resolver.lookups, `${egress} ${client}`).toEqual([]);
        expect(h.llm.calls, `${egress} ${client}`).toBe(0);
        expect(h.llmBuilds, `${egress} ${client}`).toBe(0);
      }
    }
  });
});
