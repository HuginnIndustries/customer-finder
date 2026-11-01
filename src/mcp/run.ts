// A05 spec-M51 mcp/run — the MCP server process (main.ts loads it after the console is rebound):
// - `--egress ask|allow|off` (default `ask`, §7.3); anything else is a usage error on stderr, exit 2;
// - stdout carries the protocol only (§3, §11 T8): the stdio transport writes through a private handle on the real
//   stdout, and `process.stdout.write` itself is redirected to stderr, so a stray write cannot corrupt the stream;
// - one start line on stderr (version, data directory, egress mode — no personal data); out-of-band transport errors
//   are not printed (they may quote client input), fatal errors print one redacted line;
// - `serveStdio(factory, {legacy: "serve"})`: 2026-07-28 and 2025-era clients from one factory (V6);
// - shutdown on stdin EOF, SIGTERM or SIGINT (§3, spec-R159 parity): operations cancelled, Apps closed, the lock
//   released, exit 0.
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { EGRESS_MODES, type EgressMode, EXIT_CODES } from "../domain/model/index.js";
import { createMcpServer } from "./server.js";

export const USAGE = "Usage: customer-finder mcp [--egress ask|allow|off]";

/** `--egress` from argv, or a usage-error message. */
export function parseMcpArgs(argv: readonly string[]): { egress: EgressMode } | { error: string } | { help: true } {
  let values: { egress?: string | undefined; help?: boolean | undefined };
  try {
    values = parseArgs({
      args: [...argv],
      options: { egress: { type: "string" }, help: { type: "boolean", short: "h" } },
      allowPositionals: false,
      strict: true,
    }).values;
  } catch (e) {
    return { error: `${(e as Error).message}\n${USAGE}` };
  }
  if (values.help === true) return { help: true };
  const egress = values.egress ?? "ask";
  if (!(EGRESS_MODES as readonly string[]).includes(egress)) {
    return { error: `--egress must be ask, allow or off\n${USAGE}` };
  }
  return { egress: egress as EgressMode };
}

/** Runs the server until the client goes away; resolves with the exit code. */
export async function runMcp(argv: readonly string[]): Promise<number> {
  const args = parseMcpArgs(argv);
  if ("help" in args) {
    process.stderr.write(`${USAGE}\n`);
    return EXIT_CODES.ok;
  }
  if ("error" in args) {
    process.stderr.write(`${args.error}\n`);
    return EXIT_CODES.usage;
  }

  // the protocol's private handle on the real stdout; every other stdout write goes to stderr (T8)
  const stdout = process.stdout;
  const realWrite = stdout.write.bind(stdout) as (chunk: unknown, cb?: (e?: Error | null) => void) => boolean;
  const protocolOut = new Writable({
    write(chunk, _enc, cb) {
      realWrite(chunk, (e) => cb(e ?? null));
    },
  });
  stdout.on("error", (e) => protocolOut.destroy(e));
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
    (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;

  const handle = createMcpServer({ egress: args.egress });
  process.on("uncaughtException", (e) => {
    process.stderr.write(`customer-finder mcp: fatal: ${handle.shell.redactor.redactError(e)}\n`);
    process.exit(EXIT_CODES.failed);
  });
  process.stderr.write(
    `customer-finder ${handle.shell.version} MCP server (stdio) — data directory ${handle.shell.dataDir}, egress ${args.egress}\n`,
  );

  const transport = new StdioServerTransport(process.stdin, protocolOut);
  const stdio = serveStdio(handle.factory, { legacy: "serve", transport, onerror: () => undefined });

  const code = await new Promise<number>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void (async () => {
        await stdio.close().catch(() => undefined);
        await handle.close().catch(() => undefined);
        resolve(EXIT_CODES.ok);
      })();
    };
    process.stdin.once("end", stop);
    process.stdin.once("close", stop);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
  await new Promise<void>((resolve) => {
    // flush what the protocol still has queued; a client that already left must not keep the process alive
    const t = setTimeout(resolve, 500);
    t.unref();
    protocolOut.end(() => {
      clearTimeout(t);
      resolve();
    });
  });
  return code;
}
