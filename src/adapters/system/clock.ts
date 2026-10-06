// spec-M19 adapters/system — the production Clock and IdGen ports (spec-R005: ISO-8601 UTC with milliseconds and
// `Z`; ids from `crypto.randomUUID`).
import { randomUUID } from "node:crypto";
import type { Clock } from "../../ports/clock.js";
import type { IdGen } from "../../ports/ids.js";

function abortError(): Error {
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
  nowIso(): string {
    return new Date().toISOString();
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(t);
        reject(abortError());
      };
      const t = setTimeout(
        () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        Math.max(0, ms),
      );
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export class RandomIds implements IdGen {
  uuid(): string {
    return randomUUID();
  }
}
