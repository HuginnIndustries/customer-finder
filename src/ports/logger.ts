// spec-M12 ports/logger — JSONL logger with redaction always on (spec-R195, R196).

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** Personal data (names, emails, page text, prompts, model output) — written only when `privacy.verboseLog`. */
  verbose(event: string, fields?: LogFields): void;
}
