// A06 review fixes (S1–S9) — serve's agent route in-process, as regression tests built from the review's probes
// (~/.hermes/cache/scratch/a06-review/route.probe.test.ts P1–P3): the real container and HTTP server on 127.0.0.1:0
// (test/testkit/serve.ts) and raw node:http requests that set any header. The D071 constructions are recomputed here
// from the spec text (node:crypto), independently of src/agent/rpc.
// - S1 (D071): the hello needs no token and keeps every other gate check; its proof is the HMAC of the nonce, pid and
//   port; a malformed hello is a failed attempt. Every answer of an authenticated call is signed over its nonce and
//   body (200 and refusals); a call without a nonce is refused; unauthenticated refusals carry no signature.
// - S2 / D073: serve's per-token call-rate cap refusing an egress call says `planSpent: false` on the wire, and so does
//   every refusal before execution (version, schema, routing rule, body cap, content type).
// - S3 (D072): the agent route takes bodies above the browser routes' 1 MiB (which keep it) up to AGENT_BODY_LIMIT;
//   above it → 413, signed, `planSpent: false`.
// - S4 (D074): 300 refused requests → one `agent.refused` line per refusal class, then one summary line each.
// - S9: the path variants of the agent paths (P1): only those that normalise to an exact agent path reach the agent
//   gate — browser credentials never run a call — and every other variant falls to the browser rules.
import { createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { CALL_RATE_LIMIT, CALL_RATE_MESSAGE } from "../../src/agent/limits.js";
import { computePlan } from "../../src/agent/plan.js";
import { AGENT_CALL_PATH, AGENT_RPC } from "../../src/agent/rpc.js";
import { AGENT_FAILURES_PER_MINUTE } from "../../src/server/routes/agent.js";
import { CliHarness } from "../testkit/cli.js";
import { McpHarness, stubNominatim } from "../testkit/mcp.js";
import { type InProcessServe, logEvents, startServe } from "../testkit/serve.js";
import { type RawResponse, raw } from "../testkit/server.js";

/** A D071 nonce (32 random bytes, base64url), made here so the test does not depend on src/agent/rpc. */
const newNonce = () => randomBytes(32).toString("base64url");

type Item = Record<string, unknown>;

const HELLO = "/api/v1/agent/hello";
const SIGNATURE = "x-customer-finder-signature";

const live: (() => Promise<void>)[] = [];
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

const hmac = (token: string, text: string) => createHmac("sha256", token).update(text, "utf8").digest("base64url");
const proofOf = (token: string, nonce: string, pid: number, port: number) =>
  hmac(token, `cf-agent-hello\n${nonce}\n${pid}\n${port}`);
// P3-5: the signed text covers the HTTP status
const signatureOf = (token: string, nonce: string, status: number, body: string) =>
  hmac(token, `cf-agent-resp\n${nonce}\n${status}\n${createHash("sha256").update(body, "utf8").digest("hex")}`);

/** Headers with overrides (null drops one). */
function headers(base: Record<string, string>, over: Record<string, string | null> = {}): Record<string, string> {
  const all: Record<string, string | null> = { ...base, ...over };
  return Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== null));
}

const helloHeaders = { "x-customer-finder-agent": "1", "content-type": "application/json" };

