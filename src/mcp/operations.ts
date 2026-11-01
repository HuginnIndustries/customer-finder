// A05 spec-M51 mcp/operations — the shell's operation table (§7.5, D055; spec-R271): every operation a tool call starts —
// `csv_import` (MS21c) and the five egress tools (MS21d) — is tracked here:
// - an operation is tracked with its write-slot hold; the hold is released when the operation settles (§4: the slot
//   stays open "for the operation's whole run");
// - `wait(id, waitMs)` returns the `OperationState` once the operation settles or when `waitMs` passes
//   (`status: "running"`); the table outlives the write slot's App, so finished states stay readable (1 h, ≤ 50
//   finished entries, spec-R145 parity; running entries are never dropped);
// - `cancel(id)` aborts a running operation (`operation_cancel`; cancelling the call that started it does the same);
// - `cancelAll()` at shutdown (§3);
// - MS21d: while a caller waits with a progress listener (a request that carried a `progressToken`), the operation's
//   progress events reach it (`notifications/progress`); at settle an operation may mint a `followUpPlanToken` (the
//   §7.3 second consent round of an oversized dataset / OSM download) and compute its result attribution (§5) while
//   its App is still open.
import { type OperationReport, ServiceError } from "../domain/model/index.js";
import type { OperationResult, ProgressEvent } from "../services/operations/index.js";
import { OperationError } from "./envelope.js";
import type { Attribution } from "./schemas.js";

export const KEEP_FINISHED_MS = 3_600_000;
export const MAX_FINISHED = 50;
/**
 * §11 T10 / review R10: operations running at once in one MCP process (each pins the write slot). Past it a tool that
 * would start one fails `operation_busy` before anything is sent. The per-kind rules stay the app's OperationManager
 * locks, shared because every running operation lives on the one write-slot App: one discovery, one import, one
 * contact search per prospect; geocodes take no lock in any shell (the CLI and the server neither) — the process-wide
 * Nominatim limiter (review R2) queues them at one request per second.
 */
export const MAX_RUNNING_OPERATIONS = 50;
export const TOO_MANY_OPERATIONS_MESSAGE = `${MAX_RUNNING_OPERATIONS} operations are already running in this MCP server — wait for one to finish (operation_get) or cancel one (operation_cancel)`;
/** The last progress events an `OperationState` carries (§8.3). */
export const PROGRESS_TAIL = 10;

export type OperationStatus = "running" | OperationReport["status"];

/** §8.3 `OperationState`. */
export interface OperationState {
  operationId: string;
  kind: string;
  status: OperationStatus;
  progress: { event: string; data: Record<string, unknown> | null }[];
  report?: OperationReport;
  value?: unknown;
  /** §7.3: the single-use token of the confirmed re-run when the operation ended `needs_confirmation`. */
  followUpPlanToken?: string;
}

export interface TrackedOperation {
  operationId: string;
  kind: string;
  done: Promise<OperationResult<unknown>>;
  /** Aborts the operation (the App's OperationManager); false when it already finished. */
  cancel(): boolean;
  /** The operation's progress events so far (read while its App is open). */
  events(): readonly ProgressEvent[];
  /** Subscribes to further progress events (the App's OperationManager); returns the unsubscribe. */
  subscribe?(cb: (e: ProgressEvent) => void): () => void;
  /** Shapes the value for the client (e.g. caps id lists); identity by default. */
  shapeValue?: (value: unknown) => unknown;
  /** At settle, before the slot hold is released: the follow-up plan token of a `needs_confirmation` result. */
  followUp?: (result: OperationResult<unknown>) => string | undefined;
  /** At settle, before the slot hold is released: the §5 attribution of the (raw) value. */
  attribution?: (value: unknown) => Attribution[];
}

interface Entry {
  op: TrackedOperation;
  state: OperationState;
  settled: Promise<void>;
  finishedAt: number | null;
  attribution: Attribution[];
}

function progressOf(events: readonly ProgressEvent[]): OperationState["progress"] {
  return events.slice(-PROGRESS_TAIL).map((e) => ({ event: e.event, data: e.data ? { ...e.data } : null }));
}

/**
 * A05 §6: an operation that ended `failed` or `cancelled` is a tool error (`isError`) of the report's error kind,
 * with the `operationId` and the whole `OperationState` in `details.operation`; any other state is returned as data.
 */
export function operationOutcome(state: OperationState): OperationState {
  if (state.status !== "failed" && state.status !== "cancelled") return state;
  const kind = state.report?.error?.kind ?? (state.status === "cancelled" ? "cancelled" : "internal");
  const message = state.report?.error?.message ?? (state.status === "cancelled" ? "Cancelled" : "The operation failed");
  // review R11: the error's exit code is the CLI's `exitCodeOfReport` of the report (not the kind's)
  throw new OperationError(kind, message, state.operationId, {
    details: { operation: state },
    ...(state.report ? { report: state.report } : {}),
  });
}

