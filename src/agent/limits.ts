// A06 D066 / D067 agent/limits — the rolling limits of a host that runs the tool core (A05 §11 T4 / T10, D058; moved
// from mcp/limits in MS22b so the MCP process and `serve` share one implementation), on an injectable clock (FakeClock
// in tests):
// - **call rate**: at most 600 tool calls per rolling minute, every tool counted at entry (reads included);
// - **destructive items**: at most 200 destructive items per rolling hour across `prospects_trash`, `prospects_merge`
//   (dry runs excluded), `contacts_remove` and `notes_replace`, plus (PR #2 review P2-3, D078) the items of
//   `prospects_update` / `contacts_update` / `outreach_update` that clear or overwrite a stored non-empty value and an
//   `export` that replaces an existing non-empty file. A call reserves its whole batch (an edit call: its upper bound,
//   from the current rows) before anything is written (so parallel calls cannot overshoot together) and gives back the
//   items that failed (or did not overwrite) afterwards — a refused item destroyed nothing.
// Past either limit the whole call fails `validation` (exit code 2) with `details {limit, windowMs, retryAfterMs}`,
// before the write access is touched. Refused calls are not recorded, so `retryAfterMs` stays exact.
// Hosts: the MCP process keeps one per process (`McpLimits`, mcp/limits); `serve` keeps one per agent token (A06 §5:
// every MCP client routing to one `serve` shares it, so a second client cannot double the budget).

import { ServiceError } from "../domain/model/index.js";
import type { AgentLimits, DestructiveReservation } from "./context.js";

export const CALL_RATE_LIMIT = 600;
export const CALL_RATE_WINDOW_MS = 60_000;
export const DESTRUCTIVE_LIMIT = 200;
export const DESTRUCTIVE_WINDOW_MS = 3_600_000;
export const CALL_RATE_MESSAGE = "call-rate limit reached";
export const DESTRUCTIVE_MESSAGE = "destructive-change limit reached";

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

export class RollingLimits implements AgentLimits {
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
