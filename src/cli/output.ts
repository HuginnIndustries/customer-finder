// spec-M33 cli/output — exit codes (spec-R185), error → exit-code mapping, JSON and plain-text rendering.
import { isServiceError, type OperationReport } from "../domain/model/index.js";

export const EXIT = { ok: 0, failed: 1, usage: 2, config: 3, busy: 4, cancelled: 130 } as const;

/** A command-line usage error (exit 2). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * ServiceError kinds → exit codes: invalid input and confirmations without `--yes` are usage errors (2);
 * configuration problems (incl. `needs_coverage`: no source is ready, and `no_data_source`) are 3; a held lock or a
 * running operation of the same kind is 4; a cancel is 130; everything else is an operation failure (1).
 */
export function exitCodeOf(e: unknown): number {
  if (e instanceof UsageError) return EXIT.usage;
  if (!isServiceError(e)) return EXIT.failed;
  switch (e.kind) {
    case "validation":
    case "needs_confirmation":
      return EXIT.usage;
    case "config_error":
    case "needs_coverage":
    case "no_data_source":
      return EXIT.config;
    case "operation_busy":
      return EXIT.busy;
    case "cancelled":
      return EXIT.cancelled;
    default:
      return EXIT.failed;
  }
}

/** Final operation report → exit code (0 also for "nothing found"). */
export function exitCodeOfReport(r: OperationReport): number {
  switch (r.status) {
    case "succeeded":
    case "empty":
      return EXIT.ok;
    case "cancelled":
      return EXIT.cancelled;
    case "needs_confirmation":
      return EXIT.usage;
    case "failed":
      return r.error?.kind === "config_error" || r.error?.kind === "needs_coverage" ? EXIT.config : EXIT.failed;
  }
}

type Cell = string | number | boolean | null | undefined;

/** A fixed-column plain-text table (strings are printed as text, never interpreted). */
export function table(rows: readonly object[], columns: readonly string[]): string {
  if (rows.length === 0) return "(none)\n";
  const str = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    if (typeof v === "object") return JSON.stringify(v);
    return String(v).replace(/[\r\n\t]+/g, " ");
  };
  const cells = rows.map((r) => columns.map((c) => clip(str((r as Record<string, unknown>)[c] as Cell))));
  const widths = columns.map((c, i) => Math.max(c.length, ...cells.map((r) => (r[i] ?? "").length)));
  const line = (vals: readonly string[]) =>
    vals
      .map((v, i) => v.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return `${[line(columns), ...cells.map(line)].join("\n")}\n`;
}

function clip(s: string, max = 60): string {
  const cp = [...s];
  return cp.length > max ? `${cp.slice(0, max - 1).join("")}…` : s;
}

/** `key: value` lines (nested values as JSON). */
export function fields(obj: Record<string, unknown>): string {
  return `${Object.entries(obj)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join("\n")}\n`;
}

/** Human summary of an operation report. */
export function reportText(r: OperationReport): string {
  const out: string[] = [`status: ${r.status}`];
  const counts = Object.entries(r.counts);
  if (counts.length > 0) out.push(`counts: ${counts.map(([k, v]) => `${k} ${v}`).join(", ")}`);
  for (const s of r.steps) out.push(`  [${s.outcome}] ${s.step}: ${s.message}`);
  for (const w of r.warnings) out.push(`warning: ${w}`);
  if (r.error) out.push(`error (${r.error.kind}): ${r.error.message}`);
  return `${out.join("\n")}\n`;
}
