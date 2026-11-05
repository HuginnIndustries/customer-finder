// spec-M34 server — starts the HTTP server on 127.0.0.1 only (spec-R150; there is no host option), with a fresh
// launch token and session table per start (spec-R152), and stops it (open connections and SSE streams are closed).
// A06 §3.1 (D065): each start also mints the agent route's own 256-bit token (routes/agent), registers it with the
// App's redactor and hands it to the caller (main.ts writes it into `server.json`); no route ever returns it.
// D071: the agent route's hello names this listener's port.
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { App } from "../app/container.js";
import { createHttpApp } from "./app.js";
import { AgentEndpoint, mintAgentToken } from "./routes/agent.js";
import { SessionStore } from "./session.js";
import { DEFAULT_WEB_ROOT } from "./static.js";
import { UPLOAD_PRUNE_INTERVAL_MS, UploadRegistry } from "./uploads.js";

export interface RunningServer {
  port: number;
  origin: string;
  launchUrl: string;
  address: AddressInfo;
  /** A06 §3.1: the agent route's bearer token of this start (for `server.json` only). */
  agentToken: string;
  /** A06: the agent route (its host: operations, per-token limits). */
  agent: AgentEndpoint;
  close(): Promise<void>;
}

export async function startServer(
  app: App,
  opts: {
    port?: number;
    webRoot?: string;
    heartbeatMs?: number;
    now?: () => number;
    /** Tests only: the app version the agent route answers for (a simulated version skew, T-RTE-07). */
    agentVersion?: string;
    /** Tests only: the pid the agent route answers for (an in-process serve posing as another process, D071). */
    agentPid?: number;
    /** Tests only: the agent route's body idle timeout / overall deadline in ms (R3-3; defaults 10 s / 60 s). */
    agentBodyIdleMs?: number;
    agentBodyTotalMs?: number;
  } = {},
): Promise<RunningServer> {
  // A06 §3.1: the agent token — per start, redacted everywhere this App writes or answers
  const agentToken = mintAgentToken();
  app.redactor.register(agentToken);
  let port = 0;
  const agent = new AgentEndpoint({
    app,
    token: agentToken,
    // D071: the hello answer names the port this listener got
    port: () => port,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.agentVersion !== undefined ? { version: opts.agentVersion } : {}),
    ...(opts.agentPid !== undefined ? { pid: opts.agentPid } : {}),
    ...(opts.agentBodyIdleMs !== undefined ? { bodyIdleMs: opts.agentBodyIdleMs } : {}),
    ...(opts.agentBodyTotalMs !== undefined ? { bodyTotalMs: opts.agentBodyTotalMs } : {}),
  });
  const sessions = new SessionStore(opts.now ? { now: opts.now } : {});
  const uploads = new UploadRegistry({ dir: app.paths.imports, ...(opts.now ? { now: opts.now } : {}) });
  // A04 F7: a long-running serve expires uploads (spec §Data directory "deleted after commit or 24 h")
  const pruner = setInterval(() => uploads.prune(), UPLOAD_PRUNE_INTERVAL_MS);
  pruner.unref();
  const http = createHttpApp({
    app,
    sessions,
    uploads,
    port: () => port,
    webRoot: opts.webRoot ?? DEFAULT_WEB_ROOT,
    agent,
    ...(opts.heartbeatMs !== undefined ? { heartbeatMs: opts.heartbeatMs } : {}),
  });
  const { server, address } = await new Promise<{ server: ReturnType<typeof serve>; address: AddressInfo }>(
    (resolve, reject) => {
      const s = serve(
        { fetch: http.fetch, port: opts.port ?? 0, hostname: "127.0.0.1", overrideGlobalObjects: false },
        (info) => resolve({ server: s, address: info }),
      );
      s.once("error", reject);
    },
  );
  port = address.port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    port,
    origin,
    launchUrl: `${origin}/launch?token=${sessions.launchToken}`,
    address,
    agentToken,
    agent,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(pruner);
        // D074: what the refusal log suppressed in its open windows is summarised before serve stops
        agent.refusals.flush();
        const s = server as unknown as { close(cb: () => void): void; closeAllConnections?: () => void };
        s.close(() => resolve());
        s.closeAllConnections?.();
      }),
  };
}
