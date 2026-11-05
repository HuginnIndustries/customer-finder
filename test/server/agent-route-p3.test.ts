// PR #3 review fixes (P3-3 – P3-6, P3-10) — serve's agent route in-process (test/testkit/serve.ts: the real container
// and HTTP server on 127.0.0.1:0) driven by raw node:http / node:net clients that can declare any length, hold a body
// half-sent or pump bytes until the server stops reading. Self-sufficient: the nonces and both D071 HMACs are made
// here from the spec text (node:crypto); nothing imports a symbol the fixes added.
// - P3-3: the in-flight budget — at most 4 calls with a body above 1 MiB, at most 64 MiB declared in total (a chunked
//   body counts as the 24 MiB cap); a call past it gets a signed 429 `operation_busy` with `planSpent: false`, runs
//   nothing, and the budget frees up when the held calls finish.
// - P3-4: a declared Content-Length over the cap (hello: 1 KiB, call: 24 MiB) is refused at the gate before the body
//   is read, the answer closes the connection, and the bytes the server accepts stay bounded (declared and chunked).
// - P3-5: the signature covers the HTTP status: serve's signature is the HMAC over nonce, status and body, and the
//   same signature does not hold for another status.
// - P3-6: the hello answers `{rpc, proof}` only; a hello of another `rpc` is a 422 `config_error`, signed over the
//   hello's nonce, naming no pid or version, and not counted as a failed attempt.
// - P3-10: a real 5xx of serve (an unexpected exception in the call path) is signed too, without a stack.
import { createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_RPC } from "../../src/agent/rpc.js";
import { CliHarness } from "../testkit/cli.js";
import { type InProcessServe, startServe } from "../testkit/serve.js";
import { raw } from "../testkit/server.js";

const MiB = 1024 * 1024;
const CAP = 24 * MiB;
const HELLO = "/api/v1/agent/hello";
const CALL = "/api/v1/agent/call";
const SIGNATURE = "x-customer-finder-signature";

const live: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

async function serve(opts: Parameters<typeof startServe>[2] = {}): Promise<InProcessServe> {
  const h = new CliHarness();
  live.push(() => h.dispose());
  const s = await startServe(h.dir, h.hooks, opts);
  live.push(() => s.close());
  return s;
}

const newNonce = () => randomBytes(32).toString("base64url");
const hmac = (token: string, text: string) => createHmac("sha256", token).update(text, "utf8").digest("base64url");
const sha = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
const proofOf = (token: string, nonce: string, pid: number, port: number) =>
  hmac(token, `cf-agent-hello\n${nonce}\n${pid}\n${port}`);
/** P3-5: the signed text with the status. */
const signatureOf = (token: string, nonce: string, status: number, body: string | Buffer) =>
  hmac(token, `cf-agent-resp\n${nonce}\n${status}\n${sha(body)}`);
/** The D071 text before P3-5 (no status). */
const statuslessOf = (token: string, nonce: string, body: string | Buffer) =>
  hmac(token, `cf-agent-resp\n${nonce}\n${sha(body)}`);

const agentHeaders = (s: InProcessServe, nonce: string): Record<string, string> => ({
  host: `127.0.0.1:${s.port}`,
  authorization: `Bearer ${s.token}`,
  "x-customer-finder-agent": "1",
  "x-customer-finder-nonce": nonce,
  "content-type": "application/json",
});
const helloHeaders = (s: InProcessServe): Record<string, string> => ({
  host: `127.0.0.1:${s.port}`,
  "x-customer-finder-agent": "1",
  "content-type": "application/json",
});

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/**
 * A request whose body is sent in two steps: `first` now (headers flushed), the rest on `finish()`. The answer may
 * arrive before the body is complete (a refusal); later write errors are then ignored.
 */
