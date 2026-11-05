// A05 MS21d — the stdio contract (spec-M51; §3, §7.3, §14 T-MCP-23 / T-MCP-24, V6 / V7): the built `dist` started as a
// real child process (`node dist/cli/main.js mcp`, which spawns `dist/mcp/main.js` with inherited stdio) against a temp
// `CUSTOMER_FINDER_HOME` whose stored config selects the file secret backend first (the child never probes the OS
// keychain) and points `location.nominatimEndpoint` at a 127.0.0.1 stub (a configured endpoint may be loopback,
// spec-R120). The agent flow: prospects_list → contacts_add → outreach_save → plan(geocode) → geocode, with the
// consent given through the client's elicitation handler, and a declined run that sends nothing.
// - T-MCP-23: the SDK `Client` (`@modelcontextprotocol/client`, dev only) spawns the server through its own
//   `StdioClientTransport`, pinned to the 2026-07-28 era: the consent arrives as an MRTR `input_required` round that
//   the client's driver fulfils through its `elicitation/create` handler.
// - T-MCP-24: the same flow on 2025-era (`initialize`) connections, where the SDK's legacy shim turns the same
//   InputRequired into a real server→client `elicitation/create`: (a) the SDK Client forced into the legacy era, and
//   (b) a minimal raw JSON-RPC client in the exact Hermes shape (V7: `capabilities.elicitation = {}`, the answer
//   `{action: "accept", content: {}}`), which also proves the stub saw nothing before the answer.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app/container.js";
import { type BuiltDist, buildDist } from "../testkit/build-dist.js";
import { seedPipeline } from "../testkit/mcp.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";
import { StubWebServer } from "../testkit/stub-web-server.js";

type Item = Record<string, unknown>;

const SEARCH = "/search?q=Emporia%2C+KS&format=jsonv2&addressdetails=1&limit=5";
const FIXTURE = readFileSync(
  path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"),
  "utf8",
);

let dist: BuiltDist;
let stub: StubWebServer;
beforeAll(async () => {
  dist = buildDist();
  stub = await StubWebServer.start({ [SEARCH]: { headers: { "content-type": "application/json" }, body: FIXTURE } });
}, 120_000);
afterAll(async () => {
  await stub?.close();
  dist?.dispose();
});
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  stub.requests.length = 0;
});

/** A temp data dir: the file secret backend, the seeded pipeline and the loopback Nominatim endpoint. */
async function seededHome(): Promise<{ home: string; manual: number; contactId: number }> {
  const base = mkdtempSync(path.join(tmpdir(), "cf-mcp-contract-"));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const app = await createApp({ dataDir: home, access: "write", test: { keyring: new MemoryKeyring() } });
  await app.setSecretBackend("file", { acknowledgePlaintext: true });
  const ids = await seedPipeline(app);
  app.settings.update((c) => {
    c.location.nominatimEndpoint = `http://127.0.0.1:${stub.port}`;
    c.network.contact = "owner@shop.example";
  });
  await app.close();
  return { home, manual: ids.manual, contactId: ids.contactId };
}

function childEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.CUSTOMER_FINDER_HOME = home;
  return env;
}

const sc = (r: unknown) => ((r as { structuredContent?: Item }).structuredContent ?? {}) as Item;
const dataOf = (r: unknown) => (sc(r).data ?? {}) as Item;

