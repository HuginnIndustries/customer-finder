// PR #3 review fixes (P3-1 – P3-3, P3-5 – P3-8, P3-10) — the MCP side of the agent route: an in-process MCP shell (SDK
// client over the in-memory pair, test/testkit/mcp.ts) against a real serve in-process (test/testkit/serve.ts) or a
// local peer that holds the agent token (so it passes the hello) and then misbehaves. Self-sufficient: the D071 HMACs
// (with P3-5's status) are recomputed here from the spec text; the only src symbols used existed before the fixes.
// - P3-1: closing the MCP shell cancels a routed operation in serve (signed path, ≤ 1 s); a finished one is left
//   alone; a hanging serve does not hold the shutdown past the bound.
// - P3-2: an abort during the hello (the call never written) keeps the plan token valid; after the call was written
//   it stays spent.
// - P3-3: serve's in-flight budget → a retryable `operation_busy` tool error (exit 4); nothing ran, the plan token
//   stays valid, the destructive reservation is given back.
// - P3-5: an answer signed for its own status is accepted; one whose status was swapped is refused (`internal`), and
//   its `planSpent: false` restores nothing.
// - P3-6: serve's signed refusal of the hello's protocol → `config_error` naming both versions; nothing else sent.
// - P3-7: `operation_get` of a remote handle whose live serve is unreachable retries (3 × 200 ms) and then answers a
//   retryable `operation_busy` "it may still be running", never `not_found`; the unverified-listener stderr line is
//   rate-limited per minute, not suppressed forever.
// - P3-8: an ambiguous failure after the connection (signed 5xx, a cut-off answer, a cancel after the call was
//   written) keeps the MCP-side destructive reservation; serve's signed refusal gives it back.
// - P3-10: a real 5xx of serve reaches the agent as `internal` "it may have run" (signed), the plan token spent.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_RPC, type AgentCall } from "../../src/agent/rpc.js";
import { writeServerInfo } from "../../src/app/server-info.js";
import { type EgressMode, ServiceError } from "../../src/domain/model/index.js";
import { type AgentClient, httpAgentClient, NotConnectedError, type RouteTarget } from "../../src/mcp/agent-client.js";
import { Router } from "../../src/mcp/router.js";
import type { McpShell } from "../../src/mcp/shell.js";
import {
  McpHarness,
  NOMINATIM_FIXTURE,
  NOMINATIM_ORIGIN,
  type SeededPipeline,
  seedPipeline,
  stubNominatim,
} from "../testkit/mcp.js";
import { type InProcessServe, startServe } from "../testkit/serve.js";

const MiB = 1024 * 1024;
const GEOCODE = { action: "geocode", text: "Emporia, KS" };
const STALE_PID = 4242;

const live: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

function harness(extra: ConstructorParameters<typeof McpHarness>[0] = {}): McpHarness {
  const h = new McpHarness(extra);
  live.push(() => h.dispose());
  return h;
}

async function routed(egress: EgressMode = "allow"): Promise<{
  h: McpHarness;
  ids: SeededPipeline;
  s: InProcessServe;
  shell: McpShell;
}> {
  const h = harness();
  const ids = await h.seed(seedPipeline);
  const s = await startServe(h.dir, h.hooks);
  live.push(() => s.close());
  await h.connect({ egress });
  return { h, ids, s, shell: h.handle?.shell as McpShell };
}

/** A harness whose lock sees pid 4242 alive (a serve that is not this process), seeded and connected. */
async function staleHarness(egress: EgressMode = "allow") {
  const h = harness({ isAlive: (pid) => pid === STALE_PID || pid === process.pid });
  const ids = await h.seed(seedPipeline);
  await h.connect({ egress });
  return { h, ids, shell: h.handle?.shell as McpShell };
}

/** serve's lock and server.json under pid 4242, pointing at `port` with `token`. */
function serveAt(dir: string, port: number, version: string, token: string): void {
  writeFileSync(path.join(dir, "instance.lock"), JSON.stringify({ pid: STALE_PID, startedAt: "x", mode: "serve" }));
  writeServerInfo(path.join(dir, "server.json"), {
    pid: STALE_PID,
    port,
    launchUrl: "",
    startedAt: "",
    agent: { token, rpc: AGENT_RPC, version },
  });
}

