// PR #3 final review R3-3 (D082) — the agent route's body reads are bounded in time: serve's agent route in-process
// (test/testkit/serve.ts: the real container and HTTP server on 127.0.0.1:0, with the route's idle timeout and overall
// body deadline shortened for the test) driven by raw node:net sockets that send their headers and then stall,
// trickle or stop. Self-sufficient: the nonces and the D071 / P3-5 response HMAC are made here from the spec text
// (node:crypto); nothing imports a symbol the fix added.
// - T-RTE-19 a call whose body stalls (Content-Length or chunked, mid-body or before its first byte) gets a signed
//   408 `request_timeout` with `planSpent: false` within the idle timeout, the connection is closed and its in-flight
//   lease is released; a body that trickles (never idle) gets the 408 at the overall deadline; a call refused by the
//   in-flight budget whose body stalls gets its 429 and is closed within the idle timeout; a stalled hello gets a
//   408 and counts as a failed attempt. A complete call still works afterwards, and bytes that arrived while the
//   event loop was blocked past the idle timeout are read before the body is judged stalled.
import { createHash, createHmac, randomBytes } from "node:crypto";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_RPC } from "../../src/agent/rpc.js";
import { CliHarness } from "../testkit/cli.js";
import { type InProcessServe, logEvents, startServe } from "../testkit/serve.js";

const MiB = 1024 * 1024;
const HELLO = "/api/v1/agent/hello";
const CALL = "/api/v1/agent/call";
const IDLE_MS = 300;
const TOTAL_MS = 1_500;
/** How long a test waits for an answer: well past the shortened timeouts, far below Node's 300 s request timeout. */
const ANSWER_WITHIN_MS = 4_000;

const live: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

async function serve(opts: { bodyIdleMs?: number; bodyTotalMs?: number } = {}): Promise<{
  s: InProcessServe;
  dir: string;
}> {
  const h = new CliHarness();
  live.push(() => h.dispose());
  const s = await startServe(h.dir, h.hooks, { bodyIdleMs: IDLE_MS, bodyTotalMs: TOTAL_MS, ...opts });
  live.push(() => s.close());
  return { s, dir: h.dir };
}

const newNonce = () => randomBytes(32).toString("base64url");
const hmac = (token: string, text: string) => createHmac("sha256", token).update(text, "utf8").digest("base64url");
const sha = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
const signatureOf = (token: string, nonce: string, status: number, body: string | Buffer) =>
  hmac(token, `cf-agent-resp\n${nonce}\n${status}\n${sha(body)}`);

const budgetOf = (s: InProcessServe) =>
  (s.srv.agent as unknown as { budget: { bytes: number; largeCalls: number } }).budget;

function callHead(s: InProcessServe, nonce: string, framing: string): string {
  return (
    `POST ${CALL} HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nAuthorization: Bearer ${s.token}\r\n` +
    `X-Customer-Finder-Agent: 1\r\nX-Customer-Finder-Nonce: ${nonce}\r\nContent-Type: application/json\r\n` +
    `${framing}\r\n`
  );
}
const helloHead = (s: InProcessServe, framing: string) =>
  `POST ${HELLO} HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nX-Customer-Finder-Agent: 1\r\n` +
  `Content-Type: application/json\r\n${framing}\r\n`;

interface RawAnswer {
  /** 0: no answer within ANSWER_WITHIN_MS. */
  status: number;
  headers: Record<string, string>;
  body: string;
  /** ms from the first byte sent to the first byte of the answer (null: none). */
  answeredMs: number | null;
  /** ms from the first byte sent to the server closing the connection (null: still open). */
  closedMs: number | null;
}

/**
 * Sends `head` plus `first` and then — unless `trickleMs` — nothing more (a stalled body); with `trickleMs`, one more
 * byte every `trickleMs` until the connection closes. Resolves when the server closes the connection or after
 * ANSWER_WITHIN_MS.
 */
