// A06 D066 agent/envelope — the DATA of the result envelope (A05 §5, D053) and the error mapping (§6, D054), moved from
// mcp/envelope in MS22a; SDK-free, so any shell that runs the tool core builds the same objects:
// - success: `{ok: true, data, untrusted, attribution, warnings}`; `untrusted` lists RFC 6901 pointers into `data`
//   (with `*` for any array index) of every value that came from outside the user's own hand;
// - error: `{ok: false, error: {kind, message, fields?, details?, exitCode, httpStatus, operationId?}, untrusted}`;
//   `untrusted` points into `error` (review R18);
// - an unexpected exception becomes `internal` with its message only (redacted by the shell) and no stack (§6);
// - `redactDeep`: every string (keys included) of an envelope through a redactor. The MCP shell's result builder
//   (mcp/envelope) stays the one redaction choke point (spec-R265): these builders return plain, unredacted objects.
import type { z } from "zod";
import {
  type ErrorKind,
  exitCodeOfKind,
  exitCodeOfReport,
  type FieldErrorDetail,
  isServiceError,
  type OperationReport,
  ServiceError,
} from "../domain/model/index.js";
import type { Redactor } from "../domain/redact/index.js";
import type { Attribution, ErrorBody } from "./schemas.js";

export const INTERNAL_MESSAGE = "Internal error";

/** Every string (and object key) of a JSON value through the redactor; the value keeps its shape. */
export function redactDeep<T>(value: T, redactor: Redactor): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactor.redact(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (x === undefined) continue;
        out[redactor.redact(k)] = walk(x);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

export interface OkPayload<D> {
  data: D;
  untrusted: readonly string[];
  attribution?: readonly Attribution[];
  warnings?: readonly string[];
}

/** The success envelope (§5), unredacted. */
export function okEnvelope<D>(p: OkPayload<D>): Record<string, unknown> {
  return {
    ok: true,
    data: p.data,
    untrusted: [...p.untrusted],
    attribution: [...(p.attribution ?? [])],
    warnings: [...(p.warnings ?? [])],
  };
}

/**
 * A ServiceError raised for an operation (A05 §6: `failed` / `cancelled` operation results are `isError`): the error
 * body carries its `operationId`.
 */
export class OperationError extends ServiceError {
  readonly operationId: string;
  /** The final report: its exit code is `exitCodeOfReport` (review R11 — the CLI's mapping, one place). */
  readonly report: OperationReport | undefined;
  constructor(
    kind: ErrorKind,
    message: string,
    operationId: string,
    opts: { details?: Record<string, unknown>; fields?: FieldErrorDetail[]; report?: OperationReport } = {},
  ) {
    const { report, ...rest } = opts;
    super(kind, message, rest);
    this.operationId = operationId;
    this.report = report;
  }
}

/**
 * The §6 exit code of an error: the CLI's `exitCodeOfReport` for an operation that ended failed / cancelled (e.g.
 * `no_data_source` in a failed report → 1, as `customer-finder contacts find` exits), else the kind's.
 */
export function exitCodeOf(e: ServiceError): number {
  return e instanceof OperationError && e.report ? exitCodeOfReport(e.report) : exitCodeOfKind(e.kind);
}

/** Any thrown value → the §6 error body (kind, message, fields, details, exit code, HTTP status). */
export function errorBody(e: unknown, opts: { operationId?: string } = {}): ErrorBody {
  const operationId = opts.operationId ?? (e instanceof OperationError ? e.operationId : undefined);
  if (isServiceError(e)) {
    const body: ErrorBody = {
      kind: e.kind,
      message: e.message || e.kind,
      exitCode: exitCodeOf(e),
      httpStatus: e.httpStatus,
    };
    if (e.fields && e.fields.length > 0) body.fields = e.fields.map((f) => ({ path: f.path, message: f.message }));
    if (e.details) body.details = JSON.parse(JSON.stringify(e.details)) as Record<string, unknown>;
    if (operationId) body.operationId = operationId;
    return body;
  }
  // an unexpected exception: its message only (redacted by the result builder), never the stack (§6)
  const message = e instanceof Error && e.message ? e.message : INTERNAL_MESSAGE;
  const body: ErrorBody = { kind: "internal", message, exitCode: exitCodeOfKind("internal"), httpStatus: 500 };
  if (operationId) body.operationId = operationId;
  return body;
}

/**
 * Review R18: the `untrusted` pointers of an error envelope, into `error`: the message (provider errors, fetched text,
 * stored values a refusal names), `details` (an operation's progress and report, a refused plan) and the field
 * messages. `kind`, `exitCode`, `httpStatus`, `operationId` and field paths are the app's own.
 */
export function errorUntrusted(body: ErrorBody): string[] {
  return [
    "/message",
    ...(body.details !== undefined ? ["/details"] : []),
    ...(body.fields !== undefined ? ["/fields/*/message"] : []),
  ];
}

/** The error envelope (§6) of any thrown value, unredacted. */
export function errorEnvelope(e: unknown, opts: { operationId?: string } = {}): Record<string, unknown> {
  const error = errorBody(e, opts);
  return { ok: false, error, untrusted: errorUntrusted(error) };
}

/** The pointers (into `data`) of the per-item errors of a §5 batch result (review R18). */
export const BATCH_ERROR_UNTRUSTED = [
  "/results/*/error/message",
  "/results/*/error/details",
  "/results/*/error/fields/*/message",
] as const;

/** Argument validation (V4, §6 row 1): a zod failure → `validation` (exit 2) with one field entry per issue. */
export function argumentError(tool: string, error: z.ZodError): ServiceError {
  const fields: FieldErrorDetail[] = error.issues.map((i) => ({
    path: i.path.map(String).join("."),
    message: i.message,
  }));
  return new ServiceError("validation", `Invalid arguments for ${tool}`, { fields });
}

/** A ServiceError of `kind` (helper for the tools). */
export function serviceError(kind: ErrorKind, message: string, fields?: FieldErrorDetail[]): ServiceError {
  return new ServiceError(kind, message, fields ? { fields } : {});
}