/** The agent flow up to the plan (shared by every variant); returns the plan's token. */
async function flowToPlan(
  call: (name: string, args: Item) => Promise<unknown>,
  ids: { manual: number; contactId: number },
) {
  const list = dataOf(await call("prospects_list", {}));
  expect((list.items as Item[]).map((p) => p.name)).toContain("Manual Bakery");
  const added = dataOf(
    await call("contacts_add", { items: [{ prospectId: ids.manual, name: "Sam Agent", email: "sam@bakery.example" }] }),
  );
  expect(added).toMatchObject({ succeeded: 1, failed: 0 });
  const saved = dataOf(
    await call("outreach_save", {
      items: [{ prospectId: ids.manual, subject: "Hello", body: "A draft the agent wrote", contactId: ids.contactId }],
    }),
  );
  expect(saved).toMatchObject({ succeeded: 1 });
  const plan = dataOf(await call("plan", { action: "geocode", text: "Emporia, KS" }));
  expect(plan).toMatchObject({
    needsConsent: true,
    destinations: [expect.objectContaining({ host: `127.0.0.1:${stub.port}` })],
  });
  return plan.planToken as string;
}

const exitOf = (child: ChildProcess) =>
  new Promise<number | null>((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });

async function sdkFlow(era: "modern" | "legacy") {
  const ids = await seededHome();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [dist.main, "mcp"],
    env: childEnv(ids.home),
    stderr: "pipe",
  });
  let stderr = "";
  (transport.stderr as NodeJS.ReadableStream | null)?.on("data", (d) => {
    stderr += String(d);
  });
  const client = new Client(
    { name: "cf-contract", version: "0" },
    {
      versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
      capabilities: { elicitation: {} },
    },
  );
  const asked: { message: string; atStubRequests: number }[] = [];
  let answer: "accept" | "decline" = "accept";
  client.setRequestHandler("elicitation/create", async (req) => {
    asked.push({ message: String((req.params as Item).message), atStubRequests: stub.requests.length });
    return (answer === "accept" ? { action: "accept", content: {} } : { action: "decline" }) as never;
  });
  cleanup.push(() => client.close().catch(() => undefined));
  await client.connect(transport);
  expect(client.getProtocolEra()).toBe(era);
  const call = (name: string, args: Item) => client.callTool({ name, arguments: args });
  const token = await flowToPlan(call, ids);
  expect(stub.requests).toEqual([]);
  // consent via the elicitation handler: asked once, before anything reached the stub; then exactly one request
  const r = await call("geocode", { planToken: token });
  expect(r.isError, JSON.stringify(sc(r)).slice(0, 400)).toBeFalsy();
  expect(dataOf(r)).toMatchObject({ kind: "geocode", status: "succeeded" });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.atStubRequests).toBe(0);
  expect(asked[0]?.message).toContain(
    `the location text "Emporia, KS" and a User-Agent with your network.contact → 127.0.0.1:${stub.port}`,
  );
  expect(stub.paths()).toEqual([`127.0.0.1:${stub.port}${SEARCH}`]);
  expect(stub.requests[0]?.headers["user-agent"]).toMatch(/\(\+owner@shop\.example\)$/);
  // a declined run sends nothing
  answer = "decline";
  const t2 = dataOf(await call("plan", { action: "geocode", text: "Emporia, KS" })).planToken as string;
  const d = await call("geocode", { planToken: t2 });
  expect(d.isError).toBe(true);
  expect(sc(d).error).toMatchObject({ kind: "cancelled", exitCode: 130, message: "Declined — nothing was sent" });
  expect(asked).toHaveLength(2);
  expect(stub.requests).toHaveLength(1);
  await client.close();
  // stderr: the start line only — no personal data, no location text
  expect(stderr.split("\n").filter(Boolean)).toEqual([
    expect.stringMatching(/MCP server \(stdio\) — data directory .+, egress ask$/),
  ]);
  expect(stderr).not.toContain("Emporia");
}

/** A minimal 2025-era JSON-RPC client over the child's stdio (the Hermes shape, V7). */
class RawRpc {
  readonly child: ChildProcess;
  readonly lines: string[] = [];
  #buf = "";
  #next = 1;
  readonly #pending = new Map<number, (m: Item) => void>();
  onRequest: (m: Item) => void = () => undefined;

