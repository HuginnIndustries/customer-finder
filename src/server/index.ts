// spec-M34 server — starts the HTTP server on 127.0.0.1 only (spec-R150; there is no host option), with a fresh
// launch token and session table per start (spec-R152), and stops it (open connections and SSE streams are closed).
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { App } from "../app/container.js";
import { createHttpApp } from "./app.js";
import { SessionStore } from "./session.js";
import { DEFAULT_WEB_ROOT } from "./static.js";
import { UPLOAD_PRUNE_INTERVAL_MS, UploadRegistry } from "./uploads.js";

export interface RunningServer {
  port: number;
  origin: string;
  launchUrl: string;
  address: AddressInfo;
  close(): Promise<void>;
}

export async function startServer(
  app: App,
  opts: { port?: number; webRoot?: string; heartbeatMs?: number; now?: () => number } = {},
): Promise<RunningServer> {
  const sessions = new SessionStore(opts.now ? { now: opts.now } : {});
  const uploads = new UploadRegistry({ dir: app.paths.imports, ...(opts.now ? { now: opts.now } : {}) });
  // A04 F7: a long-running serve expires uploads (spec §Data directory "deleted after commit or 24 h")
  const pruner = setInterval(() => uploads.prune(), UPLOAD_PRUNE_INTERVAL_MS);
  pruner.unref();
  let port = 0;
  const http = createHttpApp({
    app,
    sessions,
    uploads,
    port: () => port,
    webRoot: opts.webRoot ?? DEFAULT_WEB_ROOT,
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
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(pruner);
        const s = server as unknown as { close(cb: () => void): void; closeAllConnections?: () => void };
        s.close(() => resolve());
        s.closeAllConnections?.();
      }),
  };
}
