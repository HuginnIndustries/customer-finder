// spec-M34 server/routes — shared route helpers.
import type { Context, Hono } from "hono";
import type { App } from "../../app/container.js";
import type { OperationResult } from "../../services/operations/index.js";
import { HttpError } from "../body.js";
import type { Env } from "../security.js";
import type { SessionStore } from "../session.js";
import type { UploadRegistry } from "../uploads.js";

export type Api = Hono<Env>;

export interface RouteDeps {
  app: App;
  sessions: SessionStore;
  /** Uploaded CSV files by upload id (`imports/<uuid>.csv`); expire after 24 h (A04 F7). */
  uploads: UploadRegistry;
}

/** `202 {operationId}` for an operation (progress over SSE, final report via GET /operations/:id). */
export function accepted(c: Context, start: { operationId: string; done: Promise<OperationResult<unknown>> }) {
  void start.done;
  return c.json({ operationId: start.operationId }, 202);
}

/** A positive integer path parameter or 404. */
export function idParam(c: Context, name: string): number {
  const v = c.req.param(name) ?? "";
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < 1) {
    throw new HttpError(404, "not_found", "Not found");
  }
  return Number(v);
}

export function intQuery(c: Context, name: string, def: number, max: number): number {
  const v = c.req.query(name);
  if (v === undefined || v === "") return def;
  if (!/^\d+$/.test(v))
    throw new HttpError(422, "validation", `${name} must be a positive integer`, [{ path: name, message: "Integer" }]);
  return Math.min(Math.max(Number(v), 1), max);
}

export function boolQuery(c: Context, name: string): boolean {
  const v = c.req.query(name);
  return v === "true" || v === "1";
}

export function encodeCursor(v: unknown): string {
  return Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
}

export function decodeCursor<T>(c: Context, check: (v: unknown) => v is T): T | undefined {
  const raw = c.req.query("cursor");
  if (!raw) return undefined;
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (check(v)) return v;
  } catch {
    // fall through
  }
  throw new HttpError(422, "validation", "Invalid cursor", [{ path: "cursor", message: "Invalid" }]);
}

export const isCreatedCursor = (v: unknown): v is { createdAt: string; id: number } =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { createdAt?: unknown }).createdAt === "string" &&
  typeof (v as { id?: unknown }).id === "number";
