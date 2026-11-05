// spec-M33 cli/commands (A05 §3, D049) — `customer-finder mcp [--egress ask|allow|off]`: runs the MCP server process
// `dist/mcp/main.js` with inherited stdio (the `serve` precedent: the shells never import each other, so the CLI starts
// the MCP shell as a child). stdin and stdout are the client's JSON-RPC pipe, so this command prints nothing itself.
// SIGTERM and SIGINT are forwarded; the child's exit code is passed through; `$CUSTOMER_FINDER_HOME` reaches the child
// through the inherited environment.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EGRESS_MODES } from "../../domain/model/index.js";
import { EXIT, UsageError } from "../output.js";
import type { Command } from "../run.js";

const MCP_MAIN = fileURLToPath(new URL("../../mcp/main.js", import.meta.url));

export const mcpCommands: Command[] = [
  {
    path: ["mcp"],
    usage: "[--egress ask|allow|off]",
    options: { egress: { type: "string" } },
    access: "none",
    async run() {
      return EXIT.failed;
    },
    async runBare(io, _args, o, opts) {
      const egress = typeof o.egress === "string" ? o.egress : "ask";
      if (!(EGRESS_MODES as readonly string[]).includes(egress))
        throw new UsageError("--egress must be ask, allow or off");
      if (!existsSync(MCP_MAIN)) throw new UsageError("mcp needs the built app (pnpm build)");
      const env = { ...process.env, ...(opts.dataDir ? { CUSTOMER_FINDER_HOME: opts.dataDir } : {}) };
      const child = spawn(process.execPath, [MCP_MAIN, "--egress", egress], { stdio: "inherit", env });
      const off = io.onInterrupt(() => child.kill("SIGINT"));
      const onTerm = () => child.kill("SIGTERM");
      process.on("SIGTERM", onTerm);
      try {
        return await new Promise<number>((resolve) => {
          child.once("error", () => resolve(EXIT.failed));
          child.once("exit", (code, signal) => resolve(code ?? (signal ? EXIT.cancelled : EXIT.failed)));
        });
      } finally {
        off();
        process.off("SIGTERM", onTerm);
      }
    },
  },
];
