// A06 test kit — a real `serve` in-process for the MCP routing tests: the app container on the MCP harness's data
// directory (its seams: in-memory keyring, the spy MockAgent, the resolver spy, the scripted LLM) with lock mode
// `serve`, the real HTTP server on 127.0.0.1:0 with the agent route, and `server.json` written the way
// src/server/main.ts writes it (pid, port, launch URL, the agent block). Plus a session client for the web API and the
// `agent.call` lines of serve's log (the evidence that a call ran in serve). No public network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { AGENT_RPC } from "../../src/agent/rpc.js";
import { type App, type AppTestHooks, createApp } from "../../src/app/container.js";
import { removeServerInfo, writeServerInfo } from "../../src/app/server-info.js";
import { type RunningServer, startServer } from "../../src/server/index.js";
import { type RawResponse, raw } from "./server.js";

export interface InProcessServe {
  app: App;
  srv: RunningServer;
  readonly port: number;
  readonly token: string;
  /** A GET on the web API with a browser session (launch → cookie). */
  web(pathName: string): Promise<RawResponse>;
  /** The tools serve ran for the agent route, in order (its `agent.call` log lines). */
  agentCalls(): string[];
  /** Stops the server, closes the App (lock released) and removes server.json — like a SIGTERM'd serve. */
  close(): Promise<void>;
}

/** Every JSONL line of `<dir>/logs/customer-finder.log` with `event`. */
export function logEvents(dir: string, event: string): Record<string, unknown>[] {
  let text = "";
  try {
    text = readFileSync(path.join(dir, "logs", "customer-finder.log"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.event === event);
}

export async function startServe(
  dir: string,
  hooks: AppTestHooks,
  opts: {
    now?: () => number;
    agentVersion?: string;
    serverJson?: boolean;
    pid?: number;
    /** R3-3: the agent route's body idle timeout / overall deadline in ms (default 10 s / 60 s). */
    bodyIdleMs?: number;
    bodyTotalMs?: number;
  } = {},
): Promise<InProcessServe> {
  const app = await createApp({ dataDir: dir, access: "write", lockMode: "serve", test: hooks });
  const srv = await startServer(app, {
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.agentVersion !== undefined ? { agentVersion: opts.agentVersion } : {}),
    // D071: the pid the hello answers for (default this process)
    ...(opts.pid !== undefined ? { agentPid: opts.pid } : {}),
    ...(opts.bodyIdleMs !== undefined ? { agentBodyIdleMs: opts.bodyIdleMs } : {}),
    ...(opts.bodyTotalMs !== undefined ? { agentBodyTotalMs: opts.bodyTotalMs } : {}),
  });
  if (opts.serverJson !== false) {
    writeServerInfo(app.paths.serverJson, {
      pid: opts.pid ?? process.pid,
      port: srv.port,
      launchUrl: srv.launchUrl,
      startedAt: new Date().toISOString(),
      agent: { token: srv.agentToken, rpc: AGENT_RPC, version: opts.agentVersion ?? app.version },
    });
  }
  let cookie: string | null = null;
  let closed = false;
  return {
    app,
    srv,
    port: srv.port,
    token: srv.agentToken,
    async web(pathName) {
      if (cookie === null) {
        const token = new URL(srv.launchUrl).searchParams.get("token") as string;
        const l = await raw(srv.port, { path: `/launch?token=${encodeURIComponent(token)}` });
        cookie = String(l.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
      }
      return raw(srv.port, { path: pathName, headers: { cookie } });
    },
    agentCalls: () => logEvents(dir, "agent.call").map((l) => String(l.tool)),
    async close() {
      if (closed) return;
      closed = true;
      await srv.close();
      await app.close();
      removeServerInfo(app.paths.serverJson);
    },
  };
}