async function stalled(port: number, head: string, first: Buffer, o: { trickleMs?: number } = {}): Promise<RawAnswer> {
  const sock = net.connect(port, "127.0.0.1");
  live.push(() => void sock.destroy());
  await new Promise<void>((r, j) => {
    sock.once("connect", () => r());
    sock.once("error", j);
  });
  const t0 = Date.now();
  let answeredMs: number | null = null;
  let closedMs: number | null = null;
  const chunks: Buffer[] = [];
  sock.on("data", (d: Buffer) => {
    answeredMs ??= Date.now() - t0;
    chunks.push(d);
  });
  sock.on("error", () => undefined);
  const closed = new Promise<void>((r) => {
    sock.on("close", () => {
      closedMs ??= Date.now() - t0;
      r();
    });
    sock.on("end", () => {
      closedMs ??= Date.now() - t0;
      r();
    });
  });
  sock.write(Buffer.concat([Buffer.from(head, "latin1"), first]));
  let trickle: ReturnType<typeof setInterval> | undefined;
  if (o.trickleMs !== undefined) {
    trickle = setInterval(() => {
      if (!sock.destroyed) sock.write("x");
    }, o.trickleMs);
  }
  await Promise.race([closed, new Promise((r) => setTimeout(r, ANSWER_WITHIN_MS))]);
  clearInterval(trickle);
  sock.destroy();
  const text = Buffer.concat(chunks).toString("utf8");
  const split = text.indexOf("\r\n\r\n");
  const headLines = (split < 0 ? text : text.slice(0, split)).split("\r\n");
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(headLines[0] ?? "")?.[1] ?? 0);
  const headers: Record<string, string> = {};
  for (const l of headLines.slice(1)) {
    const i = l.indexOf(":");
    if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  return { status, headers, body: split < 0 ? "" : text.slice(split + 4), answeredMs, closedMs };
}

/** A valid prospects_create call's JSON (a complete call: the positive control). */
function callBody(s: InProcessServe, name: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      rpc: AGENT_RPC,
      version: s.app.version,
      tool: "prospects_create",
      args: { items: [{ name, location: "Emporia, KS" }] },
      editor: "agent",
    }),
  );
}

async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return cond();
}

/** A 408 between `minMs` (the timeout that applies) and `maxMs` (before the other one could have fired). */
function expectTimedOut(
  a: RawAnswer,
  s: InProcessServe,
  nonce: string | null,
  label: string,
  minMs: number,
  maxMs: number,
): void {
  expect(a.status, `${label}: ${JSON.stringify(a).slice(0, 300)}`).toBe(408);
  expect(a.headers.connection, label).toBe("close");
  expect(a.closedMs, `${label}: the server closed the connection`).not.toBeNull();
  expect(a.answeredMs ?? 0, `${label}: not before the timeout`).toBeGreaterThanOrEqual(minMs - 50);
  expect(a.answeredMs ?? Number.POSITIVE_INFINITY, `${label}: at that timeout`).toBeLessThan(maxMs);
  expect(a.closedMs ?? Number.POSITIVE_INFINITY, label).toBeLessThan(ANSWER_WITHIN_MS - 500);
  const json = JSON.parse(a.body) as Record<string, unknown>;
  expect(json, label).toMatchObject({ error: { kind: "request_timeout" } });
  if (nonce !== null) {
    expect(json.planSpent, label).toBe(false);
    expect(a.headers["x-customer-finder-signature"], `${label}: signed over status 408`).toBe(
      signatureOf(s.token, nonce, 408, a.body),
    );
  }
}

