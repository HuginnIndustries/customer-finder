// A05 spec-M51 mcp/limits — the per-process rolling limits of the MCP shell (§11 T4 / T10, D058), on the shell's
// injectable clock (FakeClock in tests):
// - **call rate**: at most 600 tool calls per rolling minute, every tool counted at entry (reads included);
// - **destructive items**: at most 200 destructive items per rolling hour across `prospects_trash`, `prospects_merge`
//   (dry runs excluded), `contacts_remove` and `notes_replace`. A call reserves its whole batch before anything is
//   written (so parallel calls cannot overshoot together) and gives back the items that failed afterwards — a refused
//   item destroyed nothing.
// Past either limit the whole call fails `validation` (exit code 2) with `details {limit, windowMs, retryAfterMs}`,
// before the write slot is touched. Refused calls are not recorded, so `retryAfterMs` stays exact.
import { ServiceError } from "../domain/model/index.js";

export const CALL_RATE_LIMIT = 600;
export const CALL_RATE_WINDOW_MS = 60_000;
export const DESTRUCTIVE_LIMIT = 200;
export const DESTRUCTIVE_WINDOW_MS = 3_600_000;
export const CALL_RATE_MESSAGE = "call-rate limit reached";
export const DESTRUCTIVE_MESSAGE = "destructive-change limit reached";

/** A reserved share of the destructive budget; `settle(n)` keeps `n` items and returns the rest. Idempotent. */
export interface DestructiveReservation {
  settle(kept: number): void;
}

/** Timestamps (ms) in a rolling window, oldest first. */
class Window {
  readonly #stamps: number[] = [];
  constructor(
    readonly limit: number,
    readonly windowMs: number,
  ) {}

  #prune(now: number): void {
    while (this.#stamps.length > 0 && (this.#stamps[0] as number) <= now - this.windowMs) this.#stamps.shift();
  }

  used(now: number): number {
    this.#prune(now);
    return this.#stamps.length;
  }

  /** ms until `n` more entries fit (0 when they fit now). */
  retryAfter(now: number, n: number): number {
    this.#prune(now);
    const over = this.#stamps.length + n - this.limit;
    if (over <= 0) return 0;
    const freeing = this.#stamps[over - 1] as number;
    return Math.max(1, freeing + this.windowMs - now);
  }

  add(now: number, n: number): void {
    for (let i = 0; i < n; i++) this.#stamps.push(now);
  }

  /** Removes `n` entries stamped `at` (a refund of a reservation). */
  remove(at: number, n: number): void {
    for (let k = 0; k < n; k++) {
      const i = this.#stamps.lastIndexOf(at);
      if (i < 0) return;
      this.#stamps.splice(i, 1);
    }
  }
}

export class McpLimits {
  readonly #now: () => number;
  readonly #calls = new Window(CALL_RATE_LIMIT, CALL_RATE_WINDOW_MS);
  readonly #destructive = new Window(DESTRUCTIVE_LIMIT, DESTRUCTIVE_WINDOW_MS);

  constructor(now: () => number) {
    this.#now = now;
  }

  /** Counts one tool call, or refuses it past 600 calls in the rolling minute. */
  admitCall(): void {
    const now = this.#now();
    const wait = this.#calls.retryAfter(now, 1);
    if (wait > 0) throw limitError(CALL_RATE_MESSAGE, this.#calls, wait);
    this.#calls.add(now, 1);
  }

  /** Reserves `n` destructive items, or refuses the call when they do not fit in the rolling hour. */
  reserveDestructive(n: number): DestructiveReservation {
    const now = this.#now();
    if (n <= 0) return { settle: () => undefined };
    const wait = this.#destructive.retryAfter(now, n);
    if (wait > 0) throw limitError(DESTRUCTIVE_MESSAGE, this.#destructive, wait, { requested: n });
    this.#destructive.add(now, n);
    let settled = false;
    return {
      settle: (kept) => {
        if (settled) return;
        settled = true;
        const refund = n - Math.min(n, Math.max(0, Math.trunc(kept)));
        if (refund > 0) this.#destructive.remove(now, refund);
      },
    };
  }

  /** Tool calls counted in the current rolling minute. */
  get callsInWindow(): number {
    return this.#calls.used(this.#now());
  }

  /** Destructive items counted in the current rolling hour. */
  get destructiveInWindow(): number {
    return this.#destructive.used(this.#now());
  }
}

function limitError(message: string, w: Window, retryAfterMs: number, extra: Record<string, unknown> = {}) {
  return new ServiceError("validation", message, {
    details: { limit: w.limit, windowMs: w.windowMs, retryAfterMs, ...extra },
  });
}
