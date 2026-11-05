// A06 MS22c — T-RTE-10, the stdio contract with `serve` running (built dist, like test/mcp/contract.test.ts): the
// T-MCP-23 flow (SDK client, 2026-07-28 era) against the built MCP server child while a built `serve` child runs on the
// same temp data directory (file secret backend selected first; a 127.0.0.1 Nominatim stub). Reads stay in the MCP
// process; contacts_add / outreach_save / geocode run in serve (its `agent.call` log lines); the consent is asked in
// the MCP process before the stub sees anything; the rows appear in serve's `GET /api/v1/prospects/:id`. Then serve
// stops and the next write falls back to the local write slot (T-RTE-06 across processes).
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app/container.js";
import { type BuiltDist, buildDist } from "../testkit/build-dist.js";
import { seedPipeline } from "../testkit/mcp.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";
import { logEvents } from "../testkit/serve.js";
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

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exit: Promise<number | null>;
}

function childEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.CUSTOMER_FINDER_HOME = home;
  return env;
}

function run(args: string[], home: string): Proc {
  const child = spawn(process.execPath, [dist.main, ...args], {
    env: childEnv(home),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => {
    out += String(d);
  });
  child.stderr?.on("data", (d) => {
    err += String(d);
  });
  const exit = new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
  cleanup.push(() => child.kill("SIGKILL"));
  return { child, out: () => out, err: () => err, exit };
}

async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A temp data dir with the file secret backend, the seeded pipeline and the loopback Nominatim endpoint. */
async function seededHome(): Promise<{ home: string; manual: number; contactId: number }> {
  const base = mkdtempSync(path.join(tmpdir(), "cf-route-"));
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

interface ServerJson {
  pid: number;
  port: number;
  launchUrl: string;
  agent: { token: string; rpc: number; version: string };
}

async function startServe(home: string): Promise<{ p: Proc; info: ServerJson }> {
  const p = run(["serve", "--no-open"], home);
  await until(() => p.out().includes("customer-finder is running"), "the launch line");
  const info = JSON.parse(readFileSync(path.join(home, "server.json"), "utf8")) as ServerJson;
  return { p, info };
}

function request(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: o.path,
        method: o.method ?? "GET",
        agent: false,
        headers: {
          ...o.headers,
          ...(o.body !== undefined ? { "content-length": String(Buffer.byteLength(o.body)) } : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (d) => {
          text += String(d);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      },
    );
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

/** A browser session on a running serve (launch → cookie). */
async function webGet(info: ServerJson, pathName: string): Promise<{ status: number; text: string }> {
  const launch = await request(info.port, { path: new URL(info.launchUrl).pathname + new URL(info.launchUrl).search });
  const cookie = String(launch.headers["set-cookie"]?.[0]).split(";")[0] as string;
  return request(info.port, { path: pathName, headers: { cookie } });
}

describe.skipIf(process.platform === "win32")("A06 MS22c T-RTE-10 stdio contract with serve running", () => {
  it("T-RTE-10 the T-MCP-23 flow over stdio with serve running: writes and the consented geocode run in serve; rows in GET /api/v1/prospects/:id; serve stops → local", async () => {
    const ids = await seededHome();
    const { p, info } = await startServe(ids.home);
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
      { name: "cf-route-contract", version: "0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } }, capabilities: { elicitation: {} } },
    );
    const asked: { message: string; atStubRequests: number }[] = [];
    let answer: "accept" | "decline" = "accept";
    client.setRequestHandler("elicitation/create", async (req) => {
      asked.push({ message: String((req.params as Item).message), atStubRequests: stub.requests.length });
      return (answer === "accept" ? { action: "accept", content: {} } : { action: "decline" }) as never;
    });
    cleanup.push(() => client.close().catch(() => undefined));
    await client.connect(transport);
    const call = async (name: string, args: Item) => {
      const r = (await client.callTool({ name, arguments: args })) as { structuredContent?: Item; isError?: boolean };
      return {
        sc: r.structuredContent ?? {},
        isError: r.isError === true,
        data: (r.structuredContent?.data ?? {}) as Item,
      };
    };
    const agentLog = () => logEvents(ids.home, "agent.call").map((l) => l.tool);
    // reads: local
    const list = await call("prospects_list", {});
    expect((list.data.items as Item[]).map((x) => x.name)).toContain("Manual Bakery");
    // writes: in serve
    const added = await call("contacts_add", {
      items: [{ prospectId: ids.manual, name: "Sam Agent", email: "sam@bakery.example" }],
    });
    expect(added.data).toMatchObject({ succeeded: 1, failed: 0 });
    const saved = await call("outreach_save", {
      items: [{ prospectId: ids.manual, subject: "Hello", body: "A draft the agent wrote", contactId: ids.contactId }],
    });
    expect(saved.data).toMatchObject({ succeeded: 1 });
    const plan = await call("plan", { action: "geocode", text: "Emporia, KS" });
    expect(plan.data).toMatchObject({
      needsConsent: true,
      destinations: [expect.objectContaining({ host: `127.0.0.1:${stub.port}` })],
    });
    expect(agentLog()).toEqual(["contacts_add", "outreach_save"]);
    expect(stub.requests).toEqual([]);
    // the consent is asked in the MCP process before anything is sent; the geocode runs in serve
    const r = await call("geocode", { planToken: plan.data.planToken as string });
    expect(r.isError, JSON.stringify(r.sc).slice(0, 400)).toBe(false);
    expect(r.data).toMatchObject({ kind: "geocode", status: "succeeded" });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.atStubRequests).toBe(0);
    expect(stub.paths()).toEqual([`127.0.0.1:${stub.port}${SEARCH}`]);
    expect(stub.requests[0]?.headers["user-agent"]).toMatch(/\(\+owner@shop\.example\)$/);
    expect(agentLog()).toEqual(["contacts_add", "outreach_save", "geocode"]);
    // declined: nothing forwarded, nothing sent
    answer = "decline";
    const t2 = (await call("plan", { action: "geocode", text: "Emporia, KS" })).data.planToken as string;
    const d = await call("geocode", { planToken: t2 });
    expect(d.sc.error).toMatchObject({ kind: "cancelled", exitCode: 130 });
    expect(stub.requests).toHaveLength(1);
    expect(agentLog()).toHaveLength(3);
    // the rows, through serve's web API
    const detail = JSON.parse((await webGet(info, `/api/v1/prospects/${ids.manual}`)).text) as {
      contacts: Item[];
      outreach: Item[];
    };
    expect(detail.contacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Sam Agent", createdVia: "agent" })]),
    );
    expect(detail.outreach).toEqual(
      expect.arrayContaining([expect.objectContaining({ body: "A draft the agent wrote", createdVia: "agent" })]),
    );
    // serve stops: the next write runs locally (the lock is free again), nothing reaches the old port
    p.child.kill("SIGTERM");
    expect(await p.exit).toBe(0);
    const local = await call("notes_append", { items: [{ id: ids.manual, text: "after serve stopped" }] });
    expect(local.isError, JSON.stringify(local.sc).slice(0, 300)).toBe(false);
    const got = await call("prospects_get", { ids: [ids.manual] });
    expect((got.data.items as { prospect: { notes: string } }[])[0]?.prospect.notes).toContain("after serve stopped");
    expect(agentLog()).toHaveLength(3);
    await client.close();
    // the MCP server's stderr: the start line only
    expect(stderr.split("\n").filter(Boolean)).toEqual([
      expect.stringMatching(/MCP server \(stdio\) — data directory .+, egress ask$/),
    ]);
    expect(stderr).not.toContain(info.agent.token);
  }, 90_000);
});