function hello(s: InProcessServe, body: unknown, over: Record<string, string | null> = {}, method = "POST") {
  return raw(s.port, {
    method,
    path: HELLO,
    headers: headers(helloHeaders, over),
    ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

/** An authenticated call with a fresh nonce; returns the answer and that nonce. */
async function call(
  s: InProcessServe,
  body: unknown,
  over: Record<string, string | null> = {},
): Promise<{ r: RawResponse; nonce: string }> {
  const nonce = newNonce();
  const base = {
    authorization: `Bearer ${s.token}`,
    "x-customer-finder-agent": "1",
    "x-customer-finder-nonce": nonce,
    "content-type": "application/json",
  };
  const r = await raw(s.port, {
    method: "POST",
    path: AGENT_CALL_PATH,
    headers: headers(base, over),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { r, nonce };
}

/** An authenticated call that declares `length` bytes and sends none of them (the answer must not wait for them). */
function declaredOnly(s: InProcessServe, length: number): Promise<{ r: RawResponse; nonce: string }> {
  const nonce = newNonce();
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: s.port,
      method: "POST",
      path: AGENT_CALL_PATH,
      agent: false,
      headers: {
        host: `127.0.0.1:${s.port}`,
        authorization: `Bearer ${s.token}`,
        "x-customer-finder-agent": "1",
        "x-customer-finder-nonce": nonce,
        "content-type": "application/json",
        "content-length": String(length),
      },
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          r: { status: res.statusCode ?? 0, headers: res.headers, text, json: <T>() => JSON.parse(text) as T },
          nonce,
        });
      });
    });
    req.on("error", reject);
    req.flushHeaders();
  });
}

const signedBy = (s: InProcessServe, a: { r: RawResponse; nonce: string }) =>
  a.r.headers[SIGNATURE] === signatureOf(s.token, a.nonce, a.r.status, a.r.text);

const createCall = (s: InProcessServe, name = "Routed Org"): Item => ({
  rpc: AGENT_RPC,
  version: s.app.version,
  tool: "prospects_create",
  args: { items: [{ name }] },
  editor: "agent",
});

