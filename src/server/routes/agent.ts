// A06 D064 / D065 server/routes/agent — the agent RPC route `POST /api/v1/agent/call` on serve's 127.0.0.1 listener:
// the MCP process forwards write and egress tool calls here while serve holds the instance lock, and serve runs them
// on its App through the same tool core (agent/rpc-host). The ONLY server file that imports agent/ (T-ARCH-01).
// - **Token** (§3.1): a 256-bit random agent token per launch (`mintAgentToken`), separate from the browser launch
//   token; main.ts writes it into `server.json` (0600) as `agent.token`; registered with the App's redactor; never
//   logged and never returned by any route.
// - **Gate** (§3.2; security.ts runs it as an exact-path branch before the browser session / CSRF checks, which
//   never apply here — and this token is accepted nowhere else): POST only; no `Origin`, no `Cookie`, no
//   `Sec-Fetch-*` header (a browser always sends Origin on a POST); `X-Customer-Finder-Agent: 1`;
//   `Authorization: Bearer <agent token>` compared in constant time (both sides hashed to equal length); then
//   `Content-Type: application/json`. The Host allowlist, `OPTIONS` → 403 and the 1 MiB body cap stay (§3.2).
// - **Failed attempts** (§3.3): more than 5 failures in a rolling minute → 429 for further failures (the right token
//   with the right headers always works, A04 F6 parity — any local page can send failing requests); failures are
//   logged (`agent.refused`: the reason and status only — never the presented token or a header value).
// - **Body**: the handshake (`rpc`, `version` → `config_error` naming both on a mismatch, nothing runs), then the
//   strict call schema (422), then the host; tool outcomes are the A05 envelope inside a 200 answer.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { AGENT_CALL_PATH, AGENT_HEADER, AGENT_RPC, AgentCallSchema } from "../../agent/rpc.js";
import { AgentRpcHost } from "../../agent/rpc-host.js";
import type { App } from "../../app/container.js";
import { HttpError, readJson } from "../body.js";
import { type AgentGate, errorBody } from "../security.js";
import type { Api } from "./common.js";

export { AGENT_CALL_PATH, AGENT_RPC };

/** §3.3: failed agent-route attempts per rolling minute before further failures get 429. */
export const AGENT_FAILURES_PER_MINUTE = 5;

/** A fresh agent token (§3.1): 256 bits from the CSPRNG, base64url (43 characters). */
export function mintAgentToken(): string {
  return randomBytes(32).toString("base64url");
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
const BEARER = /^Bearer ([A-Za-z0-9_-]{1,512})$/i;
const BROWSER_HEADERS = ["origin", "cookie", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"] as const;

export interface AgentEndpointOptions {
  app: App;
  /** The per-launch agent token (`mintAgentToken`). */
  token: string;
  /** Clock of the failure window, the per-token limits and the operation table (ms; default `Date.now`). */
  now?: () => number;
  /** The app version serve answers for (default `app.version`; tests simulate a version skew with it). */
  version?: string;
}

/** The agent route: its gate (security.ts runs it) and the host that executes calls. */
export class AgentEndpoint implements AgentGate {
  readonly path = AGENT_CALL_PATH;
  readonly host: AgentRpcHost;
  readonly #app: App;
  readonly #token: Buffer;
  readonly #failures: number[] = [];
  readonly #now: () => number;

  constructor(o: AgentEndpointOptions) {
    this.#app = o.app;
    this.#token = digest(o.token);
    this.#now = o.now ?? Date.now;
    this.host = new AgentRpcHost({
      app: o.app,
      now: this.#now,
      ...(o.version !== undefined ? { version: o.version } : {}),
    });
  }

  /** §3.2 / §3.3: null when the request may reach the route, else the refusal (401 / 403 / 415 / 429). */
  check(c: Context): Response | null {
    const refuse = (status: 401 | 403, kind: string, message: string, reason: string): Response => {
      const now = this.#now();
      while (this.#failures.length > 0 && now - (this.#failures[0] as number) > 60_000) this.#failures.shift();
      const limited = this.#failures.length >= AGENT_FAILURES_PER_MINUTE;
      if (!limited) this.#failures.push(now);
      // never the presented token or any header value
      this.#app.logger.warn("agent.refused", { reason, status: limited ? 429 : status });
      return limited
        ? c.json(errorBody("rate_limited", "Too many failed agent calls — wait a minute"), 429)
        : c.json(errorBody(kind, message), status);
    };
    if (c.req.method !== "POST") return refuse(403, "forbidden", "The agent route takes POST only", "method");
    for (const h of BROWSER_HEADERS) {
      if (c.req.header(h) !== undefined) {
        return refuse(403, "forbidden", "Browser requests are not accepted on the agent route", h);
      }
    }
    if (c.req.header(AGENT_HEADER) !== "1") {
      return refuse(403, "forbidden", "Missing X-Customer-Finder-Agent: 1", "agent-header");
    }
    const m = BEARER.exec(c.req.header("authorization") ?? "");
    if (!m || !timingSafeEqual(digest(m[1] as string), this.#token)) {
      return refuse(401, "unauthorized", "Missing or wrong agent token", "token");
    }
    const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (type !== "application/json") {
      return c.json(errorBody("unsupported_media_type", "Send application/json"), 415);
    }
    return null;
  }
}

/** `POST /api/v1/agent/call` (the gate ran in the security middleware). */
export function agentRoutes(api: Api, endpoint: AgentEndpoint): void {
  api.post(AGENT_CALL_PATH, async (c) => {
    // the 1 MiB cap (413) and JSON parsing (422) of every JSON body
    const raw = await readJson(c, z.unknown());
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
    // the request's signal aborts when the MCP process goes away: the call is cancelled like a cancelled MCP call
    return c.json(await endpoint.host.call(parsed.data, c.req.raw.signal));
  });
}
