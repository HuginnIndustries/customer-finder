// A06 D068 server/startup — `serve` start-up while another process writes: the MCP process holds the instance lock for
// a call (A05 §4; an egress operation or a `csv_import` import until the operation ends — PR #2 review P2-9) and a CLI
// write only for its command, so `serve` starting at that moment waits for it instead of failing — up to 10 s,
// retrying every 250 ms, with ONE stderr line "waiting for customer-finder <mode> (pid N) to finish…". A `serve`
// holder (or an unknown mode) is never waited for: that is a second server, and the start fails `operation_busy` at
// once as before. After the 10 s the last `operation_busy` is the answer (exit 4), e.g. while an MCP operation runs.
import { isServiceError } from "../domain/model/index.js";

export const STARTUP_WAIT_MS = 10_000;
export const STARTUP_RETRY_MS = 250;
/** Holder modes `serve` waits for (D068). */
export const WAITED_MODES: readonly string[] = ["mcp", "cli"];

export interface StartupWaitOptions {
  /** Total wait (default 10 s). */
  timeoutMs?: number;
  /** Retry interval (default 250 ms). */
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Where the one waiting line goes (default stderr). */
  write?: (line: string) => void;
}

/** The waiting line (D068). */
export function waitingLine(mode: string, pid: number): string {
  return `waiting for customer-finder ${mode} (pid ${pid}) to finish…\n`;
}

/** Runs `open` (the write open with the instance lock), waiting for a short-lived `mcp` / `cli` holder (D068). */
export async function openWithStartupWait<T>(open: () => Promise<T>, o: StartupWaitOptions = {}): Promise<T> {
  const timeoutMs = o.timeoutMs ?? STARTUP_WAIT_MS;
  const intervalMs = o.intervalMs ?? STARTUP_RETRY_MS;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const write = o.write ?? ((s: string) => void process.stderr.write(s));
  const started = now();
  let announced = false;
  for (;;) {
    try {
      return await open();
    } catch (e) {
      if (!isServiceError(e, "operation_busy")) throw e;
      const d = (e.details ?? {}) as { mode?: unknown; pid?: unknown };
      const mode = typeof d.mode === "string" ? d.mode : "";
      if (!WAITED_MODES.includes(mode)) throw e;
      if (now() - started >= timeoutMs) throw e;
      if (!announced) {
        announced = true;
        write(waitingLine(mode, typeof d.pid === "number" ? d.pid : 0));
      }
      await sleep(Math.min(intervalMs, Math.max(1, timeoutMs - (now() - started))));
    }
  }
}
