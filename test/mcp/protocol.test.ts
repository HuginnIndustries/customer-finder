// A05 MS21b — the MCP protocol surface (spec-M51; §3, §8, §16): T-MCP-01 (discover: serverInfo, capabilities `tools`
// only), T-MCP-04 (`tools/list` deterministic, §8.1 names / order / annotations, an output schema on every tool, the
// 2026-07-28 cache hints), T-MCP-20 (no tool for the D056 exclusions), T-MCP-22 (no schema property can carry a secret
// value; `app_status` reports presence only) and T-MCP-25 (nothing is opened at startup: no data directory, database,
// keychain or network until the first tool call). In-process: `serveStdio` over an in-memory transport pair.
import { existsSync } from "node:fs";
import type { Tool } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { SERVER_NAME, TOOLS_LIST_TTL_MS } from "../../src/mcp/server.js";
import { McpHarness } from "../testkit/mcp.js";

const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});
function harness(): McpHarness {
  const h = new McpHarness();
  live.push(h);
  return h;
}

/** §8.1, in order: name → [readOnlyHint, destructiveHint, idempotentHint, openWorldHint]. */
const READ_CATALOGUE: readonly [string, boolean, boolean, boolean, boolean][] = [
  ["app_status", true, false, true, false],
  ["profile_get", true, false, true, false],
  ["prospects_list", true, false, true, false],
  ["prospects_get", true, false, true, false],
  ["records_search", true, false, true, false],
  ["types_list", true, false, true, false],
  ["sources_list", true, false, true, false],
  ["coverage", true, false, true, false],
  ["usage_summary", true, false, true, false],
  ["runs_list", true, false, true, false],
  ["plan", true, false, false, false],
  ["outreach_brief", true, false, true, false],
  ["operation_get", true, false, false, false],
];