function slowNominatim(h: McpHarness, delayMs: number): void {
  h.agent
    .get(NOMINATIM_ORIGIN)
    .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
    .reply(200, NOMINATIM_FIXTURE, { headers: { "content-type": "application/json" } })
    .delay(delayMs)
    .persist();
}
const nominatimHits = (h: McpHarness) => h.agent.attempts.filter((a) => a.includes("/search?"));

// ---------------------------------------------------------------- D071 + P3-5 from the spec text

const hmac = (token: string, text: string) => createHmac("sha256", token).update(text, "utf8").digest("base64url");
const proofOf = (token: string, nonce: string, pid: number, port: number) =>
  hmac(token, `cf-agent-hello\n${nonce}\n${pid}\n${port}`);
const signatureOf = (token: string, nonce: string, status: number, body: string) =>
  hmac(token, `cf-agent-resp\n${nonce}\n${status}\n${createHash("sha256").update(body, "utf8").digest("hex")}`);

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}
type Handler = (q: Seen, res: http.ServerResponse) => void;

/** A local listener on 127.0.0.1 whose `handle` answers (or does not answer) every request. */
async function listener(handle: Handler): Promise<{ port: number; requests: Seen[] }> {
  const requests: Seen[] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      const q = { url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() };
      requests.push(q);
      handle(q, res);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  live.push(
    () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  );
  return { port: (srv.address() as { port: number }).port, requests };
}

/** The JSON a peer sends with its (P3-5) signature: `signAs` is the status signed (default: the one sent). */
function reply(res: http.ServerResponse, token: string, nonce: string, status: number, json: unknown, signAs = status) {
  const body = JSON.stringify(json);
  res.writeHead(status, {
    "content-type": "application/json",
    "x-customer-finder-signature": signatureOf(token, nonce, signAs, body),
  });
  res.end(body);
}

/** A peer holding `token`: a valid hello (for pid 4242 on its port), then `call` decides. */
async function tokenPeer(token: string, call: Handler) {
  let port = 0;
  const l = await listener((q, res) => {
    if (q.url === "/api/v1/agent/hello") {
      const nonce = (JSON.parse(q.body) as { nonce: string }).nonce;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ rpc: AGENT_RPC, proof: proofOf(token, nonce, STALE_PID, port) }));
      return;
    }
    call(q, res);
  });
  port = l.port;
  return l;
}
const replace = (id: number, n: number) => ({ items: Array.from({ length: n }, () => ({ id, notes: "replaced" })) });

describe("PR #3 review fix P3-1 MCP shutdown cancels routed operations in serve", () => {
  it("a routed operation still running ends cancelled in serve after the MCP shell closes (one operation_cancel, within the bound)", async () => {
    const { h, s } = await routed();
    slowNominatim(h, 5_000);
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    expect(started.data).toMatchObject({ status: "running" });
    const id = started.data.operationId as string;
    const t0 = Date.now();
    await h.handle?.close();
    expect(Date.now() - t0).toBeLessThan(1_500);
    await vi.waitFor(() => expect(s.app.ops.get(id)?.report?.status).toBe("cancelled"), { timeout: 3_000 });
    expect(s.agentCalls()).toEqual(["geocode", "operation_cancel"]);
  });

  it("a remote operation already seen finished is not cancelled again; a serve that never answers does not hold the shutdown past ~1 s", async () => {
    const { h, s } = await routed();
    slowNominatim(h, 300);
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    const id = started.data.operationId as string;
    const done = await h.call("operation_get", { operationId: id, waitMs: 20_000 });
    expect(done.data).toMatchObject({ status: "succeeded" });
    await h.handle?.close();
    expect(s.agentCalls()).toEqual(["geocode", "operation_get"]);
    // a remote handle whose serve accepts the connection and never answers
    const g = await staleHarness();
    const mute = await listener(() => undefined);
    const TOKEN = "M".repeat(43);
    serveAt(g.h.dir, mute.port, g.shell.version, TOKEN);
    g.shell.operations.recordRemote({
      operationId: "op_remote",
      kind: "geocode",
      target: { pid: STALE_PID, port: mute.port, token: TOKEN, version: g.shell.version },
    });
    const t0 = Date.now();
    await g.h.handle?.close();
    expect(Date.now() - t0).toBeLessThan(2_500);
    // a routed operation whose serve stopped first: nothing is sent at shutdown (serve's own shutdown cancelled it)
    const r = await routed();
    slowNominatim(r.h, 5_000);
    await r.h.call("geocode", { planToken: await r.h.planToken(GEOCODE), waitMs: 0 });
    await r.s.close();
    const before = r.shell.router.forwarded.length;
    await r.h.handle?.close();
    expect(r.shell.router.forwarded.slice(before)).toEqual([]);
  });
});