describe("PR #3 final review R3-3 (T-RTE-19): agent-route body reads time out", () => {
  it("a call whose body stalls (mid-body, before its first byte, chunked) gets a signed 408 within the idle timeout, the connection closes and its lease is released; nothing ran", async () => {
    const { s } = await serve();
    const budget = budgetOf(s);
    const cases: [string, string, Buffer][] = [
      ["2 MiB declared, 1 KiB sent", `Content-Length: ${2 * MiB}\r\n`, Buffer.alloc(1024, 0x20)],
      ["100 B declared, none sent", "Content-Length: 100\r\n", Buffer.alloc(0)],
      ["chunked, one chunk sent", "Transfer-Encoding: chunked\r\n", Buffer.from("a\r\n          \r\n")],
    ];
    for (const [label, framing, first] of cases) {
      const nonce = newNonce();
      const pending = stalled(s.port, callHead(s, nonce, framing), first);
      // the call holds its in-flight lease while it waits for the body
      expect(await until(() => budget.bytes > 0), `${label}: lease taken`).toBe(true);
      const a = await pending;
      expectTimedOut(a, s, nonce, label, IDLE_MS, TOTAL_MS - 300);
      expect(JSON.parse(a.body).error.message, label).toMatch(/No body data for 300 ms/);
      expect(await until(() => budget.bytes === 0 && budget.largeCalls === 0), `${label}: lease released`).toBe(true);
    }
    expect(s.agentCalls()).toEqual([]);
    // a complete call on a new connection still works
    const ok = await stalled(
      s.port,
      callHead(s, newNonce(), `Content-Length: ${callBody(s, "After Timeouts").length}\r\nConnection: close\r\n`),
      callBody(s, "After Timeouts"),
    );
    expect(ok.status, ok.body.slice(0, 300)).toBe(200);
    expect(s.agentCalls()).toEqual(["prospects_create"]);
  }, 60_000);

  it("bytes that arrived while the event loop was blocked past the idle timeout are read before the body is judged stalled (no spurious 408)", async () => {
    const { s } = await serve();
    const body = callBody(s, "Arrived While Blocked");
    const sock = net.connect(s.port, "127.0.0.1");
    live.push(() => void sock.destroy());
    await new Promise<void>((r) => sock.once("connect", () => r()));
    const chunks: Buffer[] = [];
    sock.on("data", (d: Buffer) => chunks.push(d));
    const closed = new Promise<void>((r) => sock.on("close", () => r()));
    sock.write(callHead(s, newNonce(), `Content-Length: ${body.length}\r\nConnection: close\r\n`));
    sock.write(body.subarray(0, 10));
    // serve is reading the body: its idle timer is armed
    expect(await until(() => budgetOf(s).bytes > 0)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    // in one check-phase callback (after this iteration's timers and I/O): the rest reaches the kernel, then this
    // process (serve included) is blocked for twice the idle timeout — the next loop iteration runs the expired idle
    // timer before it polls the socket that holds the rest of the body
    await new Promise<void>((resolve) =>
      setImmediate(() => {
        sock.write(body.subarray(10));
        const end = Date.now() + 2 * IDLE_MS;
        while (Date.now() < end) {
          // a synchronous step elsewhere in serve's process
        }
        resolve();
      }),
    );
    await Promise.race([closed, new Promise((r) => setTimeout(r, ANSWER_WITHIN_MS))]);
    const text = Buffer.concat(chunks).toString("utf8");
    expect(text.split("\r\n")[0], text.slice(0, 300)).toBe("HTTP/1.1 200 OK");
    expect(s.agentCalls()).toEqual(["prospects_create"]);
  }, 60_000);

  it("a body that trickles (never idle) gets the 408 at the overall deadline", async () => {
    const { s } = await serve();
    const nonce = newNonce();
    const a = await stalled(s.port, callHead(s, nonce, "Content-Length: 100000\r\n"), Buffer.from("{"), {
      trickleMs: 100,
    });
    expectTimedOut(a, s, nonce, "trickle", TOTAL_MS, ANSWER_WITHIN_MS - 1_000);
    expect(JSON.parse(a.body).error.message).toMatch(/did not arrive within 1500 ms/);
    expect(await until(() => budgetOf(s).bytes === 0)).toBe(true);
    expect(s.agentCalls()).toEqual([]);
  }, 60_000);

  it("a call refused by the in-flight budget whose body stalls gets its signed 429 and is closed within the idle timeout", async () => {
    // a long overall deadline: the four holders trickle (never idle) and must stay in flight for the whole test
    const { s } = await serve({ bodyTotalMs: 30_000 });
    const budget = budgetOf(s);
    const holders = Array.from({ length: 4 }, () =>
      stalled(s.port, callHead(s, newNonce(), `Content-Length: ${2 * MiB}\r\n`), Buffer.alloc(1024, 0x20), {
        trickleMs: 100,
      }),
    );
    for (const h of holders) h.catch(() => undefined);
    expect(await until(() => budget.largeCalls === 4), "four large calls in flight").toBe(true);
    const nonce = newNonce();
    const a = await stalled(s.port, callHead(s, nonce, `Content-Length: ${2 * MiB}\r\n`), Buffer.alloc(0));
    expect(a.status, JSON.stringify(a).slice(0, 300)).toBe(429);
    expect(JSON.parse(a.body)).toMatchObject({ error: { kind: "operation_busy" }, planSpent: false });
    expect(a.headers["x-customer-finder-signature"]).toBe(signatureOf(s.token, nonce, 429, a.body));
    expect(a.headers.connection).toBe("close");
    expect(a.closedMs, "the server closed the connection").not.toBeNull();
    expect(a.answeredMs ?? 0).toBeGreaterThanOrEqual(IDLE_MS - 50);
    expect(a.answeredMs ?? Number.POSITIVE_INFINITY, "within the idle timeout").toBeLessThan(TOTAL_MS);
    expect(a.closedMs ?? Number.POSITIVE_INFINITY).toBeLessThan(ANSWER_WITHIN_MS - 500);
    // the holders were still in flight the whole time (the busy answer did not wait for them)
    expect(budget.largeCalls).toBe(4);
    expect(s.agentCalls()).toEqual([]);
  }, 60_000);

  it("a hello whose body stalls gets a 408 within the idle timeout, closes, and counts as a failed attempt", async () => {
    const { s, dir } = await serve();
    const a = await stalled(s.port, helloHead(s, "Content-Length: 100\r\n"), Buffer.from('{"rpc":'));
    expectTimedOut(a, s, null, "hello", IDLE_MS, TOTAL_MS - 300);
    expect(a.headers["x-customer-finder-signature"]).toBeUndefined();
    expect(logEvents(dir, "agent.refused")).toContainEqual(
      expect.objectContaining({ reason: "hello-timeout", status: 408 }),
    );
  }, 60_000);
});
