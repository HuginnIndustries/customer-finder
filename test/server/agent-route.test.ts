// A06 MS22b — `serve`'s agent route in-process (§3, §5, §6): the real container and HTTP server on 127.0.0.1:0 with
// the agent route (test/testkit/serve.ts), raw node:http requests that set any header (as an attacker or a browser
// would). T-RTE-03 (the auth matrix, the failure rate limit, OPTIONS, the agent token on other routes, the browser
// credentials on the agent route), T-RTE-04 (in-process half: the token is registered with the redactor and appears in
// no response and no log line), T-RTE-07 (rpc / version mismatch → config_error naming both, nothing runs), the body
// rules (routable tools only, consent exactly for egress tools, serve re-validates arguments and caps, the drift check
// runs on serve's own config and never trusts a forged fingerprint) and T-RTE-09 (the start-up wait, unit half with
// injected timing). No public network: the container's MockAgent refuses every dispatch.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computePlan } from "../../src/agent/plan.js";
import { AGENT_CALL_PATH, AGENT_RPC } from "../../src/agent/rpc.js";
import { ServiceError } from "../../src/domain/model/index.js";
import { AGENT_FAILURES_PER_MINUTE } from "../../src/server/routes/agent.js";
import { openWithStartupWait, STARTUP_RETRY_MS, STARTUP_WAIT_MS, waitingLine } from "../../src/server/startup.js";
import { CliHarness } from "../testkit/cli.js";
import { McpHarness, stubNominatim } from "../testkit/mcp.js";
import { type InProcessServe, logEvents, startServe } from "../testkit/serve.js";
import { raw } from "../testkit/server.js";

/** A D071 nonce (32 random bytes, base64url), made here so the test does not depend on src/agent/rpc. */
const newNonce = () => randomBytes(32).toString("base64url");

type Item = Record<string, unknown>;

const live: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

async function serve(opts: Parameters<typeof startServe>[2] = {}): Promise<{ h: CliHarness; s: InProcessServe }> {
  const h = new CliHarness();
  live.push(() => h.dispose());
  const s = await startServe(h.dir, h.hooks, opts);
  live.push(() => s.close());
  return { h, s };
}

/** The agent route's headers with overrides (null drops a header). */
function headers(token: string, over: Record<string, string | null> = {}): Record<string, string> {
  const base: Record<string, string | null> = {
    authorization: `Bearer ${token}`,
    "x-customer-finder-agent": "1",
    // D071: every call carries a fresh nonce (the answer's signature covers it)
    "x-customer-finder-nonce": newNonce(),
    "content-type": "application/json",
    ...over,
  };
  return Object.fromEntries(Object.entries(base).filter((e): e is [string, string] => e[1] !== null));
}

