// spec-M12 ports/clock.

export interface Clock {
  now(): Date;
  /** ISO-8601 UTC with milliseconds and `Z` (spec-R005). */
  nowIso(): string;
  /** Resolves after `ms`, or rejects with an AbortError-like error when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}