export class OperationTable {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  /**
   * Review R10: refuses (`operation_busy`, exit 4) when MAX_RUNNING_OPERATIONS are running — call it right before
   * starting an operation, so a refusal sends nothing.
   */
  admit(): void {
    if (this.running >= MAX_RUNNING_OPERATIONS) {
      throw new ServiceError("operation_busy", TOO_MANY_OPERATIONS_MESSAGE, {
        details: { running: this.running, max: MAX_RUNNING_OPERATIONS },
      });
    }
  }

  /** Tracks a started operation; `onSettled` runs once it settles (the write-slot hold's release). */
  track(op: TrackedOperation, onSettled: () => void): OperationState {
    const state: OperationState = { operationId: op.operationId, kind: op.kind, status: "running", progress: [] };
    const entry: Entry = { op, state, finishedAt: null, settled: Promise.resolve(), attribution: [] };
    entry.settled = op.done
      .then((r) => {
        state.progress = progressOf(op.events());
        state.report = r.report;
        if (r.value !== undefined) state.value = op.shapeValue ? op.shapeValue(r.value) : r.value;
        try {
          const follow = op.followUp?.(r);
          if (follow) state.followUpPlanToken = follow;
          if (r.value !== undefined && op.attribution) entry.attribution = op.attribution(r.value);
        } catch {
          // attribution / follow-up are best effort: the report stands either way
        }
        // the status flips last, so a waiter never sees a final status without its report / value / follow-up
        state.status = r.report.status;
      })
      .catch(() => {
        // `done` never rejects (OperationManager contract); the hold is released whatever happens
        state.status = "failed";
      })
      .finally(() => {
        entry.finishedAt = this.#now();
        onSettled();
        this.#prune();
      });
    this.#entries.set(op.operationId, entry);
    this.#prune();
    return this.#snapshot(entry);
  }

  #snapshot(e: Entry): OperationState {
    if (e.state.status === "running") e.state.progress = progressOf(e.op.events());
    return structuredClone(e.state);
  }

  /** The current state, or null for an unknown / expired handle. */
  get(id: string): OperationState | null {
    this.#prune();
    const e = this.#entries.get(id);
    return e ? this.#snapshot(e) : null;
  }

  /** The §5 attribution of a finished operation's value (empty while running or when it has none). */
  attribution(id: string): Attribution[] {
    return structuredClone(this.#entries.get(id)?.attribution ?? []);
  }

  /**
   * Waits up to `waitMs` (wall time) for the operation to settle; `signal` only stops the wait. `onProgress` receives
   * the progress events that arrive during the wait (a request with a `progressToken`).
   */
  async wait(
    id: string,
    waitMs: number,
    signal?: AbortSignal,
    onProgress?: (e: ProgressEvent) => void,
  ): Promise<OperationState | null> {
    this.#prune();
    const e = this.#entries.get(id);
    if (!e) return null;
    if (e.state.status === "running" && waitMs > 0 && !signal?.aborted) {
      let unsubscribe: (() => void) | undefined;
      if (onProgress && e.op.subscribe) {
        try {
          unsubscribe = e.op.subscribe(onProgress);
        } catch {
          unsubscribe = undefined;
        }
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, waitMs);
        t.unref?.();
        const onAbort = () => done();
        signal?.addEventListener("abort", onAbort, { once: true });
        function done() {
          clearTimeout(t);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }
        void e.settled.then(done);
      });
      unsubscribe?.();
    }
    return this.#snapshot(e);
  }

  /** Cancels a running operation; false when unknown or already finished. */
  cancel(id: string): boolean {
    const e = this.#entries.get(id);
    if (e?.state.status !== "running") return false;
    return e.op.cancel();
  }

  /** Shutdown (§3): cancels every running operation. */
  cancelAll(): void {
    for (const e of this.#entries.values()) if (e.state.status === "running") e.op.cancel();
  }

  /** Running operations (tests, shutdown). */
  get running(): number {
    return [...this.#entries.values()].filter((e) => e.state.status === "running").length;
  }

  /** Every entry the table holds (tests: the bounds). */
  get size(): number {
    this.#prune();
    return this.#entries.size;
  }

  /** Snapshots of every entry, oldest first (tests: an operation whose starting call was cancelled). */
  states(): OperationState[] {
    this.#prune();
    return [...this.#entries.values()].map((e) => this.#snapshot(e));
  }

  #prune(): void {
    const now = this.#now();
    const finished = [...this.#entries.values()]
      .filter((e) => e.finishedAt !== null)
      .sort((a, b) => (a.finishedAt as number) - (b.finishedAt as number));
    for (const e of finished) {
      if ((e.finishedAt as number) <= now - KEEP_FINISHED_MS) this.#entries.delete(e.op.operationId);
    }
    const left = finished.filter((e) => this.#entries.has(e.op.operationId));
    for (const e of left.slice(0, Math.max(0, left.length - MAX_FINISHED))) this.#entries.delete(e.op.operationId);
  }
}