function post(s: InProcessServe, body: unknown, over: Record<string, string | null> = {}, method = "POST") {
  return raw(s.port, {
    method,
    path: AGENT_CALL_PATH,
    headers: headers(s.token, over),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const createCall = (s: InProcessServe, name = "Routed Org"): Item => ({
  rpc: AGENT_RPC,
  version: s.app.version,
  tool: "prospects_create",
  args: { items: [{ name }] },
  editor: "agent",
});

const prospectCount = (s: InProcessServe) =>
  s.app.store.repos.prospects.list({ trashed: "include", limit: 500 }).length;

/** A browser session on the server: the cookie and its CSRF token. */
async function browserSession(s: InProcessServe): Promise<{ cookie: string; csrf: string }> {
  const token = new URL(s.srv.launchUrl).searchParams.get("token") as string;
  const l = await raw(s.port, { path: `/launch?token=${encodeURIComponent(token)}` });
  const cookie = String(l.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
  const csrf = (await raw(s.port, { path: "/api/v1/session", headers: { cookie } })).json<{ csrfToken: string }>()
    .csrfToken;
  return { cookie, csrf };
}

describe("A06 MS22b the agent route (in-process serve)", () => {
  it("T-RTE-03 auth matrix: no / wrong / launch token, Origin, Cookie, Sec-Fetch, missing header, browser session + CSRF, GET → 401 / 403; OPTIONS → 403; nothing runs", async () => {
    let t = 1_000_000;
    const { s } = await serve({ now: () => t });
    const { cookie, csrf } = await browserSession(s);
    const launch = new URL(s.srv.launchUrl).searchParams.get("token") as string;
    const before = prospectCount(s);
    const body = createCall(s);
    const cases: [string, Record<string, string | null>, number, string, string?][] = [
      ["no token", { authorization: null }, 401, "unauthorized"],
      ["wrong token", { authorization: `Bearer ${"A".repeat(43)}` }, 401, "unauthorized"],
      ["not a bearer", { authorization: `Basic ${s.token}` }, 401, "unauthorized"],
      ["the launch token", { authorization: `Bearer ${launch}` }, 401, "unauthorized"],
      ["Origin present", { origin: `http://127.0.0.1:${s.port}` }, 403, "forbidden"],
      ["a foreign Origin", { origin: "http://evil.example" }, 403, "forbidden"],
      ["Cookie present", { cookie: "x=1" }, 403, "forbidden"],
      ["Sec-Fetch-Site present", { "sec-fetch-site": "same-origin" }, 403, "forbidden"],
      // review S9.8: each Sec-Fetch-* header on its own
      ["Sec-Fetch-Mode present", { "sec-fetch-mode": "no-cors" }, 403, "forbidden"],
      ["Sec-Fetch-Dest present", { "sec-fetch-dest": "empty" }, 403, "forbidden"],
      ["missing X-Customer-Finder-Agent", { "x-customer-finder-agent": null }, 403, "forbidden"],
      ["X-Customer-Finder-Agent: 0", { "x-customer-finder-agent": "0" }, 403, "forbidden"],
      [
        "the browser session cookie + CSRF instead of the token",
        { authorization: null, "x-customer-finder-agent": null, cookie, "x-csrf-token": csrf },
        403,
        "forbidden",
      ],
      [
        "the browser session cookie + CSRF + the token",
        { cookie, "x-csrf-token": csrf, origin: `http://127.0.0.1:${s.port}` },
        403,
        "forbidden",
      ],
      ["GET", {}, 403, "forbidden", "GET"],
    ];
    for (const [name, over, status, kind, method] of cases) {
      t += 61_000; // a fresh failure window per case (the limit has its own test)
      const r =
        method === "GET"
          ? await raw(s.port, { path: AGENT_CALL_PATH, headers: headers(s.token, over) })
          : await post(s, body, over);
      expect(r.status, name).toBe(status);
      expect(r.json<{ error: { kind: string } }>().error.kind, name).toBe(kind);
      expect(
        Object.keys(r.headers).filter((k) => k.startsWith("access-control-")),
        name,
      ).toEqual([]);
      expect(r.text, name).not.toContain(s.token);
    }
    // text/plain with the right credentials: 415 (a form post cannot reach the route either)
    expect((await post(s, body, { "content-type": "text/plain" })).status).toBe(415);
    // no CORS: a preflight is refused, with no Access-Control-* header
    const pre = await raw(s.port, {
      method: "OPTIONS",
      path: AGENT_CALL_PATH,
      headers: {
        origin: "http://evil.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,x-customer-finder-agent,content-type",
      },
    });
    expect(pre.status).toBe(403);
    expect(Object.keys(pre.headers).filter((k) => k.startsWith("access-control-"))).toEqual([]);
    // nothing ran
    expect(prospectCount(s)).toBe(before);
    expect(s.agentCalls()).toEqual([]);
    // the agent token authenticates no other route
    const agentOnly = headers(s.token);
    expect((await raw(s.port, { path: "/api/v1/prospects", headers: agentOnly })).status).toBe(401);
    expect((await raw(s.port, { path: "/api/v1/session", headers: agentOnly })).status).toBe(401);
    expect((await raw(s.port, { path: "/", headers: agentOnly })).status).toBe(401);
    const viaApi = await raw(s.port, {
      method: "POST",
      path: "/api/v1/prospects",
      headers: agentOnly,
      body: JSON.stringify({ name: "Via the browser API" }),
    });
    expect(viaApi.status).toBe(401);
    // a trailing slash is not the agent route (the browser rules apply there)
    const slash = await raw(s.port, {
      method: "POST",
      path: `${AGENT_CALL_PATH}/`,
      headers: agentOnly,
      body: JSON.stringify(body),
    });
    expect(slash.status).toBe(401);
    expect(prospectCount(s)).toBe(before);
    // the right credentials: the call runs in serve, created by an agent
    const ok = await post(s, createCall(s, "Accepted Org"));
    expect(ok.status, ok.text).toBe(200);
    const res = ok.json<{ rpc: number; envelope: Item; progress: unknown[] }>();
    expect(res.rpc).toBe(AGENT_RPC);
    expect(res.envelope).toMatchObject({ ok: true, data: { succeeded: 1, failed: 0 } });
    const id = ((res.envelope.data as Item).results as { value: { prospect: { id: number } } }[])[0]?.value.prospect.id;
    const web = (await s.web(`/api/v1/prospects/${id}`)).json<{ prospect: { name: string; createdVia: string } }>();
    expect(web.prospect).toMatchObject({ name: "Accepted Org", createdVia: "agent" });
    expect(s.agentCalls()).toEqual(["prospects_create"]);
  });

  it("T-RTE-03 more than 5 failed attempts per minute → 429 for failures; the right token still works; the window rolls", async () => {
    let t = 5_000_000;
    const { s } = await serve({ now: () => t });
    const wrong = { authorization: `Bearer ${"B".repeat(43)}` };
    for (let i = 0; i < AGENT_FAILURES_PER_MINUTE; i++) expect((await post(s, createCall(s), wrong)).status).toBe(401);
    // the sixth failure in the minute (any kind of failure counts)
    expect((await post(s, createCall(s), wrong)).status).toBe(429);
    const limited = await post(s, createCall(s), { origin: "http://evil.example" });
    expect(limited.status).toBe(429);
    expect(limited.json<{ error: { kind: string } }>().error.kind).toBe("rate_limited");
    // the right token with the right headers is never locked out (A04 F6 parity)
    expect((await post(s, createCall(s, "Still Works"))).status).toBe(200);
    t += 60_001;
    expect((await post(s, createCall(s), wrong)).status).toBe(401);
    // failures are logged without the token or any header value — D074 (review S4): one line per refusal class
    // (`token`, `rate_limited`) and minute, then one summary line per class with what the window suppressed
    const refused = logEvents(s.app.paths.root, "agent.refused");
    expect(refused.map((l) => [l.reason, l.status])).toEqual([
      ["token", 401],
      ["token", 429],
      ["token", 401],
    ]);
    const suppressed = logEvents(s.app.paths.root, "agent.refused.suppressed");
    expect(suppressed.map((l) => [l.class, l.count])).toEqual([
      ["token", 4],
      ["rate_limited", 1],
    ]);
    expect(JSON.stringify([...refused, ...suppressed])).not.toMatch(/B{43}|evil\.example/);
  });

  it("T-RTE-04 the agent token: registered with the redactor, in no response and no log line", async () => {
    const { s } = await serve();
    expect(s.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.app.redactor.redact(`x ${s.token} y`)).toBe("x *** y");
    const { cookie } = await browserSession(s);
    const bodies: string[] = [];
    for (const p of ["/", "/api/v1/session", "/api/v1/config", "/api/v1/prospects", "/api/v1/sources", "/nope"]) {
      bodies.push((await raw(s.port, { path: p, headers: { cookie } })).text);
      bodies.push((await raw(s.port, { path: p })).text);
    }
    bodies.push((await raw(s.port, { path: "/launch?token=wrong" })).text);
    bodies.push((await post(s, createCall(s))).text);
    bodies.push((await post(s, createCall(s), { authorization: "Bearer wrong" })).text);
    bodies.push((await post(s, { ...createCall(s), tool: "prospects_list" })).text);
    bodies.push((await post(s, { ...createCall(s), args: { items: [{ name: s.token }] } })).text);
    for (const b of bodies) expect(b).not.toContain(s.token);
    // the name an agent wrote that equals the token is stored, but answered redacted
    expect(bodies.at(-1)).toContain("***");
    const logs = readdirSync(path.join(s.app.paths.root, "logs"))
      .map((f) => readFileSync(path.join(s.app.paths.root, "logs", f), "utf8"))
      .join("\n");
    expect(logs).toContain('"event":"agent.call"');
    expect(logs).toContain('"event":"agent.refused"');
    expect(logs).not.toContain(s.token);
    expect(logs).not.toMatch(/authorization|Bearer/i);
  });

  it("T-RTE-07 an rpc or version mismatch → config_error naming both versions; nothing runs", async () => {
    const { s } = await serve();
    const before = prospectCount(s);
    const v = await post(s, { ...createCall(s), version: "0.0.1-other" });
    expect(v.status).toBe(422);
    expect(v.json()).toEqual({
      error: expect.objectContaining({
        kind: "config_error",
        message: `customer-finder serve (pid ${process.pid}) runs version ${s.app.version}, this MCP server runs 0.0.1-other — restart one of them`,
      }),
      // D073: a refusal before execution says so
      planSpent: false,
    });
    const r = await post(s, { ...createCall(s), rpc: 2, tool: "anything", args: "a future shape" });
    expect(r.status).toBe(422);
    expect(r.json<{ error: { kind: string; message: string } }>().error).toMatchObject({
      kind: "config_error",
      message: `customer-finder serve (pid ${process.pid}) runs version ${s.app.version} (agent protocol 1), this MCP server runs ${s.app.version} (agent protocol 2) — restart one of them`,
    });
    expect(prospectCount(s)).toBe(before);
    expect(s.agentCalls()).toEqual([]);
  });

  it("the body: routable tools only, consent exactly for egress tools, editor agent; serve re-validates arguments and caps; the route's own body cap (D072)", async () => {
    const { s } = await serve();
    const base = createCall(s);
    const refused = async (body: Item, path0: string) => {
      const r = await post(s, body);
      expect(r.status, JSON.stringify(body).slice(0, 120)).toBe(422);
      const e = r.json<{ error: { kind: string; fields?: { path: string }[] } }>().error;
      expect(e.kind).toBe("validation");
      expect(e.fields?.[0]?.path).toBe(path0);
    };
    // reads stay in the MCP process (D069): even plan and app_status are refused
    for (const tool of ["prospects_list", "plan", "app_status", "secret_set", "nope"]) {
      await refused({ ...base, tool, args: {} }, "tool");
    }
    await refused({ ...base, tool: "geocode", args: {} }, "consent");
    await refused({ ...base, waitMs: 10 }, "waitMs");
    await refused({ ...base, editor: "manual" }, "editor");
    await refused({ ...base, extra: 1 }, "");
    expect(s.agentCalls()).toEqual([]);
    // serve validates the tool arguments and the batch cap again: tool errors in the envelope
    const bad = (await post(s, { ...base, args: { items: [] } })).json<{ envelope: Item }>().envelope;
    expect(bad).toMatchObject({ ok: false, error: { kind: "validation", exitCode: 2 } });
    const over = await post(s, { ...base, args: { items: Array.from({ length: 51 }, (_, i) => ({ name: `O${i}` })) } });
    expect(over.json<{ envelope: Item }>().envelope).toMatchObject({
      ok: false,
      error: { kind: "validation", fields: [{ path: "items" }] },
    });
    // D072 (review S3): not the browser routes' 1 MiB — a 1.1 MB body reaches the tool, whose schema refuses the name
    // (agent-route-review.test.ts: the agent cap's own 413)
    const big = await post(s, { ...base, args: { items: [{ name: "x".repeat(1_100_000) }] } });
    expect(big.status).toBe(200);
    expect(big.json<{ envelope: Item }>().envelope).toMatchObject({
      ok: false,
      error: { kind: "validation", fields: [{ path: "items.0.name" }] },
    });
  });

  it("egress: serve recomputes the plan on its own config — a forged fingerprint or a stale plan is conflict, nothing sent", async () => {
    // the MCP harness's spy agent records every dispatch serve's adapters attempt
    const h = new McpHarness();
    live.push(() => h.dispose());
    const s = await startServe(h.dir, h.hooks);
    live.push(() => s.close());
    stubNominatim(h.agent);
    const input = { action: "geocode" as const, text: "Emporia, KS" };
    const c = computePlan(s.app, input, "allow");
    const plan = { ...c.plan, planToken: null, expiresAt: null };
    const egressCall = (consent: Item) => ({
      rpc: AGENT_RPC,
      version: s.app.version,
      tool: "geocode",
      args: {},
      editor: "agent",
      waitMs: 0,
      consent,
    });
    const before = h.agent.attempts.length;
    const forged = (await post(s, egressCall({ request: input, plan, planFingerprint: '{"forged":true}' }))).json<{
      envelope: Item;
      planSpent: boolean;
    }>();
    expect(forged.envelope).toMatchObject({
      ok: false,
      error: {
        kind: "conflict",
        message: expect.stringMatching(/^The plan changed — plan again .*Nothing was sent\.$/),
      },
    });
    expect(forged.planSpent).toBe(true);
    // the plan the human saw named another host than serve's config now does
    const elsewhere = {
      ...plan,
      destinations: plan.destinations.map((d) => ({ ...d, host: "other.example" })),
    };
    const stale = (
      await post(s, egressCall({ request: input, plan: elsewhere, planFingerprint: c.fingerprint }))
    ).json<{ envelope: Item }>();
    expect(stale.envelope).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(h.agent.attempts.length).toBe(before);
    // positive control: the honest consent runs exactly the planned request, in serve
    const good = (
      await post(s, { ...egressCall({ request: input, plan, planFingerprint: c.fingerprint }), waitMs: 30_000 })
    ).json<{ envelope: Item; operation: Item; planSpent: boolean }>();
    expect(good.envelope).toMatchObject({ ok: true, data: { kind: "geocode", status: "succeeded" } });
    expect(good.operation).toMatchObject({ kind: "geocode", status: "succeeded", started: true });
    expect(good.planSpent).toBe(true);
    expect(s.app.ops.get(good.operation.operationId as string)).not.toBeNull();
    expect(h.agent.attempts.filter((a) => a.includes("/search?"))).toHaveLength(1);
    // a consent for another tool is refused at the door
    const other = await post(s, {
      ...egressCall({ request: input, plan, planFingerprint: c.fingerprint }),
      tool: "discover",
    });
    expect(other.status).toBe(422);
  });
});

describe("A06 MS22b T-RTE-09 start-up wait (unit, injected timing)", () => {
  const busy = (mode: string, pid = 4242) =>
    new ServiceError("operation_busy", `held by ${mode}`, { details: { pid, mode } });

  function clock() {
    let t = 0;
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    };
    return { now: () => t, sleep, sleeps };
  }

  it("an mcp holder is waited for: one line, retries every 250 ms, then it starts", async () => {
    const c = clock();
    const lines: string[] = [];
    let n = 0;
    const app = await openWithStartupWait(
      async () => {
        if (++n <= 3) throw busy("mcp");
        return "app";
      },
      { now: c.now, sleep: c.sleep, write: (l) => lines.push(l) },
    );
    expect(app).toBe("app");
    expect(lines).toEqual([waitingLine("mcp", 4242)]);
    expect(lines[0]).toBe("waiting for customer-finder mcp (pid 4242) to finish…\n");
    expect(c.sleeps).toEqual([STARTUP_RETRY_MS, STARTUP_RETRY_MS, STARTUP_RETRY_MS]);
  });

  it("a cli holder that stays: busy after 10 s, one line", async () => {
    const c = clock();
    const lines: string[] = [];
    let n = 0;
    await expect(
      openWithStartupWait(
        async () => {
          n++;
          throw busy("cli", 7);
        },
        { now: c.now, sleep: c.sleep, write: (l) => lines.push(l) },
      ),
    ).rejects.toMatchObject({ kind: "operation_busy", details: { mode: "cli", pid: 7 } });
    expect(lines).toEqual(["waiting for customer-finder cli (pid 7) to finish…\n"]);
    expect(c.now()).toBe(STARTUP_WAIT_MS);
    expect(n).toBe(STARTUP_WAIT_MS / STARTUP_RETRY_MS + 1);
  });

  it("a serve holder (or another error) is never waited for", async () => {
    for (const e of [busy("serve"), busy("unknown"), new ServiceError("config_error", "bad")]) {
      const c = clock();
      const lines: string[] = [];
      await expect(
        openWithStartupWait(
          async () => {
            throw e;
          },
          { now: c.now, sleep: c.sleep, write: (l) => lines.push(l) },
        ),
      ).rejects.toBe(e);
      expect(lines).toEqual([]);
      expect(c.sleeps).toEqual([]);
    }
  });
});
