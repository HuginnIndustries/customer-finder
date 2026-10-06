#!/usr/bin/env node
// spec-M34 server/main — the server process (`customer-finder serve` runs it): takes the instance lock (mode `serve`),
// starts the HTTP server on 127.0.0.1, writes `server.json` (0600: pid, port, launchUrl, startedAt — spec-R158),
// prints the launch URL, opens the browser unless `--no-open`, and on SIGINT / SIGTERM shuts down gracefully:
// operations cancelled, server closed, database closed, lock released, `server.json` removed, exit 0 (spec-R159).
import { spawn } from "node:child_process";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createApp } from "../app/container.js";
import { isServiceError } from "../domain/model/index.js";
import { startServer } from "./index.js";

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
    app = await createApp({ access: "write", lockMode: "serve", longRunning: true });
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return isServiceError(e, "operation_busy") ? 4 : isServiceError(e, "config_error") ? 3 : 1;
  }
  const server = await startServer(app, { port });
  const info = {
    pid: process.pid,
    port: server.port,
    launchUrl: server.launchUrl,
    startedAt: new Date().toISOString(),
  };
  const tmp = `${app.paths.serverJson}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, app.paths.serverJson);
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
      rmSync(app.paths.serverJson, { force: true });
      resolve(0);
    };
    process.on("SIGINT", () => void stop("SIGINT"));
    process.on("SIGTERM", () => void stop("SIGTERM"));
  });
}

const code = await main();
process.stdout.write("", () => process.exit(code));
