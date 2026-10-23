// spec-M33 cli/args — small argument parsers shared by the commands (usage errors → exit 2).
import { UsageError } from "./output.js";

/** A positive integer argument or a usage error. */
export function intArg(v: string | undefined, name: string): number {
  if (v === undefined || !/^\d+$/.test(v) || Number(v) < 1 || !Number.isSafeInteger(Number(v))) {
    throw new UsageError(`${name} must be a positive integer`);
  }
  return Number(v);
}

/** A number option (e.g. `--radius-km 5`) or a usage error. */
export function numOpt(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (v.trim() === "" || !Number.isFinite(n)) throw new UsageError(`${name} must be a number`);
  return n;
}
