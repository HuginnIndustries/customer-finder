// A06 D064 / D065 / D071 server/routes/agent — the agent RPC route on serve's 127.0.0.1 listener:
// `POST /api/v1/agent/call` (the MCP process forwards write and egress tool calls here while serve holds the instance
// lock, and serve runs them on its App through the same tool core, agent/rpc-host) and `POST /api/v1/agent/hello`
// (D071: serve proves it holds the agent token before the MCP process sends anything else). The ONLY server file that
// imports agent/ (T-ARCH-01).
// - **Token** (§3.1): a 256-bit random agent token per launch (`mintAgentToken`), separate from the browser launch
//   token; main.ts writes it into `server.json` (0600) as `agent.token`; registered with the App's redactor; never
//   logged and never returned by any route.
// - **Gate** (§3.2; security.ts runs it as an exact-path branch before the browser session / CSRF checks, which
//   never apply here — and this token is accepted nowhere else): POST only; no `Origin`, no `Cookie`, no
//   `Sec-Fetch-*` header (a browser always sends Origin on a POST); `X-Customer-Finder-Agent: 1`; on the call path
//   `Authorization: Bearer <agent token>` compared in constant time (both sides hashed to equal length) and a nonce in
//   `X-Customer-Finder-Nonce`; then `Content-Type: application/json`. The Host allowlist and `OPTIONS` → 403 stay
//   (§3.2). The hello takes no token (it carries none, D071) but every other check.
// - **Hello** (D071): `{rpc, nonce}` → `{rpc, pid, port, version, proof}`, the proof an HMAC of the nonce, serve's pid
//   and port under the agent token (agent/rpc `helloProof`); a malformed hello counts as a failed attempt.
// - **Signature** (D071): the answer of every call that passed the bearer check — 200, refusal or server error — is
//   signed over the call's nonce and the body's SHA-256 (`X-Customer-Finder-Signature`, `seal`).
// - **Failed attempts** (§3.3): more than 5 failures in a rolling minute → 429 for further failures (the right token
//   with the right headers always works, A04 F6 parity — any local page can send failing requests). D074 (review
//   S4): at most one `agent.refused` line per refusal class per minute (the reason and status only — never the
//   presented token or a header value); what a window suppressed is one `agent.refused.suppressed` line with the count.
// - **Body**: capped at AGENT_BODY_LIMIT (derived from the argument caps, D072 — the browser routes keep 1 MiB); the
//   handshake (`rpc`, `version` → `config_error` naming both on a mismatch, nothing runs), then the strict call schema
//   (422) and the routing rules; every such refusal says `planSpent: false` (D073). Tool outcomes are the A05
//   envelope inside a 200 answer.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import {
  AGENT_BODY_LIMIT,
  AGENT_CALL_PATH,
  AGENT_HEADER,
  AGENT_HELLO_PATH,
  AGENT_RPC,
  type AgentCall,
  AgentCallSchema,
  type AgentHelloResponse,
  AgentHelloSchema,
  HELLO_BODY_LIMIT,
  helloProof,
  NONCE_HEADER,
  NONCE_PATTERN,
  responseSignature,
  SIGNATURE_HEADER,
} from "../../agent/rpc.js";
import { AgentRpcHost } from "../../agent/rpc-host.js";
import type { App } from "../../app/container.js";
import { isServiceError } from "../../domain/model/index.js";
import type { Logger } from "../../ports/logger.js";
import { HttpError, readJson } from "../body.js";
import { type AgentGate, errorBody } from "../security.js";
import type { Api } from "./common.js";

export { AGENT_CALL_PATH, AGENT_HELLO_PATH, AGENT_RPC };

/** §3.3: failed agent-route attempts per rolling minute before further failures get 429. */
export const AGENT_FAILURES_PER_MINUTE = 5;
/** D074: the window of the refusal log (one line per refusal class per window). */
export const REFUSAL_LOG_WINDOW_MS = 60_000;

