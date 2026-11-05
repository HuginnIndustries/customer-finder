#!/usr/bin/env node
// A05 spec-M51 mcp/main — process entry of the MCP server: `customer-finder mcp` spawns it with inherited stdio, and
// clients may run `node <pkg>/dist/mcp/main.js` directly (§3). stdout belongs to the protocol: before anything else
// loads, every console method (log, info, debug, dir, table, …) is rebound to a stderr console; the shell is imported
// only afterwards, so no module can print to stdout while it initialises (§3, §11 T8, T-MCP-03).
import { Console } from "node:console";

const toStderr = new Console({ stdout: process.stderr, stderr: process.stderr });
const target = console as unknown as Record<string, unknown>;
for (const [name, fn] of Object.entries(toStderr)) if (typeof fn === "function") target[name] = fn;

const { fatalLine, runMcp } = await import("./run.js");
let code: number;
try {
  code = await runMcp(process.argv.slice(2));
} catch (e) {
  // review R14: runMcp's own handler closes the shell for errors raised while it serves; this is the start-up path
  process.stderr.write(`${fatalLine(e)}\n`);
  code = 1;
}
process.exit(code);
