// spec-M34 server/app — the Hono application: the port-H3 security middleware first (security.ts), `/launch`, the UI
// shell, the JSON API routes (A01 included) and the error envelope of spec-R157 (`{"error":{kind,message,fields?,
// operationId?}}`, redacted, never a stack trace). A06: the agent route (routes/agent) when an `agent` endpoint is
// given (its gate runs in the security middleware).
import { Hono } from "hono";
import type { App } from "../app/container.js";
import { isServiceError } from "../domain/model/index.js";
import { HttpError } from "./body.js";
import { type AgentEndpoint, agentRoutes } from "./routes/agent.js";
import { catalogueRoutes } from "./routes/catalogue.js";
import type { RouteDeps } from "./routes/common.js";
import { discoveryRoutes } from "./routes/discovery.js";
import { operationRoutes } from "./routes/operations.js";
import { pipelineRoutes } from "./routes/pipeline.js";
import { settingsRoutes } from "./routes/settings.js";
import { sourcesRoutes } from "./routes/sources.js";
import { decorate, type Env, errorBody, securityMiddleware } from "./security.js";
import { SESSION_COOKIE, type SessionStore } from "./session.js";
import { asset, indexHtml } from "./static.js";
import { UploadRegistry } from "./uploads.js";

export interface HttpAppOptions {
  app: App;
  sessions: SessionStore;
  port: () => number;
  webRoot: string;
  heartbeatMs?: number;
  /** The upload registry (default: a new one over `imports/`). */
  uploads?: UploadRegistry;
  /** A06: the agent route (`POST /api/v1/agent/call`) and its gate. */
  agent?: AgentEndpoint;
}

export function createHttpApp(o: HttpAppOptions): Hono<Env> {
  const { app, sessions } = o;
  const h = new Hono<Env>();
  h.use("*", securityMiddleware({ port: o.port, sessions, ...(o.agent ? { agent: o.agent } : {}) }));

  h.get("/launch", (c) => {
    const r = sessions.launch(c.req.query("token"));
    if (r.kind === "limited") return c.text("Too many attempts — wait a minute", 429);
    if (r.kind === "rejected") return c.text("Invalid launch link — use the link printed in your terminal", 403);
    c.header("Set-Cookie", `${SESSION_COOKIE}=${r.session.id}; HttpOnly; SameSite=Strict; Path=/`);
    c.header("Location", "/");
    return c.body(null, 303);
  });
  h.get("/", (c) => c.html(indexHtml(o.webRoot)));
  h.get("/assets/*", (c) => {
    const a = asset(o.webRoot, c.req.path.slice("/assets/".length));
    if (!a) return c.text("Not found", 404);
    return c.body(a.body as unknown as ArrayBuffer, 200, { "Content-Type": a.type });
  });

  const deps: RouteDeps = { app, sessions, uploads: o.uploads ?? new UploadRegistry({ dir: app.paths.imports }) };
  settingsRoutes(h, deps);
  catalogueRoutes(h, deps);
  sourcesRoutes(h, deps);
  discoveryRoutes(h, deps);
  pipelineRoutes(h, deps);
  operationRoutes(h, deps, o.heartbeatMs);
  if (o.agent) agentRoutes(h, o.agent);

  h.notFound((c) =>
    c.req.path.startsWith("/api/") ? c.json(errorBody("not_found", "Not found"), 404) : c.text("Not found", 404),
  );
  h.onError((err, c) => {
    const clean = (s: string) => app.redactor.redact(s);
    let res: Response;
    if (err instanceof HttpError) {
      res = c.json(
        errorBody(err.kind, clean(err.message), err.fields ? { fields: err.fields } : {}),
        err.status as 404,
      );
    } else if (isServiceError(err)) {
      const extra: Record<string, unknown> = {};
      if (err.fields) extra.fields = err.fields.map((f) => ({ path: f.path, message: clean(f.message) }));
      if (err.details) extra.details = JSON.parse(clean(JSON.stringify(err.details))) as unknown;
      const existingId = (err.details as { existingId?: unknown } | undefined)?.existingId;
      const body = {
        ...errorBody(err.kind, clean(err.message), extra),
        ...(existingId !== undefined ? { existingId } : {}),
      };
      res = c.json(body, err.httpStatus as 422);
    } else {
      const message = clean(err instanceof Error ? err.message : String(err));
      app.logger.error("server.unhandled", { path: c.req.path, message });
      res = c.json(errorBody("internal", message || "Internal error"), 500);
    }
    c.res = res;
    decorate(c);
    return c.res;
  });
  return h;
}
