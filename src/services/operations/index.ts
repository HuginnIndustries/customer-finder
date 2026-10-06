// spec-M20 services/operations — OperationManager: operation ids, AbortControllers, locks (global discovery lock,
// per-prospect locks, the single import/re-classification lock), progress events, deadlines and late-result fencing
// (spec-R140…R145, R258; R-SEM-11, R-SEM-12). Layer S0: imports domain and ports only.
import type { ErrorKind, OperationReport } from "../../domain/model/index.js";
import { isServiceError, ServiceError } from "../../domain/model/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import type { Clock } from "../../ports/clock.js";
import type { IdGen } from "../../ports/ids.js";
import type { Logger } from "../../ports/logger.js";

export type OperationKind =
  | "discover"
  | "find_contacts"
  | "draft"
  | "test_llm"
  | "test_search"
  | "geocode"
  | "dataset_import"
  | "extract_import"
  | "csv_import"
  | "reclassify"
  | "suggest_types";

/** Overall deadlines (spec-R140; A01 spec-R258). */
export const OPERATION_DEADLINES_MS: Readonly<Record<OperationKind, number>> = {
  discover: 10 * 60_000,
  find_contacts: 3 * 60_000,
  draft: 3 * 60_000,
  test_llm: 60_000,
  test_search: 60_000,
  geocode: 30_000,
  dataset_import: 2 * 3_600_000,
  extract_import: 2 * 3_600_000,
  csv_import: 10 * 60_000,
  reclassify: 10 * 60_000,
  suggest_types: 3 * 60_000,
};

/** Lock keys (spec-R065 one discovery, spec-R070 per prospect, spec-R258 one import or re-classification). */
export const LOCK_DISCOVERY = "discovery";
export const LOCK_IMPORT = "import";
export const prospectLock = (prospectId: number): string => `prospect:${prospectId}`;

export const BUSY_MESSAGE = "Another operation of this kind is running — wait for it to finish or cancel it";
export const KEEP_FINISHED_MS = 3_600_000;
export const MAX_FINISHED = 50;

export interface ProgressEvent {
  seq: number;
  at: string;
  event: string;
  data?: Record<string, unknown>;
}

export interface OperationContext {
  readonly id: string;
  readonly kind: OperationKind;
  /** Aborted on cancel and at the deadline; every adapter call and every write checks it (spec-R141, R144). */
  readonly signal: AbortSignal;
  progress(event: string, data?: Record<string, unknown>): void;
  /** Throws a `cancelled` / `timeout` ServiceError when the operation was aborted (fencing before a write). */
  checkpoint(): void;
}

export interface OperationResult<T = unknown> {
  report: OperationReport;
  value?: T;
}

export interface OperationInfo {
  id: string;
  kind: OperationKind;
  state: "running" | "finished";
  startedAt: string;
  finishedAt: string | null;
  report: OperationReport | null;
  value: unknown;
}

interface Entry {
  info: OperationInfo;
  controller: AbortController;
  /** Stops the deadline timer once the operation is final. */
  timer: AbortController;
  locks: string[];
  events: ProgressEvent[];
  listeners: Set<(e: ProgressEvent) => void>;
  finishedAtMs: number | null;
  finishSeq: number;
  abortReason: "cancelled" | "timeout" | null;
}

export function emptyReport(status: OperationReport["status"]): OperationReport {
  return { status, counts: {}, steps: [], warnings: [] };
}

export function failedReport(kind: ErrorKind, message: string, step = "operation"): OperationReport {
  return {
    status: kind === "cancelled" ? "cancelled" : "failed",
    counts: {},
    steps: [{ step, outcome: kind === "cancelled" ? "cancelled" : "error", message }],
    warnings: [],
    error: { kind, message },
  };
}

const FINAL_EVENT: Readonly<Record<OperationReport["status"], string>> = {
  succeeded: "done",
  empty: "done",
  needs_confirmation: "done",
  failed: "failed",
  cancelled: "cancelled",
};

export class OperationManager {
  readonly #ops = new Map<string, Entry>();
  readonly #locks = new Map<string, string>();
  readonly #clock: Clock;
  readonly #ids: IdGen;
  readonly #logger: Logger | undefined;
  readonly #redactor: Redactor | undefined;
  readonly #maxFinished: number;
  readonly #keepFinishedMs: number;
  #finishCounter = 0;

