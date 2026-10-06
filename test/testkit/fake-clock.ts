// FakeClock (spec-M36): deterministic time; `advance(ms)` releases sleepers whose deadline has passed.
import type { Clock } from "../../src/ports/clock.js";

interface Sleeper {
  at: number;
  resolve: () => void;
}

export class FakeClock implements Clock {
  #now: number;
  #sleepers: Sleeper[] = [];
  readonly sleeps: number[] = [];

  constructor(start = "2026-10-06T08:00:00.000Z") {
    this.#now = Date.parse(start);
  }
  now(): Date {
    return new Date(this.#now);
  }
  nowIso(): string {
    return new Date(this.#now).toISOString();
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    this.sleeps.push(ms);
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const s: Sleeper = { at: this.#now + ms, resolve };
      this.#sleepers.push(s);
      signal?.addEventListener(
        "abort",
        () => {
          this.#sleepers = this.#sleepers.filter((x) => x !== s);
          reject(abortError());
        },
        { once: true },
      );
      if (ms <= 0) this.#flush();
    });
  }
  /** Moves time forward and resolves every sleeper that is due. */
  advance(ms: number): void {
    this.#now += ms;
    this.#flush();
  }
  set(iso: string): void {
    this.#now = Date.parse(iso);
    this.#flush();
  }
  get pendingSleepers(): number {
    return this.#sleepers.length;
  }
  #flush(): void {
    const due = this.#sleepers.filter((s) => s.at <= this.#now);
    this.#sleepers = this.#sleepers.filter((s) => s.at > this.#now);
    for (const s of due) s.resolve();
  }
}

export function abortError(): Error {
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}