/** Every JSON-Schema node with a `properties` map, flattened to `path → property name`. */
function propertyNames(schema: unknown, at = ""): string[] {
  const out: string[] = [];
  const walk = (n: unknown, p: string) => {
    if (Array.isArray(n)) {
      for (const [i, x] of n.entries()) walk(x, `${p}[${i}]`);
      return;
    }
    if (n === null || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (o.properties && typeof o.properties === "object") {
      for (const [k, v] of Object.entries(o.properties as Record<string, unknown>)) {
        out.push(`${p}/${k}`);
        walk(v, `${p}/${k}`);
      }
    }
    for (const [k, v] of Object.entries(o)) if (k !== "properties") walk(v, `${p}#${k}`);
  };
  walk(schema, at);
  return out;
}

describe("MS21b MCP protocol surface", () => {
  it("T-MCP-01 discover names customer-finder + the version and declares only `tools` (listChanged false); both eras", async () => {
    const h = harness();
    const modern = await h.connect({ era: "modern" });
    expect(modern.getProtocolEra()).toBe("modern");
    expect(modern.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(modern.getServerVersion()).toEqual({ name: SERVER_NAME, version: h.handle?.shell.version });
    expect(h.handle?.shell.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(modern.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
    const discover = h.wire.find(
      (m) => "result" in m && (m.result as { supportedVersions?: unknown }).supportedVersions,
    );
    expect(discover).toBeDefined();
    expect(Object.keys((discover as unknown as { result: { capabilities: object } }).result.capabilities)).toEqual([
      "tools",
    ]);
    // the 2025-era handshake (`initialize`) is served from the same factory (V6)
    const legacy = await h.connectAnother("legacy");
    expect(legacy.getProtocolEra()).toBe("legacy");
    expect(legacy.getServerVersion()).toEqual({ name: SERVER_NAME, version: h.handle?.shell.version });
    expect(legacy.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
    expect(legacy.getInstructions()).toMatch(/untrusted/);
  });

  it("T-MCP-04 tools/list: §8.1 names, order and annotations; output schemas; deterministic; cache hints", async () => {
    const h = harness();
    const modern = await h.connect();
    const first = await modern.listTools(undefined, { cacheMode: "refresh" } as never);
    const legacyClient = await h.connectAnother("legacy");
    const second = await legacyClient.listTools();
    const names = first.tools.map((t) => t.name);
    expect(names).toEqual(READ_CATALOGUE.map((r) => r[0]));
    for (const [name, ro, d, i, ow] of READ_CATALOGUE) {
      const t = first.tools.find((x) => x.name === name) as Tool;
      expect(t.annotations, name).toEqual({
        readOnlyHint: ro,
        destructiveHint: d,
        idempotentHint: i,
        openWorldHint: ow,
      });
      expect(t.outputSchema, `${name} outputSchema`).toBeDefined();
      expect(t.inputSchema.type).toBe("object");
      expect(t.title).toBeTruthy();
      expect(t.description).toBeTruthy();
      // strict inputs (additionalProperties false at the root, also for the plan's union members)
      const members = (t.inputSchema.oneOf as Record<string, unknown>[] | undefined) ?? [t.inputSchema];
      for (const m of members) expect(m.additionalProperties, `${name} input`).toBe(false);
      // the envelope's two branches (§5 success, §6 error)
      const branches = (t.outputSchema as { oneOf: Record<string, unknown>[] }).oneOf;
      expect(branches.map((b) => (b.properties as { ok: { const: boolean } }).ok.const)).toEqual([true, false]);
      for (const b of branches) expect(b.additionalProperties).toBe(false);
      // no `resolve` flag on any read tool (§8.1): a resolved location is passed as `resolved`
      expect(propertyNames(t.inputSchema).some((p) => p.endsWith("/resolve"))).toBe(false);
    }
    // the same list for every connection and era (V4: must not vary per connection)
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    // 2026-07-28 wire: ttlMs + cacheScope on tools/list
    const listed = h.wire.filter((m) => "result" in m && Array.isArray((m.result as { tools?: unknown }).tools));
    const modernList = listed.find(
      (m) => (m as { result: { ttlMs?: number } }).result.ttlMs !== undefined,
    ) as unknown as {
      result: { ttlMs: number; cacheScope: string };
    };
    expect(modernList.result.ttlMs).toBe(TOOLS_LIST_TTL_MS);
    expect(modernList.result.cacheScope).toBe("private");
  });

  it("T-MCP-04 measurement: the serialized tools/list of the read catalogue (bytes and bytes/4 tokens)", async () => {
    const h = harness();
    const c = await h.connect();
    await c.listTools();
    const msg = h.wire.find((m) => "result" in m && Array.isArray((m.result as { tools?: unknown }).tools));
    const bytes = Buffer.byteLength(JSON.stringify(msg));
    // recorded in BUILD-LOG §MS21b; a regression guard, not a budget
    process.stdout.write(`[T-MCP-04] tools/list: ${bytes} bytes ≈ ${Math.round(bytes / 4)} tokens (13 read tools)\n`);
    expect(bytes).toBeGreaterThan(10_000);
    expect(bytes).toBeLessThan(60_000);
  });

  it("T-MCP-20 no tool exists for the D056 exclusions (list vs. a denylist of CLI paths)", async () => {
    const h = harness();
    const c = await h.connect({ egress: "allow" });
    const names = (await c.listTools()).tools.map((t) => t.name);
    // the CLI paths that stay human-only (A05 §2, D056) and the tool names they could have had
    const excluded = [
      "secret set",
      "secret clear",
      "secret backend",
      "config set",
      "profile set",
      "sources enable",
      "sources disable",
      "sources overpass",
      "sources npi",
      "types add",
      "types edit",
      "types rm",
      "mappings add",
      "trash purge",
      "trash purge-expired",
      "backup",
      "backup restore",
      "datasets remove",
      "osm remove",
      "import undo",
      "draft",
      "types suggest",
    ];
    const toolLike = (p: string) => p.replace(/[ -]/g, "_");
    for (const p of excluded) {
      expect(names, p).not.toContain(toolLike(p));
      expect(names, p).not.toContain(toolLike(p.split(" ").reverse().join(" ")));
    }
    // and nothing that sets / clears / lists secrets, edits config, opts in, purges, restores, removes or drafts
    for (const n of names)
      expect(n).not.toMatch(/secret|config|opt_?in|purge|restore|backup|remove|undo|draft|suggest|enable|disable/);
  });

  it("T-MCP-22 no input or output schema property can carry a secret value; app_status reports presence only", async () => {
    const h = harness();
    const KEY = "sk-T-MCP-22-SECRET-VALUE-0123456789";
    await h.seed(async (app) => {
      await app.settings.setSecret("search:serper", KEY);
    });
    const c = await h.connect();
    const tools = (await c.listTools()).tools;
    // the words of a property name (camelCase / snake_case) that would name a secret value
    const SECRET_WORDS = new Set(["secret", "secrets", "password", "passwd", "apikey", "credential", "credentials"]);
    const SECRET_NAMES = /^(key|token|apiKey|api_key|accessToken|authToken|bearer|authorization|privateKey)$/i;
    const words = (n: string) =>
      n
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[\s_-]+/);
    const secretish = { test: (n: string) => SECRET_NAMES.test(n) || words(n).some((w) => SECRET_WORDS.has(w)) };
    for (const t of tools) {
      for (const p of [...propertyNames(t.inputSchema), ...propertyNames(t.outputSchema)]) {
        const leaf = p.split("/").at(-1) as string;
        // `planToken` / `followUpPlanToken` are opaque server-minted handles, not secrets (§7.2)
        if (/^(planToken|followUpPlanToken)$/.test(leaf)) continue;
        // `secrets` in app_status is the presence map (checked below)
        if (t.name === "app_status" && /\/secrets(\/|$)/.test(p)) continue;
        expect(secretish.test(leaf), `${t.name}: ${p}`).toBe(false);
      }
    }
    const s = await h.ok("app_status");
    const secrets = (s.data as { secrets: { slots: Record<string, string> } }).secrets;
    expect(secrets.slots["search:serper"]).toBe("set");
    expect(secrets.slots["llm:anthropic"]).toBe("unset");
    expect(new Set(Object.values(secrets.slots))).toEqual(new Set(["set", "unset"]));
    // no value, length or prefix anywhere in either representation
    for (const probe of [KEY, KEY.slice(0, 8), String(KEY.length)]) {
      expect(JSON.stringify(s.sc)).not.toContain(probe === String(KEY.length) ? `:${probe}` : probe);
      expect(s.text).not.toContain(probe === String(KEY.length) ? `:${probe}` : probe);
    }
    const slotSchema = (tools.find((t) => t.name === "app_status") as Tool).outputSchema as {
      oneOf: { properties: { data: { properties: { secrets: { properties: { slots: unknown } } } } } }[];
    };
    expect(slotSchema.oneOf[0]?.properties.data.properties.secrets.properties.slots).toEqual({
      type: "object",
      additionalProperties: { type: "string", enum: ["set", "unset"] },
    });
  });

  it("T-MCP-25 nothing is opened at startup: no data directory, database, keychain or network until the first call", async () => {
    const h = harness();
    const c = await h.connect();
    await c.listTools();
    await h.connectAnother("legacy");
    expect(existsSync(h.dir)).toBe(false);
    expect(h.keyring.calls).toEqual([]);
    expect(h.agent.attempts).toEqual([]);
    expect(h.resolver.lookups).toEqual([]);
    expect(h.handle?.shell.slot.isOpen).toBe(false);
    // the first call opens the data directory (a fresh install: created with the database)
    await h.ok("prospects_list");
    expect(existsSync(h.dir)).toBe(true);
    expect(existsSync(`${h.dir}/customer-finder.db`)).toBe(true);
    expect(h.agent.attempts).toEqual([]);
  });

  it("an unknown tool is a JSON-RPC error (SDK), not a tool result (§6 last rows)", async () => {
    const h = harness();
    const c = await h.connect();
    await expect(c.callTool({ name: "secret_set", arguments: {} })).rejects.toMatchObject({ code: -32602 });
  });
});
