// A05 MS21b/MS21c — no network from the MCP shell's read and local-write side (spec-M51; §3, §8.1, §8.2, §11 T2/T6):
// T-MCP-02 (the MCP server opens no socket other than stdio — the T-ARCH-06 spy on net / dns / fetch / listen, plus a
// static check of src/mcp) and T-MCP-13 (every read tool, with arguments that name hosts, places and websites, and every
// local write tool, under a disallow-all MockAgent dispatcher and a resolver spy: zero dispatches, zero lookups, no LLM
// built).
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
      await runWriteSequence(everyWriteCall(ids, writeCsvList(h.base, 3)), (name, args) => h.call(name, args));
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

  it("T-MCP-02 (static) src/mcp imports no network module; stdio is the only transport", () => {
    const dir = path.join(ROOT, "src/mcp");
    const NETWORK = /^(node:)?(net|http|https|http2|dgram|tls|dns)(\/|$)/;
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files).toEqual(
      expect.arrayContaining(["main.ts", "run.ts", "server.ts", "shell.ts", "slot.ts", "envelope.ts", "tools.ts"]),
    );
    const seen = new Set<string>();
    for (const f of files) {
      const src = readFileSync(path.join(dir, f), "utf8");
      for (const i of extractImports(src)) {
        seen.add(i.specifier);
        expect(NETWORK.test(i.specifier), `${f}: ${i.specifier}`).toBe(false);
        // the SDK's HTTP transports are not used (stdio only, §3)
        expect(i.specifier, f).not.toMatch(/@modelcontextprotocol\/server\/(streamable|sse|http|express|hono)/i);
      }
      expect(src, f).not.toMatch(/createMcpHandler|StreamableHTTP|SSEServerTransport/);
    }
    expect(seen).toContain("@modelcontextprotocol/server/stdio");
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
      for (const { name, r } of done) expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(false);
      expect(new Set(done.map((d) => d.name)).size).toBe(19);
      expect(h.agent.attempts, egress).toEqual([]);
      expect(h.resolver.lookups, egress).toEqual([]);
      expect(h.llm.calls, egress).toBe(0);
      expect(h.llmBuilds, egress).toBe(0);
    }
  });
});