function held(
  s: InProcessServe,
  path: string,
  headers: Record<string, string>,
  body: Buffer,
  firstBytes: number,
  declared = body.length,
): { answer: Promise<Answer>; finish(): void } {
  const req = http.request({
    host: "127.0.0.1",
    port: s.port,
    method: "POST",
    path,
    agent: false,
    headers: { ...headers, "content-length": String(declared) },
  });
  const answer = new Promise<Answer>((resolve, reject) => {
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }),
      );
      res.on("error", () => undefined);
    });
    req.on("error", (e) => setTimeout(() => reject(e), 1_000).unref());
  });
  answer.catch(() => undefined);
  req.flushHeaders();
  if (firstBytes > 0) req.write(body.subarray(0, firstBytes));
  live.push(() => void req.destroy());
  return {
    answer,
    finish: () => {
      req.end(body.subarray(firstBytes));
    },
  };
}

/** A valid prospects_create call padded to `bytes` of JSON (its name too long for the tool: a 200 tool error). */
function paddedCall(s: InProcessServe, bytes: number): Buffer {
  const shell = JSON.stringify({
    rpc: AGENT_RPC,
    version: s.app.version,
    tool: "prospects_create",
    args: { items: [{ name: "" }] },
    editor: "agent",
  });
  return Buffer.from(shell.replace('"name":""', `"name":"${"x".repeat(Math.max(0, bytes - shell.length))}"`));
}

/** Every request a pending held call made the server take (or, on a tree without one, a fixed grace). */
async function settle(s: InProcessServe, largeCalls: number): Promise<void> {
  const budget = (s.srv.agent as unknown as { budget?: { largeCalls: number } }).budget;
  const until = Date.now() + 5_000;
  while (budget !== undefined && budget.largeCalls < largeCalls && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, budget === undefined ? 400 : 20));
}

/**
 * Writes `head` and then up to `max` bytes of body (raw chunks, or HTTP chunked framing) as fast as the connection
 * takes them; stops when the server closes the connection or stops reading for 1 s. Returns the body bytes the
 * kernel accepted (what the server read, plus at most the two socket buffers) and the answer's first line.
 */
async function pump(
  port: number,
  head: string,
  o: { max: number; chunked?: boolean },
): Promise<{ accepted: number; statusLine: string }> {
  const sock = net.connect(port, "127.0.0.1");
  live.push(() => void sock.destroy());
  await new Promise<void>((r, j) => {
    sock.once("connect", () => r());
    sock.once("error", j);
  });
  let closed = false;
  let answer = "";
  sock.on("data", (d: Buffer) => {
    answer += d.toString("latin1");
  });
  sock.on("error", () => {
    closed = true;
  });
  sock.on("close", () => {
    closed = true;
  });
  sock.write(head);
  const piece = Buffer.alloc(256 * 1024, 0x61);
  const frame = o.chunked
    ? Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from("\r\n")])
    : piece;
  let accepted = 0;
  while (!closed && accepted < o.max) {
    const ok = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 1_000);
      sock.write(frame, (e) => {
        clearTimeout(t);
        resolve(!e);
      });
    });
    if (!ok) break;
    accepted += piece.length;
  }
  sock.destroy();
  return { accepted, statusLine: answer.split("\r\n")[0] ?? "" };
}