  constructor(deps: {
    clock: Clock;
    ids: IdGen;
    logger?: Logger;
    redactor?: Redactor;
    maxFinished?: number;
    keepFinishedMs?: number;
  }) {
    this.#clock = deps.clock;
    this.#ids = deps.ids;
    this.#logger = deps.logger;
    this.#redactor = deps.redactor;
    this.#maxFinished = deps.maxFinished ?? MAX_FINISHED;
    this.#keepFinishedMs = deps.keepFinishedMs ?? KEEP_FINISHED_MS;
  }

  /** True while an unfinished operation holds `key`. */
  isLocked(key: string): boolean {
    return this.#locks.has(key);
  }

  /** The operation currently holding `key`, if any. */
  lockHolder(key: string): string | null {
    return this.#locks.get(key) ?? null;
  }

  /**
   * Starts an operation. Locks are taken synchronously: a held lock → `ServiceError("operation_busy")` (409) and
   * nothing starts. The returned `done` never rejects: it resolves with the final report once the operation's
   * function settles or — whichever comes first — it is cancelled or passes its deadline (no unbounded await).
   */
  start<T>(
    kind: OperationKind,
    run: (ctx: OperationContext) => Promise<OperationResult<T>>,
    opts: { locks?: readonly string[]; deadlineMs?: number } = {},
  ): { operationId: string; done: Promise<OperationResult<T>> } {
    const locks = [...new Set(opts.locks ?? [])];
    for (const k of locks) {
      if (this.#locks.has(k)) throw new ServiceError("operation_busy", BUSY_MESSAGE, { details: { lock: k } });
    }
    const id = this.#ids.uuid();
    for (const k of locks) this.#locks.set(k, id);
    const e: Entry = {
      info: {
        id,
        kind,
        state: "running",
        startedAt: this.#clock.nowIso(),
        finishedAt: null,
        report: null,
        value: undefined,
      },
      controller: new AbortController(),
      timer: new AbortController(),
      locks,
      events: [],
      listeners: new Set(),
      finishedAtMs: null,
      finishSeq: 0,
      abortReason: null,
    };
    this.#ops.set(id, e);
    const signal = e.controller.signal;
    const ctx: OperationContext = {
      id,
      kind,
      signal,
      progress: (event, data) => this.#emit(e, event, data),
      checkpoint: () => {
        if (signal.aborted) {
          throw e.abortReason === "timeout"
            ? new ServiceError("timeout", this.#timeoutMessage(kind, opts.deadlineMs))
            : new ServiceError("cancelled", "Cancelled");
        }
      },
    };
    const deadline = opts.deadlineMs ?? OPERATION_DEADLINES_MS[kind];
    const aborted = new Promise<OperationResult<T>>((resolve) => {
      const onAbort = () =>
        resolve({
          report:
            e.abortReason === "timeout"
              ? failedReport("timeout", this.#timeoutMessage(kind, deadline), kind)
              : failedReport("cancelled", "Cancelled", kind),
        });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    this.#clock.sleep(deadline, e.timer.signal).then(
      () => this.#abort(e, "timeout"),
      () => undefined,
    );
    const work = (async (): Promise<OperationResult<T>> => {
      try {
        return await run(ctx);
      } catch (err) {
        return { report: this.#errorReport(err, kind, e) };
      }
    })();
    const done = Promise.race([work, aborted]).then((r) => this.#finish(e, r));
    return { operationId: id, done };
  }

  /** Cancels a running operation (spec-R141); returns false when unknown or already finished. */
  cancel(id: string): boolean {
    const e = this.#ops.get(id);
    if (e?.info.state !== "running") return false;
    if (!e) return false;
    this.#abort(e, "cancelled");
    return true;
  }

  /** Cancels every running operation (shutdown, spec-R159). */
  cancelAll(): void {
    for (const e of this.#ops.values()) if (e.info.state === "running") this.#abort(e, "cancelled");
  }

  get(id: string): OperationInfo | null {
    this.#prune();
    const e = this.#ops.get(id);
    return e ? { ...e.info } : null;
  }

  list(): OperationInfo[] {
    this.#prune();
    return [...this.#ops.values()].map((e) => ({ ...e.info }));
  }

  events(id: string): ProgressEvent[] {
    return [...(this.#ops.get(id)?.events ?? [])];
  }

  /** Subscribes to progress events; returns the unsubscribe function. */
  subscribe(id: string, cb: (e: ProgressEvent) => void): () => void {
    const e = this.#ops.get(id);
    if (!e) return () => undefined;
    e.listeners.add(cb);
    return () => e.listeners.delete(cb);
  }

  #timeoutMessage(kind: OperationKind, deadlineMs?: number): string {
    const ms = deadlineMs ?? OPERATION_DEADLINES_MS[kind];
    return `Timed out after ${Math.round(ms / 1000)} s`;
  }

  #abort(e: Entry, reason: "cancelled" | "timeout"): void {
    if (e.info.state !== "running" || e.controller.signal.aborted) return;
    e.abortReason = reason;
    e.controller.abort(reason);
  }

  #emit(e: Entry, event: string, data?: Record<string, unknown>): void {
    const ev: ProgressEvent = { seq: e.events.length + 1, at: this.#clock.nowIso(), event };
    if (data !== undefined) ev.data = data;
    e.events.push(ev);
    for (const l of e.listeners) {
      try {
        l(ev);
      } catch {
        // a broken listener never breaks the operation
      }
    }
  }

  #errorReport(err: unknown, kind: OperationKind, e: Entry): OperationReport {
    if (isServiceError(err)) return failedReport(err.kind, this.#clean(err.message), kind);
    if (e.controller.signal.aborted) {
      return e.abortReason === "timeout"
        ? failedReport("timeout", this.#timeoutMessage(kind), kind)
        : failedReport("cancelled", "Cancelled", kind);
    }
    const msg = this.#clean(err instanceof Error ? err.message : String(err));
    this.#logger?.error("operation.crashed", { kind, message: msg });
    return failedReport("internal", `Internal error: ${msg}`, kind);
  }

  #clean(s: string): string {
    return this.#redactor ? this.#redactor.redact(s) : s;
  }

  /** The report with `error.message`, every step message and every warning redacted (idempotent). */
  #redactReport(r: OperationReport): OperationReport {
    if (!this.#redactor) return r;
    const out: OperationReport = {
      ...r,
      steps: r.steps.map((st) => ({ ...st, message: this.#clean(st.message) })),
      warnings: r.warnings.map((w) => this.#clean(w)),
    };
    if (r.error) out.error = { ...r.error, message: this.#clean(r.error.message) };
    return out;
  }

  #finish<T>(e: Entry, r: OperationResult<T>): OperationResult<T> {
    if (e.info.state === "finished") return { report: e.info.report as OperationReport, value: e.info.value as T };
    // An operation that was aborted reports cancelled/timeout even when its function returned something later.
    let result = r;
    if (e.controller.signal.aborted && r.report.status !== "cancelled" && r.report.status !== "failed") {
      result = {
        report:
          e.abortReason === "timeout"
            ? failedReport("timeout", this.#timeoutMessage(e.info.kind), e.info.kind)
            : failedReport("cancelled", "Cancelled", e.info.kind),
      };
    }
    // Defence in depth (review A02 F3): every report text leaves through the redactor, whatever the service did.
    result = { ...result, report: this.#redactReport(result.report) };
    e.timer.abort();
    e.info.state = "finished";
    e.info.finishedAt = this.#clock.nowIso();
    e.info.report = result.report;
    e.info.value = result.value;
    e.finishedAtMs = this.#clock.now().getTime();
    e.finishSeq = ++this.#finishCounter;
    for (const k of e.locks) if (this.#locks.get(k) === e.info.id) this.#locks.delete(k);
    this.#emit(e, FINAL_EVENT[result.report.status], { status: result.report.status });
    e.listeners.clear();
    this.#prune();
    return result;
  }

  /** Finished operations are kept 1 h, at most 50 (spec-R145). */
  #prune(): void {
    const now = this.#clock.now().getTime();
    const finished = [...this.#ops.values()]
      .filter((x) => x.finishedAtMs !== null)
      .sort((a, b) => (b.finishedAtMs as number) - (a.finishedAtMs as number) || b.finishSeq - a.finishSeq);
    finished.forEach((x, i) => {
      if (i >= this.#maxFinished || now - (x.finishedAtMs as number) > this.#keepFinishedMs)
        this.#ops.delete(x.info.id);
    });
  }
}

/**
 * Runs `fn` over `items` with at most `limit` in flight (spec-R055 `budgets.concurrency`), preserving input order in
 * the result. Stops starting new items once `signal` aborts (items not started resolve to `undefined`).
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<(R | undefined)[]> {
  const out: (R | undefined)[] = new Array(items.length).fill(undefined);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal?.aborted) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
