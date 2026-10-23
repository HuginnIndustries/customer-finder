// spec-M33 cli/run — the FF:C shell: argument parsing with `node:util.parseArgs` (strict: an unknown flag is a usage
// error, exit 2), one command table (§CLI command surface), the app container per invocation (mutating commands take
// the instance lock, read-only ones open the database read-only — spec-R007), operations with progress on stderr and
// SIGINT → cancel → exit 130 (spec-R186), confirmations (`--yes`, or y/N on a TTY; spec-R189) and `--json` output
// (spec-R185). Every command calls the same services as the server (spec-R188): no business logic lives here.
import { parseArgs } from "node:util";
import { type App, type AppTestHooks, appVersion, createApp } from "../app/container.js";
import { isServiceError, type OperationReport } from "../domain/model/index.js";
import type { OperationResult } from "../services/operations/index.js";
import { COMMANDS } from "./commands/index.js";
import { EXIT, exitCodeOf, exitCodeOfReport, reportText, UsageError } from "./output.js";

export interface CliIo {
  out(s: string): void;
  err(s: string): void;
  stdinIsTTY: boolean;
  /** The whole of stdin (non-TTY), e.g. a piped secret. */
  readStdin(): Promise<string>;
  /** TTY only: reads a line without echo. */
  readSecret?(prompt: string): Promise<string>;
  /** TTY only: y/N question. */
  ask?(question: string): Promise<boolean>;
  /** Registers a SIGINT handler; returns its removal. */
  onInterrupt(cb: () => void): () => void;
}

export interface CliOptions {
  dataDir?: string;
  /** Test suites only: container seams (in-memory keyring, MockAgent, scripted LLM …). */
  test?: AppTestHooks;
  /** Called with the app once it is open (tests). */
  onApp?: (app: App) => void;
}

export type OptionValue = string | boolean | string[] | boolean[] | undefined;
export type OptionSpec = Record<string, { type: "string" | "boolean"; multiple?: boolean; short?: string }>;

export interface Ctx {
  app: App;
  io: CliIo;
  args: string[];
  o: Record<string, OptionValue>;
  json: boolean;
  yes: boolean;
  /** Prints `value` as JSON (`--json`) or the human text. */
  print(value: unknown, human: () => string): void;
  /** `--yes`, or a y/N answer on a TTY; otherwise a usage error "… — use --yes to confirm". */
  confirm(question: string): Promise<void>;
  /** Waits for an operation (progress on stderr, SIGINT cancels) and returns its result. */
  op<T>(start: { operationId: string; done: Promise<OperationResult<T>> }): Promise<OperationResult<T>>;
  /** Prints the operation result and returns its exit code. */
  finish<T>(id: string, r: OperationResult<T>, human?: (v: T | undefined) => string): number;
  str(name: string): string | undefined;
  strs(name: string): string[];
  bool(name: string): boolean;
}

export interface Command {
  path: string[];
  usage: string;
  positionals?: [number, number];
  options?: OptionSpec;
  /** `none`: no app (e.g. `open`); `read`: read-only database, no lock; `write`: instance lock. */
  access: "none" | "read" | "write" | ((o: Record<string, OptionValue>) => "read" | "write");
  run(ctx: Ctx): Promise<number | undefined>;
  /** For `access: "none"` commands. */
  runBare?(io: CliIo, args: string[], o: Record<string, OptionValue>, opts: CliOptions): Promise<number>;
}

const GLOBAL: OptionSpec = {
  json: { type: "boolean" },
  yes: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};

export function helpText(): string {
  const lines = COMMANDS.map((c) => `  customer-finder ${c.path.join(" ")}${c.usage ? ` ${c.usage}` : ""}`);
  return [
    `customer-finder ${appVersion()} — local-first prospecting (CLI)`,
    "",
    "Usage:",
    ...lines,
    "",
    "Global flags: --json (machine output), --yes (confirm), --help",
    "Data directory: $CUSTOMER_FINDER_HOME or the platform default. AI features use your own provider key (config set llm.provider / llm.model; secret set llm:<provider>).",
    "",
  ].join("\n");
}

function findCommand(argv: readonly string[]): { cmd: Command; rest: string[] } | null {
  let best: Command | null = null;
  for (const c of COMMANDS) {
    if (c.path.length > argv.length) continue;
    if (c.path.every((p, i) => argv[i] === p) && (!best || c.path.length > best.path.length)) best = c;
  }
  return best ? { cmd: best, rest: argv.slice(best.path.length) } : null;
}