describe("PR #3 review fix P3-4 oversized bodies are refused at the gate and never read further", () => {
  it("a declared Content-Length over the cap (hello 1 KiB, call 24 MiB) → 413 before any body byte; the answer closes the connection; the call's 413 is signed with planSpent false", async () => {
    const s = await serve();
    // headers only: the server must answer without waiting for (or draining) a body
    const helloStarted = Date.now();
    const hi = held(s, HELLO, helloHeaders(s), Buffer.alloc(0), 0, 100 * MiB);
    const h = await hi.answer;
    expect(h.status, h.text).toBe(413);
    expect(h.headers.connection).toBe("close");
    expect(Date.now() - helloStarted).toBeLessThan(2_000);
    const nonce = newNonce();
    const c = held(s, CALL, agentHeaders(s, nonce), Buffer.alloc(0), 0, CAP + 1);
    const a = await c.answer;
    expect(a.status, a.text).toBe(413);
    expect(a.headers.connection).toBe("close");
    expect(JSON.parse(a.text)).toMatchObject({ error: { kind: "payload_too_large" }, planSpent: false });
    expect(a.headers[SIGNATURE]).toBe(signatureOf(s.token, nonce, 413, a.text));
    expect(s.agentCalls()).toEqual([]);
  });

  it("the bytes serve accepts stay bounded: a 1 GiB declared hello or call, and chunked bodies cut off at the cap (no 64 MiB drain)", async () => {
    const s = await serve();
    const hostLine = `Host: 127.0.0.1:${s.port}\r\n`;
    const helloHead = `POST ${HELLO} HTTP/1.1\r\n${hostLine}X-Customer-Finder-Agent: 1\r\nContent-Type: application/json\r\n`;
    const callHead = (nonce: string) =>
      `POST ${CALL} HTTP/1.1\r\n${hostLine}Authorization: Bearer ${s.token}\r\nX-Customer-Finder-Agent: 1\r\n` +
      `X-Customer-Finder-Nonce: ${nonce}\r\nContent-Type: application/json\r\n`;
    const declared = `Content-Length: ${1024 * MiB}\r\n\r\n`;
    const chunked = "Transfer-Encoding: chunked\r\n\r\n";
    const cases: [string, string, boolean, number][] = [
      // [name, head, chunked, bound]: the bound allows for the two loopback socket buffers
      ["hello, 1 GiB declared", helloHead + declared, false, 16 * MiB],
      ["hello, chunked", helloHead + chunked, true, 16 * MiB],
      ["call, 1 GiB declared", callHead(newNonce()) + declared, false, 16 * MiB],
      ["call, chunked (read up to the 24 MiB cap, then cut off)", callHead(newNonce()) + chunked, true, CAP + 16 * MiB],
    ];
    for (const [name, head, isChunked, bound] of cases) {
      const r = await pump(s.port, head, { max: 160 * MiB, chunked: isChunked });
      expect(r.accepted, `${name}: ${r.accepted} bytes accepted`).toBeLessThan(bound);
    }
    expect(s.agentCalls()).toEqual([]);
  }, 60_000);
});