describe("PR #3 review fix P3-2 an abort before the call is written keeps the plan token", () => {
  it("cancelled during the hello → the token stays valid, only the hello was sent; cancelled after the call was written → spent", async () => {
    const { h, shell } = await staleHarness();
    stubNominatim(h.agent);
    const TOKEN = "H".repeat(43);
    // a listener that takes the hello and never answers it
    const mute = await listener(() => undefined);
    serveAt(h.dir, mute.port, shell.version, TOKEN);
    const tok = await h.planToken(GEOCODE);
    const ac = new AbortController();
    const call = h.call("geocode", { planToken: tok }, h.client, { signal: ac.signal });
    await vi.waitFor(() => expect(mute.requests.map((q) => q.url)).toEqual(["/api/v1/agent/hello"]));
    ac.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(() => shell.planTokens.peek(tok, "geocode")).not.toThrow());
    expect(mute.requests.map((q) => q.url)).toEqual(["/api/v1/agent/hello"]);
    expect(nominatimHits(h)).toEqual([]);
    // a peer that passes the hello and then never answers the call: the abort comes after the call was written
    const sink = await tokenPeer(TOKEN, () => undefined);
    serveAt(h.dir, sink.port, shell.version, TOKEN);
    const tok2 = await h.planToken(GEOCODE);
    const ac2 = new AbortController();
    const call2 = h.call("geocode", { planToken: tok2 }, h.client, { signal: ac2.signal });
    await vi.waitFor(() => expect(sink.requests.map((q) => q.url)).toContain("/api/v1/agent/call"));
    ac2.abort();
    await expect(call2).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 100));
    expect(() => shell.planTokens.peek(tok2, "geocode")).toThrow(/plan again/);
  });
});