describe("A06 review fix S1 (D071) serve proves the agent token and signs its answers", () => {
  it("the hello: no token; proof = HMAC(token, cf-agent-hello, nonce, pid, port); every other gate check applies; a malformed hello is a failed attempt", async () => {
    let t = 7_000_000;
    const s = await serve({ now: () => t });
    const nonce = newNonce();
    const r = await hello(s, { rpc: AGENT_RPC, nonce });
    expect(r.status, r.text).toBe(200);
    // P3-6: the proof (bound to serve's pid and port) and the protocol number — nothing else
    expect(r.json()).toEqual({ rpc: AGENT_RPC, proof: proofOf(s.token, nonce, process.pid, s.port) });
    expect(r.text).not.toContain(s.token);
    expect(r.headers[SIGNATURE]).toBeUndefined();
    // a fresh nonce, a fresh proof (nothing to replay)
    const other = newNonce();
    expect((await hello(s, { rpc: AGENT_RPC, nonce: other })).json<{ proof: string }>().proof).toBe(
      proofOf(s.token, other, process.pid, s.port),
    );
    // every other gate check of the agent route applies to the hello
    const refused: [string, Record<string, string | null>, number, string?][] = [
      ["Origin", { origin: "http://evil.example" }, 403],
      ["Cookie", { cookie: "x=1" }, 403],
      ["Sec-Fetch-Site", { "sec-fetch-site": "cross-site" }, 403],
      ["Sec-Fetch-Mode", { "sec-fetch-mode": "no-cors" }, 403],
      ["Sec-Fetch-Dest", { "sec-fetch-dest": "empty" }, 403],
      ["no X-Customer-Finder-Agent", { "x-customer-finder-agent": null }, 403],
      ["text/plain", { "content-type": "text/plain" }, 415],
      ["GET", {}, 403, "GET"],
      ["a foreign Host", { host: "evil.example" }, 403],
    ];
    for (const [name, over, status, method] of refused) {
      t += 61_000;
      const x = await hello(s, { rpc: AGENT_RPC, nonce }, over, method);
      expect(x.status, name).toBe(status);
      expect(x.text, name).not.toContain("proof");
    }
    // malformed hellos are failed attempts: 5 a minute, then 429 — while a valid hello still answers
    t += 61_000;
    for (const bad of [{ rpc: 1, nonce: "short" }, { rpc: 1 }, { rpc: 1, nonce, extra: 1 }, "{nope", { nonce }]) {
      expect((await hello(s, bad)).status, JSON.stringify(bad)).toBe(422);
    }
    expect(AGENT_FAILURES_PER_MINUTE).toBe(5);
    expect((await hello(s, { rpc: 1, nonce: "x" })).status).toBe(429);
    expect((await hello(s, { rpc: AGENT_RPC, nonce })).status).toBe(200);
    // nothing ran
    expect(s.agentCalls()).toEqual([]);
  });

  it("every answer of an authenticated call is signed over its nonce and body — 200 and refusals; no nonce → 400; unauthenticated refusals are unsigned", async () => {
    let t = 8_000_000;
    const s = await serve({ now: () => t });
    const ok = await call(s, createCall(s));
    expect(ok.r.status, ok.r.text).toBe(200);
    expect(signedBy(s, ok)).toBe(true);
    // the signature binds the nonce and the body
    expect(ok.r.headers[SIGNATURE]).not.toBe(signatureOf(s.token, newNonce(), 200, ok.r.text));
    expect(ok.r.headers[SIGNATURE]).not.toBe(signatureOf(s.token, ok.nonce, 200, `${ok.r.text} `));
    for (const [name, body, over, status] of [
      ["another app version", { ...createCall(s), version: "0.0.1-other" }, {}, 422],
      ["an unknown field", { ...createCall(s), extra: 1 }, {}, 422],
      ["a read tool", { ...createCall(s), tool: "prospects_list", args: {} }, {}, 422],
      ["not JSON", "{nope", {}, 422],
      ["text/plain", createCall(s), { "content-type": "text/plain" }, 415],
    ] as [string, unknown, Record<string, string>, number][]) {
      const a = await call(s, body, over);
      expect(a.r.status, name).toBe(status);
      expect(signedBy(s, a), name).toBe(true);
      expect(a.r.json<{ planSpent?: boolean }>().planSpent, name).toBe(false);
    }
    // a call without (or with a malformed) nonce is refused; nothing to sign it with
    for (const n of [null, "short"]) {
      const a = await call(s, createCall(s, "No Nonce"), { "x-customer-finder-nonce": n });
      expect(a.r.status).toBe(400);
      expect(a.r.json<{ error: { kind: string } }>().error.kind).toBe("validation");
      expect(a.r.headers[SIGNATURE]).toBeUndefined();
    }
    // refusals before authentication carry no signature
    t += 61_000;
    const wrong = await call(s, createCall(s), { authorization: `Bearer ${"C".repeat(43)}` });
    expect(wrong.r.status).toBe(401);
    expect(wrong.r.headers[SIGNATURE]).toBeUndefined();
    const browser = await call(s, createCall(s), { origin: `http://127.0.0.1:${s.port}` });
    expect(browser.r.status).toBe(403);
    expect(browser.r.headers[SIGNATURE]).toBeUndefined();
    expect(s.agentCalls()).toEqual(["prospects_create"]);
  });
});

describe("A06 review fix S2 (D073) refusals before execution say planSpent: false", () => {
  it("serve's per-token call-rate cap refusing an egress call → planSpent false on the wire; nothing sent", async () => {
    const h = new McpHarness();
    live.push(() => h.dispose());
    const s = await startServe(h.dir, h.hooks);
    live.push(() => s.close());
    stubNominatim(h.agent);
    for (let i = 0; i < CALL_RATE_LIMIT; i++) s.srv.agent.host.limits.admitCall();
    const input = { action: "geocode" as const, text: "Emporia, KS" };
    const c = computePlan(s.app, input, "allow");
    const a = await call(s, {
      rpc: AGENT_RPC,
      version: s.app.version,
      tool: "geocode",
      args: {},
      editor: "agent",
      waitMs: 0,
      consent: {
        request: input,
        plan: { ...c.plan, planToken: null, expiresAt: null },
        planFingerprint: c.fingerprint,
      },
    });
    expect(a.r.status).toBe(200);
    const j = a.r.json<{ envelope: Item; planSpent?: boolean }>();
    expect(j.envelope).toMatchObject({ ok: false, error: { kind: "validation", message: CALL_RATE_MESSAGE } });
    expect(j.planSpent).toBe(false);
    expect(h.agent.attempts).toEqual([]);
    expect(s.app.ops.list()).toEqual([]);
    // the same refusal of a call without consent: planSpent is explicit there too
    const w = (await call(s, createCall(s))).r.json<{ envelope: Item; planSpent?: boolean }>();
    expect(w.envelope).toMatchObject({ ok: false, error: { message: CALL_RATE_MESSAGE } });
    expect(w.planSpent).toBe(false);
  });
});