  constructor(home: string) {
    this.child = spawn(process.execPath, [dist.main, "mcp"], { env: childEnv(home), stdio: ["pipe", "pipe", "pipe"] });
    cleanup.push(() => this.child.kill("SIGKILL"));
    this.child.stdout?.on("data", (d) => {
      this.#buf += String(d);
      for (let i = this.#buf.indexOf("\n"); i >= 0; i = this.#buf.indexOf("\n")) {
        const line = this.#buf.slice(0, i);
        this.#buf = this.#buf.slice(i + 1);
        this.lines.push(line);
        const m = JSON.parse(line) as Item;
        if ("method" in m && "id" in m) this.onRequest(m);
        else if ("id" in m && typeof m.id === "number") this.#pending.get(m.id)?.(m);
      }
    });
  }

  send(m: Item): void {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  }

  request(method: string, params: Item): Promise<Item> {
    const id = this.#next++;
    return new Promise((resolve) => {
      this.#pending.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  async call(name: string, args: Item): Promise<Item> {
    const m = await this.request("tools/call", { name, arguments: args });
    if (m.error) throw new Error(`tools/call ${name}: ${JSON.stringify(m.error)}`);
    return m.result as Item;
  }
}

describe("MS21d stdio contract (built dist, spawned)", () => {
  it("T-MCP-23 2026-07-28 era: the SDK Client drives list → contacts_add → outreach_save → plan → geocode; consent via the elicitation handler; declined sends nothing", async () => {
    await sdkFlow("modern");
  }, 60_000);

  it("T-MCP-24 (a) 2025-era (initialize): the SDK Client in the legacy era — the shim delivers the consent as elicitation/create", async () => {
    await sdkFlow("legacy");
  }, 60_000);

  it("T-MCP-24 (b) 2025-era raw JSON-RPC in the Hermes shape: elicitation {} declared, accept with content {} is the consent", async () => {
    const ids = await seededHome();
    const rpc = new RawRpc(ids.home);
    const init = await rpc.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: { elicitation: {} },
      clientInfo: { name: "hermes-shape", version: "0" },
    });
    expect(init.result).toMatchObject({
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "customer-finder" },
    });
    rpc.send({ method: "notifications/initialized" });
    const token = await flowToPlan((name, args) => rpc.call(name, args), ids);
    // the server asks with a real elicitation/create; the stub has seen nothing when it does
    const asked: Item[] = [];
    let answer: Item = { action: "accept", content: {} };
    rpc.onRequest = (m) => {
      expect(m.method).toBe("elicitation/create");
      asked.push({ ...(m.params as Item), stubRequests: stub.requests.length });
      rpc.send({ id: m.id, result: answer });
    };
    const r = await rpc.call("geocode", { planToken: token });
    expect(r.isError, JSON.stringify(r).slice(0, 400)).toBeFalsy();
    expect(dataOf(r)).toMatchObject({ kind: "geocode", status: "succeeded" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ stubRequests: 0, requestedSchema: { type: "object", properties: {} } });
    expect(String(asked[0]?.message)).toContain('the location text "Emporia, KS"');
    expect(stub.requests).toHaveLength(1);
    // declined: cancelled, nothing sent
    answer = { action: "decline" };
    const t2 = dataOf(await rpc.call("plan", { action: "geocode", text: "Emporia, KS" })).planToken as string;
    const d = await rpc.call("geocode", { planToken: t2 });
    expect(d.isError).toBe(true);
    expect(sc(d).error).toMatchObject({ kind: "cancelled", exitCode: 130 });
    expect(asked).toHaveLength(2);
    expect(stub.requests).toHaveLength(1);
    // every stdout line is JSON-RPC 2.0; stdin EOF → exit 0
    rpc.child.stdin?.end();
    expect(await exitOf(rpc.child)).toBe(0);
    for (const line of rpc.lines) expect((JSON.parse(line) as { jsonrpc: string }).jsonrpc).toBe("2.0");
  }, 60_000);
});