describe("PR #3 review fix P3-2 (client) an abort between the hello and the call", () => {
  it("aborted after the hello verified but before the call request was written → CancelledUnsentError, the call never sent", async () => {
    const TOKEN = "W".repeat(43);
    const fake = await tokenPeer(TOKEN, (_q, res) => {
      res.writeHead(500);
      res.end();
    });
    // a signal that is not aborted when the hello starts and is aborted when the call starts (its second look)
    let looks = 0;
    const signal = {
      get aborted() {
        return ++looks > 1;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    } as unknown as AbortSignal;
    const target = { pid: STALE_PID, port: fake.port, token: TOKEN, version: "x" };
    const body = { rpc: AGENT_RPC as 1, version: "x", tool: "notes_append", args: {}, editor: "agent" as const };
    await expect(httpAgentClient.call(target, body, signal)).rejects.toMatchObject({
      kind: "cancelled",
      name: "CancelledUnsentError",
    });
    expect(fake.requests.map((q) => q.url)).toEqual(["/api/v1/agent/hello"]);
  });
});

describe("PR #3 review fix P3-3 serve's in-flight budget reaches the agent as a retryable busy error", () => {
  it("budget exhausted → operation_busy (exit 4, pid + mode serve); nothing ran; the plan token stays valid and the destructive reservation is given back", async () => {
    const { h, ids, s, shell } = await routed();
    stubNominatim(h.agent);
    // 24 + 24 + (16 MiB − 100 bytes) declared by half-sent calls with serve's token: 100 bytes of budget left
    const holders = [24 * MiB, 24 * MiB, 16 * MiB - 100].map((n) => {
      const req = http.request({
        host: "127.0.0.1",
        port: s.port,
        method: "POST",
        path: "/api/v1/agent/call",
        agent: false,
        headers: {
          host: `127.0.0.1:${s.port}`,
          authorization: `Bearer ${s.token}`,
          "x-customer-finder-agent": "1",
          "x-customer-finder-nonce": randomBytes(32).toString("base64url"),
          "content-type": "application/json",
          "content-length": String(n),
        },
      });
      req.on("error", () => undefined);
      req.write(" ");
      live.push(() => void req.destroy());
      return req;
    });
    await new Promise((r) => setTimeout(r, 400));
    const tok = await h.planToken(GEOCODE);
    const e = await h.call("geocode", { planToken: tok });
    expect(e.error).toMatchObject({ kind: "operation_busy", exitCode: 4, details: { mode: "serve" } });
    expect(shell.planTokens.peek(tok, "geocode").token).toBe(tok);
    const w = await h.call("notes_replace", replace(ids.manual, 3));
    expect(w.error).toMatchObject({ kind: "operation_busy", exitCode: 4 });
    expect(shell.limits.destructiveInWindow).toBe(0);
    expect(s.agentCalls()).toEqual([]);
    expect(nominatimHits(h)).toEqual([]);
    expect(shell.router.forwarded).toEqual(["geocode", "notes_replace"]);
    for (const r of holders) r.destroy();
    // the budget frees up: the same token now runs in serve
    await new Promise((r) => setTimeout(r, 100));
    const ok = await h.call("geocode", { planToken: tok, waitMs: 20_000 });
    expect(ok.isError, JSON.stringify(ok.sc).slice(0, 300)).toBe(false);
    expect(s.agentCalls()).toEqual(["geocode"]);
  });
});

/**
 * A TCP proxy in front of serve's port that rewrites `swap` in serve's answers (a status changed in transit) and the
 * Host header in requests (serve's allowlist names its own port).
 */
async function swappingProxy(servePort: number, swap: { from: string; to: string }): Promise<number> {
  let port = 0;
  const srv = net.createServer((client) => {
    const up = net.connect(servePort, "127.0.0.1");
    client.on("data", (d: Buffer) =>
      up.write(Buffer.from(d.toString("latin1").replace(`127.0.0.1:${port}`, `127.0.0.1:${servePort}`), "latin1")),
    );
    up.on("data", (d: Buffer) => client.write(Buffer.from(d.toString("latin1").replace(swap.from, swap.to), "latin1")));
    client.on("close", () => up.destroy());
    up.on("close", () => client.destroy());
    client.on("error", () => undefined);
    up.on("error", () => undefined);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  live.push(() => new Promise<void>((r) => srv.close(() => r())));
  port = (srv.address() as net.AddressInfo).port;
  return port;
}

describe("PR #3 review fix P3-5 the client verifies the status with the signature", () => {
  it("serve's 500 turned into a 422 in transit (body and signature untouched) is refused as unsigned, not taken as a refusal; the plan stays spent", async () => {
    const { h, ids, s, shell } = await routed();
    stubNominatim(h.agent);
    const proxy = await swappingProxy(s.port, {
      from: "HTTP/1.1 500 Internal Server Error\r\n",
      to: "HTTP/1.1 422 Unprocessable Entity\r\n",
    });
    // server.json names the proxy; serve's hello proves the token for the port server.json names (whatever the
    // hello's shape on this tree)
    writeServerInfo(s.app.paths.serverJson, {
      pid: process.pid,
      port: proxy,
      launchUrl: "",
      startedAt: "",
      agent: { token: s.token, rpc: AGENT_RPC, version: shell.version },
    });
    const endpoint = s.srv.agent as unknown as { hello: (n: string) => Record<string, unknown> };
    const realHello = endpoint.hello.bind(endpoint);
    endpoint.hello = (n) => {
      const a = realHello(n);
      return { ...a, ...("port" in a ? { port: proxy } : {}), proof: proofOf(s.token, n, process.pid, proxy) };
    };
    // the path works through the proxy
    const ok = await h.call("notes_append", { items: [{ id: ids.manual, text: "through the proxy" }] });
    expect(ok.isError, JSON.stringify(ok.sc).slice(0, 300)).toBe(false);
    expect(s.agentCalls()).toEqual(["notes_append"]);
    // serve fails the call (500); the status arrives as 422
    (s.srv.agent.host as unknown as { call: () => Promise<never> }).call = async () => {
      throw new Error("boom in serve");
    };
    const w = await h.call("notes_append", { items: [{ id: ids.manual, text: "x" }] });
    expect(w.error).toMatchObject({ kind: "internal" });
    expect(String(w.error.message)).toContain("not signed by customer-finder serve");
    const tok = await h.planToken(GEOCODE);
    const e = await h.call("geocode", { planToken: tok });
    expect(String(e.error.message)).toContain("not signed by customer-finder serve");
    expect(() => shell.planTokens.peek(tok, "geocode")).toThrow(/plan again/);
    expect(shell.slot.opens).toBe(0);
    expect(nominatimHits(h)).toEqual([]);
  });
});

describe("PR #3 review fix P3-6 serve's refusal of the hello's protocol", () => {
  it("a signed 422 config_error to the hello → config_error naming both versions; nothing but the hello sent, no local run, the plan stays valid; unsigned → stale as before", async () => {
    const { h, ids, shell } = await staleHarness();
    const TOKEN = "Q".repeat(43);
    let sign = true;
    const fake = await listener((q, res) => {
      const nonce = (JSON.parse(q.body || "{}") as { nonce?: string }).nonce ?? "";
      const json = { error: { kind: "config_error", message: "speaks agent protocol 7", details: { rpc: 7 } } };
      if (sign) reply(res, TOKEN, nonce, 422, json);
      else {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      }
    });
    serveAt(h.dir, fake.port, "9.9.9-serve", TOKEN);
    const lines: string[] = [];
    (shell as unknown as { router: Router }).router = new Router(shell, httpAgentClient, { log: (l) => lines.push(l) });
    const r = await h.call("notes_append", { items: [{ id: ids.manual, text: "never" }] });
    expect(r.error).toMatchObject({ kind: "config_error", exitCode: 3 });
    expect(String(r.error.message)).toContain("9.9.9-serve");
    expect(String(r.error.message)).toContain(shell.version);
    stubNominatim(h.agent);
    const tok = await h.planToken(GEOCODE);
    expect((await h.call("geocode", { planToken: tok })).error).toMatchObject({ kind: "config_error" });
    expect(shell.planTokens.peek(tok, "geocode").token).toBe(tok);
    expect(fake.requests.map((q) => q.url)).toEqual(["/api/v1/agent/hello", "/api/v1/agent/hello"]);
    expect(shell.slot.opens).toBe(0);
    expect(lines).toEqual([]);
    // the same refusal without serve's signature: an unverified listener (stale server.json → the honest busy)
    sign = false;
    const u = await h.call("notes_append", { items: [{ id: ids.manual, text: "never" }] });
    expect(u.error).toMatchObject({ kind: "operation_busy", details: { pid: STALE_PID } });
    expect(lines).toHaveLength(1);
  });
});

/** A client that fails the next `fail` calls as if serve were not reachable (nothing sent), then forwards. */
class FlakyClient implements AgentClient {
  fail = 0;
  readonly tools: string[] = [];
  async call(target: RouteTarget, body: AgentCall, signal: AbortSignal) {
    this.tools.push(body.tool);
    if (this.fail > 0) {
      this.fail--;
      throw new NotConnectedError("ECONNRESET");
    }
    return httpAgentClient.call(target, body, signal);
  }
}

describe("PR #3 review fix P3-7 a transient failure does not make a running remote operation look stopped", () => {
  it("operation_get of a remote handle retries (3 × 200 ms); persistent failure with serve alive → retryable operation_busy 'may still be running', never not_found; serve gone → not_found", async () => {
    const { h, s, shell } = await routed();
    const flaky = new FlakyClient();
    const sleeps: number[] = [];
    let onSleep: () => Promise<void> = async () => undefined;
    (shell as unknown as { router: Router }).router = new Router(shell, flaky, {
      sleep: async (ms) => {
        sleeps.push(ms);
        await onSleep();
      },
    });
    slowNominatim(h, 600);
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    const id = started.data.operationId as string;
    // two transient failures, then the forward goes through
    flaky.fail = 2;
    const got = await h.call("operation_get", { operationId: id, waitMs: 20_000 });
    expect(got.isError, JSON.stringify(got.sc).slice(0, 300)).toBe(false);
    expect(got.data).toMatchObject({ operationId: id, status: "succeeded" });
    expect(sleeps).toEqual([200, 200]);
    expect(flaky.tools).toEqual(["geocode", "operation_get", "operation_get", "operation_get"]);
    // serve alive but unreachable every time: a retryable error, the handle kept
    flaky.fail = 99;
    sleeps.length = 0;
    const busy = await h.call("operation_get", { operationId: id });
    expect(busy.error).toMatchObject({ kind: "operation_busy", exitCode: 4, details: { mode: "serve" } });
    expect(String(busy.error.message)).toMatch(/may still be running/);
    expect(sleeps).toEqual([200, 200]);
    const cancel = await h.call("operation_cancel", { operationId: id });
    expect(cancel.error).toMatchObject({ kind: "operation_busy" });
    expect(shell.operations.remote(id)).not.toBeNull();
    // serve stops while the router waits to retry: the handle's serve is gone → not_found
    onSleep = () => s.close();
    const gone = await h.call("operation_get", { operationId: id });
    expect(gone.error).toMatchObject({ kind: "not_found" });
    expect(String(gone.error.message)).toContain("has stopped");
  });

  it("the unverified-listener stderr line is rate-limited per listener and minute, not suppressed forever", async () => {
    const { h, ids, shell } = await staleHarness();
    const impostor = await listener((_q, res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
    serveAt(h.dir, impostor.port, shell.version, "I".repeat(43));
    let t = 50_000_000;
    const lines: string[] = [];
    (shell as unknown as { router: Router }).router = new Router(shell, httpAgentClient, {
      log: (l) => lines.push(l),
      now: () => t,
    } as ConstructorParameters<typeof Router>[2]);
    const append = () => h.call("notes_append", { items: [{ id: ids.manual, text: "x" }] });
    expect((await append()).error).toMatchObject({ kind: "operation_busy" });
    t += 30_000;
    await append();
    expect(lines).toHaveLength(1);
    t += 31_000;
    await append();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`127.0.0.1:${impostor.port}`);
  });
});

describe("PR #3 review fix P3-8 an ambiguous forward failure keeps the destructive reservation", () => {
  it("a signed 5xx, a cancel after the call was written and a cut-off answer keep the items reserved; serve's signed refusal gives them back (real serve)", async () => {
    const { h, ids, s, shell } = await routed();
    const host = s.srv.agent.host as unknown as {
      call: (...a: unknown[]) => Promise<unknown>;
      handshake: (raw: unknown) => void;
    };
    const realHandshake = host.handshake.bind(host);
    let entered = 0;
    // a 5xx after the call reached serve's executor
    host.call = async () => {
      entered++;
      throw new Error("boom in serve");
    };
    const r1 = await h.call("notes_replace", replace(ids.manual, 5));
    expect(r1.error).toMatchObject({ kind: "internal" });
    expect(shell.limits.destructiveInWindow).toBe(5);
    // serve's signed refusal before anything ran (the handshake): given back
    host.handshake = () => {
      throw new ServiceError("config_error", "refused before execution");
    };
    const r2 = await h.call("notes_replace", replace(ids.manual, 11));
    expect(r2.error).toMatchObject({ kind: "config_error", message: "refused before execution" });
    expect(shell.limits.destructiveInWindow).toBe(5);
    host.handshake = realHandshake;
    // the MCP call cancelled while serve runs it (after the call was written)
    host.call = () => {
      entered++;
      return new Promise(() => undefined);
    };
    const ac = new AbortController();
    const r3 = h.call("notes_replace", replace(ids.manual, 7), h.client, { signal: ac.signal });
    await vi.waitFor(() => expect(entered).toBe(2));
    ac.abort();
    await expect(r3).rejects.toThrow();
    await vi.waitFor(() => expect(shell.limits.destructiveInWindow).toBe(12));
    // the connection cut while serve runs it (serve stops mid-call)
    host.call = () => {
      entered++;
      void s.srv.close();
      return new Promise(() => undefined);
    };
    const r4 = await h.call("notes_replace", replace(ids.manual, 13));
    expect(r4.error).toMatchObject({ kind: "internal" });
    expect(String(r4.error.message)).toContain("stopped answering during the call");
    expect(shell.limits.destructiveInWindow).toBe(25);
    expect(entered).toBe(3);
    expect(shell.slot.opens).toBe(0);
  });
});

describe("PR #3 review fix P3-10 a real 5xx of serve, end to end", () => {
  it("serve's 500 is signed and reaches the agent as internal 'it may have run'; the plan token stays spent, the reservation kept", async () => {
    const { h, ids, s, shell } = await routed();
    (s.srv.agent.host as unknown as { call: () => Promise<never> }).call = async () => {
      throw new Error("boom in serve");
    };
    stubNominatim(h.agent);
    const tok = await h.planToken(GEOCODE);
    const e = await h.call("geocode", { planToken: tok });
    expect(e.error).toMatchObject({ kind: "internal" });
    expect(String(e.error.message)).toMatch(/HTTP 500 .*it may have run/);
    expect(() => shell.planTokens.peek(tok, "geocode")).toThrow(/plan again/);
    const w = await h.call("notes_replace", replace(ids.manual, 4));
    expect(String(w.error.message)).toMatch(/HTTP 500 .*it may have run/);
    expect(shell.limits.destructiveInWindow).toBe(4);
    expect(nominatimHits(h)).toEqual([]);
  });
});