describe("A06 review fix S3 (D072) the agent route's own body cap", () => {
  it("a body above the browser routes' 1 MiB passes the agent route (which validates it); above AGENT_BODY_LIMIT → 413, signed, planSpent false", async () => {
    const s = await serve();
    // 1.1 MB: refused by the tool's schema (a tool error), not by the body cap
    const mid = await call(s, { ...createCall(s), args: { items: [{ name: "x".repeat(1_100_000) }] } });
    expect(mid.r.status).toBe(200);
    expect(mid.r.json<{ envelope: Item }>().envelope).toMatchObject({ ok: false, error: { kind: "validation" } });
    // the browser JSON routes keep 1 MiB
    const launch = new URL(s.srv.launchUrl).searchParams.get("token") as string;
    const l = await raw(s.port, { path: `/launch?token=${encodeURIComponent(launch)}` });
    const cookie = String(l.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
    const csrf = (await raw(s.port, { path: "/api/v1/session", headers: { cookie } })).json<{ csrfToken: string }>()
      .csrfToken;
    const web = await raw(s.port, {
      method: "POST",
      path: "/api/v1/prospects",
      headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ name: "x".repeat(1_100_000) }),
    });
    expect(web.status).toBe(413);
    expect(web.json<{ error: { message: string } }>().error.message).toBe("Body larger than 1048576 bytes");
    // P3-4: refused at the gate on the declared length, before the body is read — so declare it and send none (a
    // client still writing when the refusal closes the connection may see a reset instead on macOS / Windows)
    const big = await declaredOnly(s, 24 * 1024 * 1024 + 1);
    expect(big.r.status).toBe(413);
    expect(big.r.json()).toMatchObject({
      error: { kind: "payload_too_large", message: `Body larger than ${24 * 1024 * 1024} bytes` },
      planSpent: false,
    });
    expect(signedBy(s, big)).toBe(true);
    expect(s.agentCalls()).toEqual(["prospects_create"]);
  }, 60_000);
});

describe("A06 review fix S4 (D074) refusal logging is rate-limited", () => {
  it("300 refused requests → one agent.refused line per refusal class, then one summary line each; a valid call still works and is logged", async () => {
    let t = 9_000_000;
    const s = await serve({ now: () => t });
    // the shape of a page's fetch(…, {mode: "no-cors", method: "POST"}) to the port (P2)
    const page = () =>
      raw(s.port, {
        method: "POST",
        path: AGENT_CALL_PATH,
        headers: { origin: "https://evil.example", "content-type": "text/plain" },
        body: "x",
      });
    const statuses: Record<number, number> = {};
    for (let i = 0; i < 300; i++) {
      const r = await page();
      statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    }
    expect(statuses).toEqual({ 403: 5, 429: 295 });
    const refused = () => logEvents(s.app.paths.root, "agent.refused").map((l) => [l.reason, l.status]);
    const summaries = () => logEvents(s.app.paths.root, "agent.refused.suppressed").map((l) => [l.class, l.count]);
    expect(refused()).toEqual([
      ["origin", 403],
      ["origin", 429],
    ]);
    expect(summaries()).toEqual([]);
    // the right token still works, and its call is logged
    expect((await call(s, createCall(s, "Still Works"))).r.status).toBe(200);
    expect(s.agentCalls()).toEqual(["prospects_create"]);
    // the next window: the suppressed counts are summarised, the first refusal of the new window is logged
    t += 60_001;
    expect((await page()).status).toBe(403);
    expect(summaries()).toEqual([
      ["origin", 4],
      ["rate_limited", 294],
    ]);
    expect(refused()).toEqual([
      ["origin", 403],
      ["origin", 429],
      ["origin", 403],
    ]);
    // never a header value
    expect(JSON.stringify(logEvents(s.app.paths.root, "agent.refused"))).not.toContain("evil.example");
    // serve stopping flushes an open window's summary
    await page();
    await s.close();
    expect(summaries()).toEqual([
      ["origin", 4],
      ["rate_limited", 294],
      ["origin", 1],
    ]);
  });
});

