// A06 MS22b with real processes (built dist, like test/server/process.test.ts): `customer-finder serve --no-open`
// children on temp data directories that select the file secret backend first (no child probes the OS keychain); the
// only sockets are 127.0.0.1.
// - T-RTE-04: `server.json` carries the agent block `{token, rpc, version}` with mode 0600; the token is in no stdout /
//   stderr line, no log line and no response; it rotates on restart (the old one is refused); the file is removed on
//   exit. Review S1 (D071): the child answers the hello for its own pid and port, and the MCP client's hello and
//   signature checks pass against it.
// - T-RTE-09: `serve` waits for an `mcp` holder of the lock (one stderr line) and starts when it is gone; a `serve`
//   holder is not waited for (exit 4 at once).
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AGENT_CALL_PATH, AGENT_RPC } from "../../src/agent/rpc.js";
import { createApp } from "../../src/app/container.js";
import { httpAgentClient } from "../../src/mcp/agent-client.js";
import { type BuiltDist, buildDist } from "../testkit/build-dist.js";
import { seedPipeline } from "../testkit/mcp.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";
import { StubWebServer } from "../testkit/stub-web-server.js";

/** A D071 nonce (32 random bytes, base64url), made here so the test does not depend on src/agent/rpc. */
const newNonce = () => randomBytes(32).toString("base64url");

type Item = Record<string, unknown>;

const SEARCH = "/search?q=Emporia%2C+KS&format=jsonv2&addressdetails=1&limit=5";
const FIXTURE = readFileSync(
  path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"),
  "utf8",
);
const VERSION = (
  JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../package.json"), "utf8")) as {
    version: string;
  }
).version;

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

