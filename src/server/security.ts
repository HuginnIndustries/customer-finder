// spec-M34 server/security — the port-H3 middleware that runs before every route (spec-R151…R156): Host allowlist
// (DNS-rebinding defence) on every route incl. /launch and static files; no CORS (`OPTIONS` → 403, never an
// `Access-Control-*` header); security headers on every response, CSP on HTML, `no-store` on the API; session cookie
// on the API and `/`; for state-changing requests the CSRF token, `Origin` and `Sec-Fetch-Site` checks and JSON-only
// bodies (the CSV upload route is the sole exception, spec-R156).
// A06 §3.2 (D065): the agent route (`POST /api/v1/agent/call` and, D071, `POST /api/v1/agent/hello`,
// server/routes/agent) is an exact-path branch after the Host and OPTIONS checks: its own gate (bearer agent token —
// not on the hello —, custom header, no Origin / Cookie / Sec-Fetch-*, JSON) runs instead of the session / CSRF
// checks, which never apply to it — and the agent token authenticates nothing else, since every other path only knows
// the session cookie. D071: the answer of an authenticated call is signed with the agent token before it leaves. PR #3
// review P3-4 (D080): every agent-route answer but a 200 carries `Connection: close`, so a refused body is never read.
import type { Context, MiddlewareHandler } from "hono";
import { parseCookies, SESSION_COOKIE, type Session, type SessionStore } from "./session.js";

export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export const CSV_UPLOAD_PATH = "/api/v1/imports/csv";

export type Env = { Variables: { session: Session | null } };

export function errorBody(kind: string, message: string, extra: Record<string, unknown> = {}) {
  return { error: { kind, message, ...extra } };
}

/** The ports this server answers on (`127.0.0.1:<port>` and `localhost:<port>` only). */
export function allowedHosts(port: number): Set<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}

const isApi = (path: string) => path === "/api" || path.startsWith("/api/");
const STATE_CHANGING = (m: string) => m !== "GET" && m !== "HEAD";

/** A06 §3.2: the agent route's gate (server/routes/agent), run on its exact paths instead of the browser checks. */
export interface AgentGate {
  /** The exact paths of the agent route (`/api/v1/agent/call`, `/api/v1/agent/hello`, D071). */
  readonly paths: readonly string[];
  /** Null when the request may reach the route, else the refusal. */
  check(c: Context): Response | null;
  /** D071: signs the answer of an authenticated call (`X-Customer-Finder-Signature`); a no-op for anything else. */
  seal(c: Context): Promise<void>;
}

export function securityMiddleware(opts: {
  port: () => number;
  sessions: SessionStore;
  agent?: AgentGate;
}): MiddlewareHandler<Env> {
  return async (c, next) => {
    const path = c.req.path;
    const deny = (status: 401 | 403 | 415, kind: string, message: string) =>
      isApi(path) ? c.json(errorBody(kind, message), status) : c.text(message, status);
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (!allowedHosts(opts.port()).has(host)) {
      await respond(c, () => c.text("Forbidden host", 403));
      return;
    }
    if (c.req.method === "OPTIONS") {
      await respond(c, () => deny(403, "forbidden", "Cross-origin requests are not allowed"));
      return;
    }
    // A06 §3.2: the agent route — never the session / CSRF path; its gate decides
    if (opts.agent?.paths.includes(path)) {
      c.set("session", null);
      const refusal = opts.agent.check(c);
      if (refusal) c.res = refusal;
      else await next();
      // D071: the answer of an authenticated call is signed (its refusals and server errors included)
      await opts.agent.seal(c);
      decorate(c);
      // P3-4: every answer but a 200 closes the connection — a refused body is never read further (the hello's 200
      // keeps it: the call follows on the same connection, D071)
      if (c.res.status !== 200) c.res.headers.set("Connection", "close");
      return;
    }
    const session = opts.sessions.get(parseCookies(c.req.header("cookie"))[SESSION_COOKIE]);
    c.set("session", session);
    if (isApi(path) || path === "/") {
      if (!session) {
        await respond(c, () =>
          path === "/"
            ? c.html(LAUNCH_PAGE, 401)
            : c.json(errorBody("unauthorized", "Open the launch link printed in your terminal"), 401),
        );
        return;
      }
    }
    if (STATE_CHANGING(c.req.method)) {
      if (!session) {
        await respond(c, () => deny(401, "unauthorized", "Open the launch link printed in your terminal"));
        return;
      }
      if (!opts.sessions.csrfMatches(session, c.req.header("x-csrf-token"))) {
        await respond(c, () => deny(403, "forbidden", "Missing or wrong X-CSRF-Token"));
        return;
      }
      const origin = c.req.header("origin");
      if (origin !== undefined && origin !== `http://${host}`) {
        await respond(c, () => deny(403, "forbidden", "Cross-origin request refused"));
        return;
      }
      const site = c.req.header("sec-fetch-site");
      if (site !== undefined && site !== "same-origin" && site !== "none") {
        await respond(c, () => deny(403, "forbidden", "Cross-site request refused"));
        return;
      }
      if (hasBody(c)) {
        const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        const csvRoute = c.req.method === "POST" && path === CSV_UPLOAD_PATH;
        const ok = csvRoute ? type === "text/csv" || type === "application/octet-stream" : type === "application/json";
        if (!ok) {
          await respond(c, () =>
            deny(415, "unsupported_media_type", csvRoute ? "Upload a CSV file (text/csv)" : "Send application/json"),
          );
          return;
        }
      }
    }
    await next();
    decorate(c);
  };
}

/** A body is present when it has a length > 0 or is chunked. */
export function hasBody(c: Context): boolean {
  const len = c.req.header("content-length");
  if (len !== undefined) return Number(len) > 0;
  return c.req.header("transfer-encoding") !== undefined;
}

async function respond(c: Context, make: () => Response | Promise<Response>): Promise<void> {
  c.res = await make();
  decorate(c);
}

/** Security headers on every response (spec-R155); CSP on HTML; `no-store` on the API; no CORS header ever. */
export function decorate(c: Context): void {
  const h = c.res.headers;
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Frame-Options", "DENY");
  if ((h.get("content-type") ?? "").startsWith("text/html")) h.set("Content-Security-Policy", CSP);
  if (isApi(c.req.path)) h.set("Cache-Control", "no-store");
  for (const k of [...h.keys()]) if (k.toLowerCase().startsWith("access-control-")) h.delete(k);
}

export const LAUNCH_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>customer-finder</title></head>
<body><h1>customer-finder</h1><p>Open the launch link printed in your terminal (or run <code>customer-finder open</code>).</p></body></html>
`;
