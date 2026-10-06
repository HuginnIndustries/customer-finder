// spec-M19 adapters/system — JSONL logger (spec-R195, R196; T-SEC-01, T-SEC-08): `logs/customer-finder.log`,
// rotated at 5 MB with at most 5 files in total (the live file + `.1` … `.4`), levels info / warn / error, the
// `verbose` channel (personal data) written only while `privacy.verboseLog` is on, and redaction always on: the
// event, every string field and every error pass through the shared redactor before a byte is written. A failing
// log write never breaks the caller.
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { Redactor } from "../../domain/redact/index.js";
import type { Clock } from "../../ports/clock.js";
import type { LogFields, Logger } from "../../ports/logger.js";

export const LOG_FILE = "customer-finder.log";
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_MAX_FILES = 5;

export interface JsonlLoggerOptions {
  /** `<data dir>/logs`. */
  dir: string;
  redactor: Redactor;
  clock: Clock;
  /** `privacy.verboseLog`, read per call (hot config). */
  verbose: () => boolean;
  maxBytes?: number;
  maxFiles?: number;
}

type Level = "info" | "warn" | "error" | "verbose";

export class JsonlLogger implements Logger {
  readonly file: string;
  readonly #o: JsonlLoggerOptions;
  readonly #maxBytes: number;
  readonly #maxFiles: number;
  #size: number | null = null;

  constructor(opts: JsonlLoggerOptions) {
    this.#o = opts;
    this.file = path.join(opts.dir, LOG_FILE);
    this.#maxBytes = opts.maxBytes ?? LOG_MAX_BYTES;
    this.#maxFiles = Math.max(1, opts.maxFiles ?? LOG_MAX_FILES);
  }

  info(event: string, fields?: LogFields): void {
    this.#write("info", event, fields);
  }
  warn(event: string, fields?: LogFields): void {
    this.#write("warn", event, fields);
  }
  error(event: string, fields?: LogFields): void {
    this.#write("error", event, fields);
  }
  verbose(event: string, fields?: LogFields): void {
    if (this.#o.verbose()) this.#write("verbose", event, fields);
  }

  /** The JSONL line for an entry (redacted). */
  line(level: Level, event: string, fields: LogFields = {}): string {
    const r = this.#o.redactor;
    const out: Record<string, string | number | boolean | null> = {
      at: this.#o.clock.nowIso(),
      level,
      event: r.redact(event),
    };
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      const key = r.redact(k);
      if (key === "at" || key === "level" || key === "event") continue;
      out[key] = typeof v === "string" ? r.redact(v) : typeof v === "number" && !Number.isFinite(v) ? String(v) : v;
    }
    // redact the serialised line too: escapes can change how a secret looks inside JSON
    return `${r.redact(JSON.stringify(out))}\n`;
  }

  #write(level: Level, event: string, fields?: LogFields): void {
    try {
      const line = this.line(level, event, fields);
      const bytes = Buffer.byteLength(line);
      if (this.#size === null) {
        mkdirSync(this.#o.dir, { recursive: true, mode: 0o700 });
        this.#size = existsSync(this.file) ? statSync(this.file).size : 0;
      }
      if (this.#size > 0 && this.#size + bytes > this.#maxBytes) this.#rotate();
      appendFileSync(this.file, line, { mode: 0o600 });
      this.#size += bytes;
    } catch {
      // logging must never break an operation
      this.#size = null;
    }
  }

  #rotate(): void {
    const name = (i: number) => (i === 0 ? this.file : `${this.file}.${i}`);
    const last = this.#maxFiles - 1;
    if (last === 0) {
      rmSync(this.file, { force: true });
    } else {
      rmSync(name(last), { force: true });
      for (let i = last - 1; i >= 0; i--) if (existsSync(name(i))) renameSync(name(i), name(i + 1));
    }
    this.#size = 0;
    if (process.platform !== "win32" && existsSync(name(1))) chmodSync(name(1), 0o600);
  }
}