describe("PR #3 review fix P3-3 the agent route's in-flight budget", () => {
  it("at most 4 calls above 1 MiB in flight: a fifth gets a signed 429 operation_busy with planSpent false and runs nothing; the budget frees up", async () => {
    const s = await serve();
    const body = paddedCall(s, 2 * MiB);
    const pending = Array.from({ length: 4 }, () => held(s, CALL, agentHeaders(s, newNonce()), body, 1024));
    await settle(s, 4);
    const nonce = newNonce();
    const fifth = held(s, CALL, agentHeaders(s, nonce), body, 1024);
    fifth.finish();
    const r = await fifth.answer;
    expect(r.status, r.text.slice(0, 200)).toBe(429);
    expect(JSON.parse(r.text)).toMatchObject({ error: { kind: "operation_busy" }, planSpent: false });
    expect(r.headers[SIGNATURE]).toBe(signatureOf(s.token, nonce, 429, r.text));
    expect(s.agentCalls()).toEqual([]);
    // the held calls complete normally (their tool refuses the long name: a 200 with the tool's error)
    for (const p of pending) p.finish();
    for (const p of pending) expect((await p.answer).status).toBe(200);
    expect(s.agentCalls()).toEqual(["prospects_create", "prospects_create", "prospects_create", "prospects_create"]);
    // and the budget is free again
    const again = held(s, CALL, agentHeaders(s, newNonce()), body, body.length);
    expect((await again.answer).status).toBe(200);
  }, 60_000);

  it("a call refused by the budget has its body consumed: the 429 arrives and the connection ends cleanly (no reset)", async () => {
    const s = await serve();
    const body = paddedCall(s, 2 * MiB);
    const pending = Array.from({ length: 4 }, () => held(s, CALL, agentHeaders(s, newNonce()), body, 1024));
    await settle(s, 4);
    const sock = net.connect(s.port, "127.0.0.1");
    live.push(() => void sock.destroy());
    let answer = "";
    let reset = false;
    sock.on("data", (d: Buffer) => {
      answer += d.toString("latin1");
    });
    sock.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ECONNRESET" || e.code === "EPIPE") reset = true;
    });
    const closed = new Promise<void>((r) => sock.on("close", () => r()));
    // a 20 MiB refused body: far more than the socket buffers hold, so an unread rest would reset the connection
    const refused = paddedCall(s, 20 * MiB);
    const head = Object.entries({ ...agentHeaders(s, newNonce()), "content-length": String(refused.length) })
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n");
    sock.write(`POST ${CALL} HTTP/1.1\r\n${head}\r\n\r\n`);
    sock.write(refused);
    await closed;
    expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 429 Too Many Requests");
    expect(reset).toBe(false);
    for (const p of pending) p.finish();
    for (const p of pending) await p.answer;
  }, 60_000);

  it("at most 64 MiB declared in flight (a chunked body counts as the 24 MiB cap): a small call past it gets 429; small calls do not count as large", async () => {
    const s = await serve();
    // 24 + 24 + (16 MiB − 100 bytes) declared, each half-sent: 100 bytes of budget left
    const big = Buffer.alloc(CAP, 0x20);
    const rest = Buffer.alloc(16 * MiB - 100, 0x20);
    const holders = [big, big, rest].map((b) => held(s, CALL, agentHeaders(s, newNonce()), b, 16));
    await settle(s, 3);
    const nonce = newNonce();
    const small = await raw(s.port, {
      method: "POST",
      path: CALL,
      headers: agentHeaders(s, nonce),
      body: paddedCall(s, 300).toString(),
    });
    expect(small.status, small.text).toBe(429);
    expect(small.json()).toMatchObject({ error: { kind: "operation_busy" }, planSpent: false });
    expect(small.headers[SIGNATURE]).toBe(signatureOf(s.token, nonce, 429, small.text));
    for (const hd of holders) hd.finish();
    for (const hd of holders) expect((await hd.answer).status).toBe(422); // whitespace is not a call
    // chunked bodies reserve the whole cap: two of them in flight leave 16 MiB, so a 17 MiB call is refused
    const chunkedHolders = [0, 1].map(() => {
      const req = http.request({
        host: "127.0.0.1",
        port: s.port,
        method: "POST",
        path: CALL,
        agent: false,
        headers: agentHeaders(s, newNonce()),
      });
      req.on("error", () => undefined);
      req.write(" ");
      live.push(() => void req.destroy());
      return req;
    });
    await settle(s, 2);
    const seventeen = held(s, CALL, agentHeaders(s, newNonce()), Buffer.alloc(17 * MiB, 0x20), 17 * MiB);
    expect((await seventeen.answer).status).toBe(429);
    // while a 1 MiB call (not large, fits the 16 MiB left) is still taken
    const fits = held(s, CALL, agentHeaders(s, newNonce()), paddedCall(s, MiB), MiB);
    expect((await fits.answer).status).toBe(200);
    for (const req of chunkedHolders) req.destroy();
    expect(s.agentCalls()).toEqual(["prospects_create"]);
  }, 60_000);
});