describe("A06 review S9 path variants of the agent paths (P1)", () => {
  it("only variants that normalise to an exact agent path reach the agent gate; browser credentials never run a call; the rest fall to the browser rules", async () => {
    let t = 10_000_000;
    const s = await serve({ now: () => t });
    const launch = new URL(s.srv.launchUrl).searchParams.get("token") as string;
    const l = await raw(s.port, { path: `/launch?token=${encodeURIComponent(launch)}` });
    const cookie = String(l.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
    const csrf = (await raw(s.port, { path: "/api/v1/session", headers: { cookie } })).json<{ csrfToken: string }>()
      .csrfToken;
    // [path, agent credentials → status, runs in the agent handler]
    const table: [string, number, boolean][] = [
      [AGENT_CALL_PATH, 200, true],
      [`${AGENT_CALL_PATH}?x=1`, 200, true],
      ["/api/v1/agent/%63all", 200, true],
      ["/api/v1/agent/./call", 200, true],
      ["/api/v1/agent/x/../call", 200, true],
      ["/api/v1/agent/call#frag", 200, true],
      [`${AGENT_CALL_PATH}/`, 401, false],
      ["/api/v1/agent%2Fcall", 401, false],
      ["/API/V1/AGENT/CALL", 401, false],
      ["/api/v1/Agent/call", 401, false],
      ["//api/v1/agent/call", 401, false],
      ["/api/v1//agent/call", 401, false],
      ["/api/v1/agent/call;x", 401, false],
      ["/api/v1/agent/call%00", 401, false],
      [`${HELLO}?x=1`, 200, false],
      ["/api/v1/agent/%68ello", 200, false],
      [`${HELLO}/`, 401, false],
      ["/API/V1/AGENT/HELLO", 401, false],
    ];
    for (const [p, agentStatus, runs] of table) {
      const isHello = p.toLowerCase().includes("ello");
      const body = isHello
        ? JSON.stringify({ rpc: AGENT_RPC, nonce: newNonce() })
        : JSON.stringify(createCall(s, `v ${p}`));
      // agent credentials
      t += 61_000;
      let before = s.agentCalls().length;
      const agent = await raw(s.port, {
        method: "POST",
        path: p,
        body,
        headers: isHello
          ? helloHeaders
          : {
              authorization: `Bearer ${s.token}`,
              "x-customer-finder-agent": "1",
              "x-customer-finder-nonce": newNonce(),
              "content-type": "application/json",
            },
      });
      expect(agent.status, `agent ${p}`).toBe(agentStatus);
      expect(s.agentCalls().length > before, `agent ${p}`).toBe(runs);
      // browser credentials: never the agent handler — the agent gate refuses them (403), or no route (404)
      t += 61_000;
      before = s.agentCalls().length;
      const browser = await raw(s.port, {
        method: "POST",
        path: p,
        body,
        headers: {
          cookie,
          "x-csrf-token": csrf,
          origin: `http://127.0.0.1:${s.port}`,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
      });
      expect(browser.status, `browser ${p}`).toBe(agentStatus === 200 ? 403 : 404);
      expect(s.agentCalls().length, `browser ${p}`).toBe(before);
      expect(browser.text, `browser ${p}`).not.toContain("proof");
    }
  });
});
