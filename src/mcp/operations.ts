// A05 spec-M51 mcp/operations — the shell's operation table (§7.5, D055), as far as MS21c needs it for `csv_import`
// (the only local write tool that runs as an operation):
// - an operation started by a tool call is tracked here with its write-slot hold; the hold is released when the
//   operation settles (§4: the slot stays open "for the operation's whole run");
// - `wait(id, waitMs)` returns the `OperationState` once the operation settles or when `waitMs` passes
//   (`status: "running"`); the table outlives the write slot's App, so finished states stay readable (1 h, ≤ 50
//   finished entries, spec-R145 parity; running entries are never dropped);
// - `cancel(id)` aborts a running operation (`operation_cancel`; cancelling the call that started it does the same);
// - `cancelAll()` at shutdown (§3).
// MS21d hook: the egress tools register their operations here the same way, and `operation_get` / `operation_cancel`
// already read this table. Plan tokens, consent and `followUpPlanToken` are MS21d's.
import type { OperationReport } from "../domain/model/index.js";
import type { OperationResult, ProgressEvent } from "../services/operations/index.js";
import { OperationError } from "./envelope.js";

export const KEEP_FINISHED_MS = 3_600_000;
export const MAX_FINISHED = 50;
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
}

export interface TrackedOperation {
  operationId: string;
  kind: string;
  done: Promise<OperationResult<unknown>>;
  /** Aborts the operation (the App's OperationManager); false when it already finished. */
  cancel(): boolean;
  /** The operation's progress events so far (read while its App is open). */
  events(): readonly ProgressEvent[];
  /** Shapes the value for the client (e.g. caps id lists); identity by default. */
  shapeValue?: (value: unknown) => unknown;
}

interface Entry {
  op: TrackedOperation;
  state: OperationState;
  settled: Promise<void>;
  finishedAt: number | null;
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
  throw new OperationError(kind, message, state.operationId, { details: { operation: state } });
}

export class OperationTable {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  /** Tracks a started operation; `onSettled` runs once it settles (the write-slot hold's release). */
  track(op: TrackedOperation, onSettled: () => void): OperationState {
    const state: OperationState = { operationId: op.operationId, kind: op.kind, status: "running", progress: [] };
    const entry: Entry = { op, state, finishedAt: null, settled: Promise.resolve() };
    entry.settled = op.done.then(
      (r) => {
        state.progress = progressOf(op.events());
        state.status = r.report.status;
        state.report = r.report;
        if (r.value !== undefined) state.value = op.shapeValue ? op.shapeValue(r.value) : r.value;
        entry.finishedAt = this.#now();
        onSettled();
        this.#prune();
      },
      () => {
        // `done` never rejects (OperationManager contract); release the hold whatever happens
        state.status = "failed";
        entry.finishedAt = this.#now();
        onSettled();
      },
    );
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

  /** Waits up to `waitMs` (wall time) for the operation to settle; `signal` only stops the wait. */
  async wait(id: string, waitMs: number, signal?: AbortSignal): Promise<OperationState | null> {
    this.#prune();
    const e = this.#entries.get(id);
    if (!e) return null;
    if (e.state.status === "running" && waitMs > 0 && !signal?.aborted) {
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
