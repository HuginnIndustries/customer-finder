#!/usr/bin/env node
// spec-M34 server/main — the server process (`customer-finder serve` runs it): takes the instance lock (mode `serve`),
// starts the HTTP server on 127.0.0.1, writes `server.json` (0600: pid, port, launchUrl, startedAt — spec-R158),
// prints the launch URL, opens the browser unless `--no-open`, and on SIGINT / SIGTERM shuts down gracefully:
// operations cancelled, server closed, database closed, lock released, `server.json` removed, exit 0 (spec-R159).
// A06: `server.json` carries the agent block `{token, rpc, version}` (D065; the token is minted per start and never
// printed or logged), and the start waits up to 10 s for an `mcp` / `cli` holder of the lock (D068, startup.ts).
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { createApp } from "../app/container.js";
import { removeServerInfo, writeServerInfo } from "../app/server-info.js";
import { isServiceError } from "../domain/model/index.js";
import { startServer } from "./index.js";
import { AGENT_RPC } from "./routes/agent.js";
import { openWithStartupWait } from "./startup.js";

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", '""', url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", () => process.stdout.write("Open the launch URL above in your browser.\n"));
    child.unref();
  } catch {
    process.stdout.write("Open the launch URL above in your browser.\n");
  }
}

async function main(): Promise<number> {
  let values: { port?: string; "no-open"?: boolean };
  try {
    values = parseArgs({
      args: process.argv.slice(2),
      options: { port: { type: "string" }, "no-open": { type: "boolean" } },
      strict: true,
    }).values;
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    process.stderr.write("error: --port must be 0–65535\n");
    return 2;
  }
  let app: Awaited<ReturnType<typeof createApp>>;
  try {
    // D068: an MCP write call or a CLI command holding the lock right now is waited for (≤ 10 s, one stderr line)
    app = await openWithStartupWait(() => createApp({ access: "write", lockMode: "serve", longRunning: true }));
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return isServiceError(e, "operation_busy") ? 4 : isServiceError(e, "config_error") ? 3 : 1;
  }
  const server = await startServer(app, { port });
  writeServerInfo(app.paths.serverJson, {
    pid: process.pid,
    port: server.port,
    launchUrl: server.launchUrl,
    startedAt: new Date().toISOString(),
    // A06 §3.1: the agent route's token, protocol and the app version (0600, removed on exit)
    agent: { token: server.agentToken, rpc: AGENT_RPC, version: app.version },
  });
  app.logger.info("server.start", { port: server.port });
  process.stdout.write(`customer-finder is running — open ${server.launchUrl}\n`);
  if (values["no-open"] !== true) openBrowser(server.launchUrl);

  return new Promise<number>((resolve) => {
    let stopping = false;
    const stop = async (signal: string) => {
      if (stopping) return;
      stopping = true;
      app.logger.info("server.stop", { signal });
      app.ops.cancelAll();
      await new Promise((r) => setTimeout(r, 50));
      await server.close();
      await app.close();
      removeServerInfo(app.paths.serverJson);
      resolve(0);
    };
    process.on("SIGINT", () => void stop("SIGINT"));
    process.on("SIGTERM", () => void stop("SIGTERM"));
  });
}

const code = await main();
process.stdout.write("", () => process.exit(code));
