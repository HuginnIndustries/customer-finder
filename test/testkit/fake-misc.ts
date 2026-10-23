// Small fakes (spec-M36): sequential ids, a capturing logger (redaction always on, verbose gated), an in-memory usage
// ledger. The production versions are adapters/system (M19) and the store-backed ledger (MS6+).
import { Redactor } from "../../src/domain/redact/index.js";
import type { IdGen } from "../../src/ports/ids.js";
import type { LogFields, Logger } from "../../src/ports/logger.js";
import type { UsageEntry, UsageLedger } from "../../src/ports/usage.js";
import type { FakeClock } from "./fake-clock.js";

export class SeqIds implements IdGen {
  #n = 0;
  uuid(): string {
    this.#n++;
    return `00000000-0000-4000-8000-${this.#n.toString(16).padStart(12, "0")}`;
  }
}

export interface LogLine {
  level: "info" | "warn" | "error" | "verbose";
  event: string;
  fields: LogFields;
}

export class CaptureLogger implements Logger {
  readonly lines: LogLine[] = [];
  constructor(
    readonly verboseEnabled = false,
    readonly redactor = new Redactor(),
  ) {}
  #write(level: LogLine["level"], event: string, fields: LogFields = {}): void {
    const clean: LogFields = {};
    for (const [k, v] of Object.entries(fields)) clean[k] = typeof v === "string" ? this.redactor.redact(v) : v;
    this.lines.push({ level, event: this.redactor.redact(event), fields: clean });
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
    if (this.verboseEnabled) this.#write("verbose", event, fields);
  }
  text(): string {
    return this.lines.map((l) => JSON.stringify(l)).join("\n");
  }
}

export class MemoryUsageLedger implements UsageLedger {
  readonly entries: (UsageEntry & { at: string })[] = [];
  constructor(private readonly clock: FakeClock) {}
  record(entry: UsageEntry): void {
    this.entries.push({ ...entry, at: this.clock.nowIso() });
  }
  meter(service: UsageEntry["service"], provider: string, sinceIso: string): { requests: number; bytes: number } {
    let requests = 0;
    let bytes = 0;
    for (const e of this.entries) {
      if (e.service === service && e.provider === provider && e.at > sinceIso && e.outcome !== "skipped_budget") {
        requests++;
        bytes += e.bytes ?? 0;
      }
    }
    return { requests, bytes };
  }
}
