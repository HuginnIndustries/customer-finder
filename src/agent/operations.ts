// A06 D066 agent/operations — what the tool core knows of the operations its calls start (A05 §7.5, D055; spec-R271;
// moved from mcp/operations and mcp/tools in MS22a): the `OperationState` shape, a started operation as the core hands
// it to the host's handle table (`TrackedOperation`), the table's contract (`AgentOperations` — the MCP shell's
// `OperationTable` implements it), the §6 outcome rule and the `waitMs` argument every operation-running tool takes.
import { z } from "zod";
import type { OperationReport } from "../domain/model/index.js";
import type { OperationResult, ProgressEvent } from "../services/operations/index.js";
import { OperationError } from "./envelope.js";
import type { Attribution } from "./schemas.js";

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

/**
 * The host's operation-handle table (§7.5): operations outlive the call (and the write App's lease) that started them,
 * so `operation_get` / `operation_cancel` find them by id.
 */
export interface AgentOperations {
  /** Refuses (`operation_busy`) past the running-operation cap; called right before an operation starts. */
  admit(): void;
  /** Tracks a started operation; `onSettled` runs once it settles (the write hold's release). */
  track(op: TrackedOperation, onSettled: () => void): OperationState;
  /** The current state, or null for an unknown / expired handle. */
  get(id: string): OperationState | null;
  /** Waits up to `waitMs` for the operation to settle; `signal` only stops the wait; `onProgress` gets its events. */
  wait(
    id: string,
    waitMs: number,
    signal?: AbortSignal,
    onProgress?: (e: ProgressEvent) => void,
  ): Promise<OperationState | null>;
  /** Cancels a running operation; false when unknown or already finished. */
  cancel(id: string): boolean;
  /** The §5 attribution of a finished operation's value (empty while running or when it has none). */
  attribution(id: string): Attribution[];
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

export const UNKNOWN_OPERATION_MESSAGE = "Unknown or expired operation handle — plan again";

/** The untrusted parts of an `OperationState` (progress data, report texts, the value). */
export const OPERATION_UNTRUSTED = [
  "/progress/*/data",
  // review R8: a step name can carry a query (`search: <query>`)
  "/report/steps/*/step",
  "/report/steps/*/message",
  "/report/warnings/*",
  "/report/error/message",
  "/value",
] as const;

/** §7.5: how long an operation-running call waits by default, and at most (Hermes's tool timeout is 120 s). */
export const DEFAULT_WAIT_MS = 25_000;
export const MAX_WAIT_MS = 100_000;
export const WaitMsSchema = z.number().int().min(0).max(MAX_WAIT_MS).default(DEFAULT_WAIT_MS);