export async function runCli(argv: readonly string[], io: CliIo, opts: CliOptions = {}): Promise<number> {
  const json = argv.includes("--json");
  const fail = (e: unknown): number => {
    const code = exitCodeOf(e);
    const message = e instanceof Error ? e.message : String(e);
    if (json) {
      const error: Record<string, unknown> = {
        kind: e instanceof UsageError ? "usage" : isServiceError(e) ? e.kind : "internal",
        message,
      };
      if (isServiceError(e)) {
        if (e.fields) error.fields = e.fields;
        if (e.details) error.details = e.details;
      }
      io.out(`${JSON.stringify({ error }, null, 2)}\n`);
    } else {
      io.err(`error: ${message}\n`);
      if (isServiceError(e)) {
        for (const f of e.fields ?? []) io.err(`  ${f.path}: ${f.message}\n`);
        const coverage = (e.details as { coverage?: { typeId: string; status?: string; actions?: string[] }[] })
          ?.coverage;
        if (Array.isArray(coverage)) {
          for (const c of coverage)
            io.err(`  ${c.typeId}: ${c.status ?? ""}${c.actions ? ` — ${c.actions.join("; ")}` : ""}\n`);
        }
      }
      if (e instanceof UsageError) io.err("Run `customer-finder --help` for usage.\n");
    }
    return code;
  };

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    io.out(helpText());
    return argv.length === 0 ? EXIT.usage : EXIT.ok;
  }
  if (argv[0] === "--version" || argv[0] === "-v") {
    io.out(`${appVersion()}\n`);
    return EXIT.ok;
  }
  const found = findCommand(argv);
  if (!found) return fail(new UsageError(`Unknown command: ${argv.slice(0, 2).join(" ")}`));
  const { cmd, rest } = found;
  let values: Record<string, OptionValue>;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: rest,
      options: { ...GLOBAL, ...(cmd.options ?? {}) },
      allowPositionals: true,
      strict: true,
    });
    values = parsed.values as Record<string, OptionValue>;
    positionals = parsed.positionals;
  } catch (e) {
    return fail(new UsageError(e instanceof Error ? e.message : String(e)));
  }
  if (values.help === true) {
    io.out(`customer-finder ${cmd.path.join(" ")} ${cmd.usage}\n`);
    return EXIT.ok;
  }
  const [min, max] = cmd.positionals ?? [0, 0];
  if (positionals.length < min || positionals.length > max) {
    return fail(new UsageError(`Usage: customer-finder ${cmd.path.join(" ")} ${cmd.usage}`));
  }
  if (cmd.access === "none") {
    try {
      return await (cmd.runBare?.(io, positionals, values, opts) ?? Promise.resolve(EXIT.failed));
    } catch (e) {
      return fail(e);
    }
  }
  const access = typeof cmd.access === "function" ? cmd.access(values) : cmd.access;
  let app: App | null = null;
  try {
    app = await createApp({
      access,
      lockMode: "cli",
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
      ...(opts.test ? { test: opts.test } : {}),
    });
    opts.onApp?.(app);
    const ctx = makeCtx(app, io, positionals, values);
    return (await cmd.run(ctx)) ?? EXIT.ok;
  } catch (e) {
    return fail(e);
  } finally {
    await app?.close();
  }
}

function makeCtx(app: App, io: CliIo, args: string[], o: Record<string, OptionValue>): Ctx {
  const json = o.json === true;
  const yes = o.yes === true;
  const ctx: Ctx = {
    app,
    io,
    args,
    o,
    json,
    yes,
    print(value, human) {
      io.out(json ? `${JSON.stringify(value, null, 2)}\n` : human());
    },
    async confirm(question) {
      if (yes) return;
      if (io.stdinIsTTY && io.ask) {
        if (await io.ask(`${question} [y/N] `)) return;
        throw new UsageError("Not confirmed");
      }
      throw new UsageError(`${question} — use --yes to confirm`);
    },
    async op(start) {
      const off = io.onInterrupt(() => {
        app.ops.cancel(start.operationId);
      });
      const unsub = json
        ? () => {}
        : app.ops.subscribe(start.operationId, (e) => {
            const d = e.data
              ? ` ${Object.entries(e.data)
                  .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
                  .join(" ")}`
              : "";
            io.err(`… ${e.event}${d}\n`);
          });
      try {
        return await start.done;
      } finally {
        off();
        unsub();
      }
    },
    finish(id, r, human) {
      const report: OperationReport = r.report;
      if (json) io.out(`${JSON.stringify({ operationId: id, report, value: r.value ?? null }, null, 2)}\n`);
      else {
        io.out(reportText(report));
        if (human && (report.status === "succeeded" || report.status === "empty")) io.out(human(r.value));
      }
      return exitCodeOfReport(report);
    },
    str(name) {
      const v = o[name];
      return typeof v === "string" ? v : undefined;
    },
    strs(name) {
      const v = o[name];
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : [];
    },
    bool(name) {
      return o[name] === true;
    },
  };
  return ctx;
}