describe("PR #3 review fix P3-5 the answer's signature covers the HTTP status", () => {
  it("serve signs nonce + status + body: every status verifies only with its own status (200, 413, 415, 422)", async () => {
    const s = await serve();
    const cases: [string, Record<string, string>, string, number][] = [
      [
        "a call",
        {},
        JSON.stringify({
          rpc: AGENT_RPC,
          version: s.app.version,
          tool: "prospects_create",
          args: { items: [{ name: "Signed" }] },
          editor: "agent",
        }),
        200,
      ],
      [
        "another version",
        {},
        JSON.stringify({ rpc: AGENT_RPC, version: "0.0.0-other", tool: "prospects_create", args: {}, editor: "agent" }),
        422,
      ],
      ["text/plain", { "content-type": "text/plain" }, "{}", 415],
    ];
    for (const [name, over, body, status] of cases) {
      const nonce = newNonce();
      const r = await raw(s.port, {
        method: "POST",
        path: CALL,
        headers: { ...agentHeaders(s, nonce), ...over },
        body,
      });
      expect(r.status, name).toBe(status);
      const sig = r.headers[SIGNATURE];
      expect(sig, name).toBe(signatureOf(s.token, nonce, status, r.text));
      // the pre-P3-5 text (no status) and any other status do not verify
      expect(sig, name).not.toBe(statuslessOf(s.token, nonce, r.text));
      for (const other of [200, 413, 422, 500].filter((x) => x !== status)) {
        expect(sig, `${name} as ${other}`).not.toBe(signatureOf(s.token, nonce, other, r.text));
      }
    }
  });
});

describe("PR #3 review fix P3-10 a real 5xx of serve is signed", () => {
  it("an unexpected exception in the call path → 500, signed over nonce + 500 + body, no stack in the body", async () => {
    const s = await serve();
    (s.srv.agent.host as unknown as { call: () => Promise<never> }).call = async () => {
      throw new Error("boom in serve");
    };
    const nonce = newNonce();
    const r = await raw(s.port, {
      method: "POST",
      path: CALL,
      headers: agentHeaders(s, nonce),
      body: JSON.stringify({
        rpc: AGENT_RPC,
        version: s.app.version,
        tool: "prospects_create",
        args: { items: [{ name: "x" }] },
        editor: "agent",
      }),
    });
    expect(r.status).toBe(500);
    expect(r.json()).toEqual({ error: { kind: "internal", message: "boom in serve" } });
    expect(r.text).not.toContain("at ");
    expect(r.headers[SIGNATURE]).toBe(signatureOf(s.token, nonce, 500, r.text));
  });
});

describe("PR #3 review fix P3-6 the hello: validated rpc, only what the client needs", () => {
  it("the answer is {rpc, proof}; a hello of another rpc → 422 config_error signed over its nonce, no pid or version, not a failed attempt", async () => {
    let t = 20_000_000;
    const s = await serve({ now: () => t });
    const nonce = newNonce();
    const ok = await raw(s.port, {
      method: "POST",
      path: HELLO,
      headers: helloHeaders(s),
      body: JSON.stringify({ rpc: AGENT_RPC, nonce }),
    });
    expect(ok.status).toBe(200);
    expect(ok.json()).toEqual({ rpc: AGENT_RPC, proof: proofOf(s.token, nonce, process.pid, s.port) });
    expect(ok.text).not.toContain(String(process.pid));
    expect(ok.text).not.toContain(s.app.version);
    // another protocol: refused, signed with the hello's nonce, six times in a row (never 429: not a failed attempt)
    for (let i = 0; i < 6; i++) {
      const n = newNonce();
      const r = await raw(s.port, {
        method: "POST",
        path: HELLO,
        headers: helloHeaders(s),
        body: JSON.stringify({ rpc: 2, nonce: n }),
      });
      expect(r.status, `hello ${i}`).toBe(422);
      expect(r.json()).toMatchObject({ error: { kind: "config_error", details: { rpc: AGENT_RPC } } });
      expect(r.text).not.toContain("proof");
      expect(r.text).not.toContain(String(process.pid));
      expect(r.text).not.toContain(s.app.version);
      expect(r.headers[SIGNATURE]).toBe(signatureOf(s.token, n, 422, r.text));
    }
    t += 1;
    expect(
      (
        await raw(s.port, {
          method: "POST",
          path: HELLO,
          headers: helloHeaders(s),
          body: JSON.stringify({ rpc: AGENT_RPC, nonce }),
        })
      ).status,
    ).toBe(200);
  });
});