/** A fresh agent token (§3.1): 256 bits from the CSPRNG, base64url (43 characters). */
export function mintAgentToken(): string {
  return randomBytes(32).toString("base64url");
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
const BEARER = /^Bearer ([A-Za-z0-9_-]{1,512})$/i;
const BROWSER_HEADERS = ["origin", "cookie", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"] as const;

/**
 * D074 (review S4): the `agent.refused` lines, rate-limited — a page that found the port could otherwise rotate the
 * whole log away. Per refusal class (the gate's reason; `rate_limited` for the 429s) at most one line per window; the
 * refusals a window suppressed become one `agent.refused.suppressed {class, count}` line, written at the next refusal
 * after the window (of any class) or when serve stops. The classes are a fixed set, so the table stays small.
 */
export class RefusalLog {
  readonly #windows = new Map<string, { since: number; suppressed: number }>();

  constructor(
    readonly logger: Logger,
    readonly now: () => number,
  ) {}

  record(cls: string, fields: { reason: string; status: number }): void {
    const now = this.now();
    this.#sweep(now);
    const w = this.#windows.get(cls);
    if (w) {
      w.suppressed++;
      return;
    }
    this.logger.warn("agent.refused", fields);
    this.#windows.set(cls, { since: now, suppressed: 0 });
  }

  /** Writes the summaries of every window (serve stopping). */
  flush(): void {
    this.#sweep(Number.POSITIVE_INFINITY);
  }

  #sweep(now: number): void {
    for (const [cls, w] of [...this.#windows]) {
      if (now - w.since < REFUSAL_LOG_WINDOW_MS) continue;
      if (w.suppressed > 0) this.logger.warn("agent.refused.suppressed", { class: cls, count: w.suppressed });
      this.#windows.delete(cls);
    }
  }
}

export interface AgentEndpointOptions {
  app: App;
  /** The per-launch agent token (`mintAgentToken`). */
  token: string;
  /** The listener's port (the hello answer names it, D071). */
  port: () => number;
  /** Clock of the failure window, the refusal log, the per-token limits and the operation table (ms; default `Date.now`). */
  now?: () => number;
  /** The app version serve answers for (default `app.version`; tests simulate a version skew with it). */
  version?: string;
  /** The pid serve answers for (default this process; tests simulate a serve of another pid). */
  pid?: number;
}

/** The agent route: its gate (security.ts runs it) and the host that executes calls. */
export class AgentEndpoint implements AgentGate {
  readonly paths: readonly string[] = [AGENT_CALL_PATH, AGENT_HELLO_PATH];
  readonly host: AgentRpcHost;
  readonly refusals: RefusalLog;
  readonly #app: App;
  readonly #token: string;
  readonly #digest: Buffer;
  readonly #failures: number[] = [];
  readonly #now: () => number;
  readonly #port: () => number;
  /** D071: the nonce of each authenticated call, until its answer is sealed. */
  readonly #nonces = new WeakMap<Request, string>();

  constructor(o: AgentEndpointOptions) {
    this.#app = o.app;
    this.#token = o.token;
    this.#digest = digest(o.token);
    this.#now = o.now ?? Date.now;
    this.#port = o.port;
    this.refusals = new RefusalLog(o.app.logger, this.#now);
    this.host = new AgentRpcHost({
      app: o.app,
      now: this.#now,
      ...(o.version !== undefined ? { version: o.version } : {}),
      ...(o.pid !== undefined ? { pid: o.pid } : {}),
    });
  }

  /** A failed attempt (§3.3): counted, logged at most once per class and window (D074), 429 past the limit. */
  #refuse(c: Context, status: 401 | 403 | 415 | 422, kind: string, message: string, reason: string): Response {
    const now = this.#now();
    while (this.#failures.length > 0 && now - (this.#failures[0] as number) > 60_000) this.#failures.shift();
    const limited = this.#failures.length >= AGENT_FAILURES_PER_MINUTE;
    if (!limited) this.#failures.push(now);
    // never the presented token or any header value
    this.refusals.record(limited ? "rate_limited" : reason, { reason, status: limited ? 429 : status });
    return limited
      ? c.json(errorBody("rate_limited", "Too many failed agent calls — wait a minute"), 429)
      : c.json(errorBody(kind, message), status);
  }

  /** §3.2 / §3.3: null when the request may reach the route, else the refusal (400 / 401 / 403 / 415 / 429). */
  check(c: Context): Response | null {
    const hello = c.req.path === AGENT_HELLO_PATH;
    if (c.req.method !== "POST") return this.#refuse(c, 403, "forbidden", "The agent route takes POST only", "method");
    for (const h of BROWSER_HEADERS) {
      if (c.req.header(h) !== undefined) {
        return this.#refuse(c, 403, "forbidden", "Browser requests are not accepted on the agent route", h);
      }
    }
    if (c.req.header(AGENT_HEADER) !== "1") {
      return this.#refuse(c, 403, "forbidden", "Missing X-Customer-Finder-Agent: 1", "agent-header");
    }
    const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    // D071: the hello carries no token; anything malformed about it is a failed attempt
    if (hello) {
      return type === "application/json"
        ? null
        : this.#refuse(c, 415, "unsupported_media_type", "Send application/json", "hello-content-type");
    }
    const m = BEARER.exec(c.req.header("authorization") ?? "");
    if (!m || !timingSafeEqual(digest(m[1] as string), this.#digest)) {
      return this.#refuse(c, 401, "unauthorized", "Missing or wrong agent token", "token");
    }
    const nonce = c.req.header(NONCE_HEADER) ?? "";
    if (!NONCE_PATTERN.test(nonce)) {
      return c.json(
        { ...errorBody("validation", "Missing or malformed X-Customer-Finder-Nonce"), planSpent: false },
        400,
      );
    }
    // authenticated from here: every answer is signed over this nonce (seal)
    this.#nonces.set(c.req.raw, nonce);
    if (type !== "application/json") {
      return c.json({ ...errorBody("unsupported_media_type", "Send application/json"), planSpent: false }, 415);
    }
    return null;
  }

  /** D071: `X-Customer-Finder-Signature` on the answer of an authenticated call (no-op for anything else). */
  async seal(c: Context): Promise<void> {
    const nonce = this.#nonces.get(c.req.raw);
    if (nonce === undefined) return;
    this.#nonces.delete(c.req.raw);
    const body = new Uint8Array(await c.res.arrayBuffer());
    const headers = new Headers(c.res.headers);
    headers.set(SIGNATURE_HEADER, responseSignature(this.#token, nonce, body));
    c.res = new Response(body, { status: c.res.status, headers });
  }

  /** D071: the hello answer for `nonce` — proof of the token, bound to serve's pid and port. */
  hello(nonce: string): AgentHelloResponse {
    const pid = this.host.pid;
    const port = this.#port();
    return { rpc: AGENT_RPC, pid, port, version: this.host.version, proof: helloProof(this.#token, nonce, pid, port) };
  }

  /** D071: a malformed hello body — a failed attempt like any other. */
  malformedHello(c: Context): Response {
    return this.#refuse(c, 422, "validation", "An agent hello is {rpc, nonce}", "hello");
  }

  /**
   * D073: a refusal of the call before anything ran (body cap, JSON, handshake, schema, routing rules) — the standard
   * error body plus `planSpent: false`. Anything else is rethrown (the 5xx path: whether a plan was used is unknown).
   */
  refusal(c: Context, e: unknown): Response {
    const clean = (s: string) => this.#app.redactor.redact(s);
    if (e instanceof HttpError) {
      const extra = e.fields ? { fields: e.fields } : {};
      return c.json({ ...errorBody(e.kind, clean(e.message), extra), planSpent: false }, e.status as 422);
    }
    if (isServiceError(e)) {
      const extra: Record<string, unknown> = {};
      if (e.fields) extra.fields = e.fields.map((f) => ({ path: f.path, message: clean(f.message) }));
      if (e.details) extra.details = JSON.parse(clean(JSON.stringify(e.details))) as unknown;
      return c.json({ ...errorBody(e.kind, clean(e.message), extra), planSpent: false }, e.httpStatus as 422);
    }
    throw e;
  }
}

/** `POST /api/v1/agent/hello` and `POST /api/v1/agent/call` (the gate ran in the security middleware). */
export function agentRoutes(api: Api, endpoint: AgentEndpoint): void {
  api.post(AGENT_HELLO_PATH, async (c) => {
    let nonce: string;
    try {
      nonce = (await readJson(c, AgentHelloSchema, HELLO_BODY_LIMIT)).nonce;
    } catch {
      return endpoint.malformedHello(c);
    }
    return c.json(endpoint.hello(nonce));
  });
  api.post(AGENT_CALL_PATH, async (c) => {
    let call: AgentCall;
    try {
      // D072: the agent route's own cap (413), derived from the argument caps; JSON parsing (422)
      const raw = await readJson(c, z.unknown(), AGENT_BODY_LIMIT);
      // §3.4: protocol and app version first — a mismatch runs nothing
      endpoint.host.handshake(raw);
      const parsed = AgentCallSchema.safeParse(raw);
      if (!parsed.success) {
        throw new HttpError(
          422,
          "validation",
          "Invalid agent call",
          parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
        );
      }
      endpoint.host.admit(parsed.data);
      call = parsed.data;
    } catch (e) {
      return endpoint.refusal(c, e);
    }
    // the request's signal aborts when the MCP process goes away: the call is cancelled like a cancelled MCP call
    return c.json(await endpoint.host.call(call, c.req.raw.signal));
  });
}