function agentCall(port: number, token: string, body: Item) {
  return request(port, {
    method: "POST",
    path: AGENT_CALL_PATH,
    headers: {
      authorization: `Bearer ${token}`,
      "x-customer-finder-agent": "1",
      "x-customer-finder-nonce": newNonce(),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** A browser session on a running serve (launch → cookie). */
async function webGet(info: ServerJson, pathName: string): Promise<{ status: number; text: string }> {
  const launch = await request(info.port, { path: new URL(info.launchUrl).pathname + new URL(info.launchUrl).search });
  const cookie = String(launch.headers["set-cookie"]?.[0]).split(";")[0] as string;
  return request(info.port, { path: pathName, headers: { cookie } });
}

const logsOf = (home: string) =>
  existsSync(path.join(home, "logs"))
    ? readdirSync(path.join(home, "logs"))
        .map((f) => readFileSync(path.join(home, "logs", f), "utf8"))
        .join("\n")
    : "";

/** A live process of someone else, written into `instance.lock` as the holder in `mode`. */
async function foreignHolder(home: string, mode: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  cleanup.push(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  writeFileSync(
    path.join(home, "instance.lock"),
    JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString(), mode }),
  );
  return child;
}

describe.skipIf(process.platform === "win32")("A06 MS22b serve as a real process", () => {
  it("T-RTE-04 server.json has the agent block (0600); the token is in no output, log or response; it rotates on restart; removed on exit", async () => {
    const { home, manual } = await seededHome();
    const file = path.join(home, "server.json");
    const { p, info } = await startServe(home);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(info.agent).toEqual({
      token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      rpc: AGENT_RPC,
      version: VERSION,
    });
    const token = info.agent.token;
    expect(token).not.toBe(new URL(info.launchUrl).searchParams.get("token"));
    // the route takes it; a call runs in serve
    const ok = await agentCall(info.port, token, {
      rpc: AGENT_RPC,
      version: VERSION,
      tool: "notes_append",
      args: { items: [{ id: manual, text: "from the agent route" }] },
      editor: "agent",
    });
    expect(ok.status, ok.text).toBe(200);
    expect(JSON.parse(ok.text)).toMatchObject({ envelope: { ok: true, data: { succeeded: 1 } } });
    // D071 across processes: the child proves the token for its own pid and port (the spec's HMAC, recomputed
    // here), and the MCP side's client verifies the hello and the signed answer end to end
    expect(info.pid).not.toBe(process.pid);
    const nonce = newNonce();
    const hi = await request(info.port, {
      method: "POST",
      path: "/api/v1/agent/hello",
      headers: { "x-customer-finder-agent": "1", "content-type": "application/json" },
      body: JSON.stringify({ rpc: AGENT_RPC, nonce }),
    });
    expect(hi.status, hi.text).toBe(200);
    // P3-6: {rpc, proof} only — the proof binds the child's own pid and port
    expect(JSON.parse(hi.text)).toEqual({
      rpc: AGENT_RPC,
      proof: createHmac("sha256", token)
        .update(`cf-agent-hello\n${nonce}\n${info.pid}\n${info.port}`)
        .digest("base64url"),
    });
    const viaClient = await httpAgentClient.call(
      { pid: info.pid, port: info.port, token, version: VERSION },
      {
        rpc: AGENT_RPC,
        version: VERSION,
        tool: "notes_append",
        args: { items: [{ id: manual, text: "through the MCP client" }] },
        editor: "agent",
      },
      new AbortController().signal,
    );
    expect(viaClient.envelope).toMatchObject({ ok: true, data: { succeeded: 1 } });
    const refused = await agentCall(info.port, "W".repeat(43), {});
    expect(refused.status).toBe(401);
    const responses = [
      ok.text,
      hi.text,
      refused.text,
      (await webGet(info, "/api/v1/session")).text,
      (await webGet(info, "/api/v1/config")).text,
      (await webGet(info, `/api/v1/prospects/${manual}`)).text,
      (await request(info.port, { path: "/" })).text,
    ];
    for (const r of responses) expect(r).not.toContain(token);
    // restart: a new token; the old one is refused
    p.child.kill("SIGTERM");
    expect(await p.exit).toBe(0);
    expect(existsSync(file)).toBe(false);
    for (const s of [p.out(), p.err(), logsOf(home)]) expect(s).not.toContain(token);
    expect(logsOf(home)).toContain('"event":"agent.call"');
    const again = await startServe(home);
    expect(again.info.agent.token).not.toBe(token);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await agentCall(again.info.port, token, {})).status).toBe(401);
    again.p.child.kill("SIGTERM");
    expect(await again.p.exit).toBe(0);
    expect(existsSync(file)).toBe(false);
    for (const s of [again.p.out(), again.p.err(), logsOf(home)]) expect(s).not.toContain(again.info.agent.token);
  }, 60_000);

  it("T-RTE-09 serve waits for an mcp holder (one stderr line) and starts when it is gone; a serve holder is not waited for", async () => {
    const { home } = await seededHome();
    const lock = path.join(home, "instance.lock");
    const mcp = await foreignHolder(home, "mcp");
    const started = Date.now();
    const p = run(["serve", "--no-open"], home);
    await until(() => p.err().includes("waiting for"), "the waiting line");
    // the MCP write finishes ~1 s later: its lock goes away
    await new Promise((r) => setTimeout(r, 1_000));
    rmSync(lock, { force: true });
    await until(() => p.out().includes("customer-finder is running"), "the launch line");
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(p.err().split("\n").filter(Boolean)).toEqual([
      `waiting for customer-finder mcp (pid ${mcp.pid}) to finish…`,
    ]);
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({ mode: "serve" });
    p.child.kill("SIGTERM");
    expect(await p.exit).toBe(0);
    // a serve holder: busy at once, no waiting
    const other = await foreignHolder(home, "serve");
    const t0 = Date.now();
    const q = run(["serve", "--no-open"], home);
    expect(await q.exit).toBe(4);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(q.err()).not.toContain("waiting for");
    expect(q.err()).toContain(`customer-finder serve (pid ${other.pid}) holds the data directory`);
  }, 60_000);
});
