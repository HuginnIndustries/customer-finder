// spec-M33 cli/commands — `serve` (runs the server process `dist/server/main.js`: the shells never import each other,
// so the CLI starts the server as a child with the same stdio and passes its exit code through; SIGTERM is
// forwarded, SIGINT reaches both through the terminal) and `open` (prints / opens the launch URL of a running server
// from `server.json`; a stale file whose pid is gone is ignored).
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dataPaths, defaultDataDir } from "../../app/paths.js";
import { ServiceError } from "../../domain/model/index.js";
import { EXIT, UsageError } from "../output.js";
import type { Command } from "../run.js";

const SERVER_MAIN = fileURLToPath(new URL("../../server/main.js", import.meta.url));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function openUrl(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", '""', url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // printed anyway
  }
}

export const serverCommands: Command[] = [
  {
    path: ["serve"],
    usage: "[--port N] [--no-open]",
    options: { port: { type: "string" }, "no-open": { type: "boolean" } },
    access: "none",
    async run() {
      return EXIT.failed;
    },
    async runBare(io, _args, o, opts) {
      if (!existsSync(SERVER_MAIN)) throw new UsageError("serve needs the built app (pnpm build)");
      const args = [SERVER_MAIN];
      if (typeof o.port === "string") args.push("--port", o.port);
      if (o["no-open"] === true) args.push("--no-open");
      const env = { ...process.env, ...(opts.dataDir ? { CUSTOMER_FINDER_HOME: opts.dataDir } : {}) };
      const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env });
      child.stdout?.on("data", (d) => io.out(String(d)));
      child.stderr?.on("data", (d) => io.err(String(d)));
      const off = io.onInterrupt(() => undefined);
      const onTerm = () => child.kill("SIGTERM");
      process.on("SIGTERM", onTerm);
      try {
        return await new Promise<number>((resolve) => {
          child.once("exit", (code, signal) => resolve(code ?? (signal ? EXIT.cancelled : EXIT.failed)));
        });
      } finally {
        off();
        process.off("SIGTERM", onTerm);
      }
    },
  },
  {
    path: ["open"],
    usage: "[--no-open]",
    options: { "no-open": { type: "boolean" } },
    access: "none",
    async run() {
      return EXIT.failed;
    },
    async runBare(io, _args, o, opts) {
      const file = dataPaths(opts.dataDir ?? defaultDataDir()).serverJson;
      let info: { pid?: unknown; launchUrl?: unknown } | null = null;
      try {
        info = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; launchUrl?: unknown };
      } catch {
        info = null;
      }
      if (!info || typeof info.pid !== "number" || typeof info.launchUrl !== "string" || !alive(info.pid)) {
        throw new ServiceError("not_found", "customer-finder is not running — start it with `customer-finder serve`");
      }
      if (o.json === true) io.out(`${JSON.stringify({ launchUrl: info.launchUrl, pid: info.pid })}\n`);
      else io.out(`${info.launchUrl}\n`);
      if (o["no-open"] !== true) openUrl(info.launchUrl);
      return EXIT.ok;
    },
  },
];
