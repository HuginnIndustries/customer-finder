// spec-M35 web/api — the only door to the local HTTP API (spec-M34). Same-origin `fetch` with the session cookie,
// the per-session CSRF token in `X-CSRF-Token` on every state-changing request (kept in sessionStorage only, spec-M35),
// JSON bodies only (the CSV upload is the single `text/csv` exception, spec-R156), the error envelope of spec-R157
// mapped to `ApiError`, and operation progress over SSE (spec-R160) read from a streamed `fetch` (connect-src 'self';
// no EventSource needed) with a polling fallback. Cancels on view close use `keepalive` (spec-R142).
import type { ErrorEnvelope, OperationInfo, OperationReport, ProgressEvent } from "../../src/server/api-types.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
    readonly fields: { path: string; message: string }[] = [],
    readonly existingId?: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The final state of an operation: the SSE final event name (`done` | `failed` | `cancelled`) and its payload. */
export interface OperationFinal<T = unknown> {
  event: "done" | "failed" | "cancelled";
  report: OperationReport | null;
  value: T | null;
}

export interface Download {
  blob: Blob;
  fileName: string;
  /** `X-Export-Notice` (URL-encoded on the wire): the ODbL warning of spec-R253, shown before saving. */
  notice: string | null;
}

const CSRF_KEY = "customer-finder.csrf";
const FINAL = new Set(["done", "failed", "cancelled"]);

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export class Api {
  #csrf: string | null = null;
  readonly #fetch: FetchLike;
  readonly #storage: Storage | null;
  /** Milliseconds between polls when SSE streaming is unavailable. */
  pollMs = 250;

  constructor(fetchImpl?: FetchLike, storage: Storage | null = sessionStore()) {
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init));
    this.#storage = storage;
    this.#csrf = storage?.getItem(CSRF_KEY) ?? null;
  }

  /** `GET /api/v1/session` (also refreshes the CSRF token). */
  async session(): Promise<{ csrfToken: string; version: string; schemaVersion: number }> {
    const s = await this.request<{ csrfToken: string; version: string; schemaVersion: number }>(
      "GET",
      "/api/v1/session",
    );
    this.#csrf = s.csrfToken;
    this.#storage?.setItem(CSRF_KEY, s.csrfToken);
    return s;
  }

  async #token(): Promise<string> {
    if (this.#csrf) return this.#csrf;
    return (await this.session()).csrfToken;
  }

  async #send(method: string, path: string, init: RequestInit, retried = false): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (method !== "GET" && method !== "HEAD") headers.set("X-CSRF-Token", await this.#token());
    const res = await this.#fetch(path, { ...init, method, headers, credentials: "same-origin" });
    if (res.status === 403 && !retried && method !== "GET" && method !== "HEAD") {
      // a token from an earlier server start (sessionStorage survives a reload): refresh once
      const body = await res
        .clone()
        .json()
        .catch(() => null);
      if ((body as ErrorEnvelope | null)?.error?.message?.includes("CSRF")) {
        this.#csrf = null;
        this.#storage?.removeItem(CSRF_KEY);
        return this.#send(method, path, init, true);
      }
    }
    if (!res.ok) throw await toError(res);
    return res;
  }

  /** A JSON request; `undefined` for 204. */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { signal?: AbortSignal; keepalive?: boolean } = {},
  ): Promise<T> {
    const init: RequestInit = {};
    if (opts.signal) init.signal = opts.signal;
    if (opts.keepalive) init.keepalive = true;
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "Content-Type": "application/json" };
    }
    const res = await this.#send(method, path, init);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  get<T>(path: string, opts?: { signal?: AbortSignal }): Promise<T> {
    return this.request<T>("GET", path, undefined, opts);
  }
  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }
  put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PUT", path, body);
  }
  patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PATCH", path, body);
  }
  del<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("DELETE", path, body);
  }

  /** An export attachment (spec-R253: the notice travels in `X-Export-Notice`). */
  async download(path: string): Promise<Download> {
    const res = await this.#send("GET", path, {});
    const cd = res.headers.get("content-disposition") ?? "";
    const m = /filename="([^"]+)"/.exec(cd);
    const raw = res.headers.get("x-export-notice");
    let notice: string | null = null;
    if (raw) {
      try {
        notice = decodeURIComponent(raw);
      } catch {
        notice = raw;
      }
    }
    return { blob: await res.blob(), fileName: m?.[1] ?? "export", notice };
  }

  /** `POST /api/v1/imports/csv` — the raw file as `text/csv` (spec-R156 exception). */
  async uploadCsv<T>(file: Blob, fileName: string): Promise<T> {
    const res = await this.#send("POST", "/api/v1/imports/csv", {
      body: file,
      headers: { "Content-Type": "text/csv", "X-File-Name": fileName.replace(/[^\w .()-]/g, "_").slice(0, 200) },
    });
    return (await res.json()) as T;
  }

  /** Cancels an operation; `keepalive` lets it leave even while the view unloads (spec-R142). Never throws. */
  cancel(operationId: string): void {
    void this.request("POST", `/api/v1/operations/${encodeURIComponent(operationId)}/cancel`, undefined, {
      keepalive: true,
    }).catch(() => undefined);
  }

  /**
   * Follows an operation to its end: progress events over SSE (`GET …/events`), then the final event. Falls back to
   * polling `GET /operations/:id` when the stream cannot be read. `signal` stops watching (it does not cancel).
   */
  async watch<T = unknown>(
    operationId: string,
    onProgress: (e: ProgressEvent) => void = () => {},
    signal?: AbortSignal,
  ): Promise<OperationFinal<T>> {
    const id = encodeURIComponent(operationId);
    try {
      const res = await this.#send("GET", `/api/v1/operations/${id}/events`, signal ? { signal } : {});
      const reader = res.body?.getReader();
      if (reader) {
        const final = await readSse<T>(reader, onProgress, signal);
        if (final) return final;
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      if (e instanceof ApiError && e.status !== 404 && e.status < 500) throw e;
    }
    return this.#poll<T>(id, signal);
  }

  async #poll<T>(id: string, signal?: AbortSignal): Promise<OperationFinal<T>> {
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const info = await this.get<OperationInfo>(`/api/v1/operations/${id}`, signal ? { signal } : {});
      if (info.state === "finished") {
        const status = info.report?.status;
        const event = status === "failed" ? "failed" : status === "cancelled" ? "cancelled" : "done";
        return { event, report: info.report, value: (info.value ?? null) as T | null };
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }
}

async function toError(res: Response): Promise<ApiError> {
  let env: ErrorEnvelope | null = null;
  try {
    env = (await res.json()) as ErrorEnvelope;
  } catch {
    env = null;
  }
  const e = env?.error;
  if (!e) return new ApiError(res.status, "http", `Request failed (HTTP ${res.status})`);
  return new ApiError(res.status, e.kind, e.message, e.fields ?? [], env?.existingId, e.details);
}

/** Parses an SSE stream (`event:` / `data:` / blank line) until a final event; null when it ends without one. */
async function readSse<T>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onProgress: (e: ProgressEvent) => void,
  signal?: AbortSignal,
): Promise<OperationFinal<T> | null> {
  const decoder = new TextDecoder();
  let buf = "";
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (value) buf += decoder.decode(value, { stream: true });
      let cut = buf.search(/\r?\n\r?\n/);
      while (cut >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut).replace(/^\r?\n\r?\n/, "");
        let event = "message";
        const data: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        const payload = data.length > 0 ? (JSON.parse(data.join("\n")) as unknown) : null;
        if (FINAL.has(event)) {
          const p = (payload ?? {}) as { report?: OperationReport | null; value?: T | null };
          await reader.cancel().catch(() => undefined);
          return { event: event as OperationFinal["event"], report: p.report ?? null, value: p.value ?? null };
        }
        if (event === "progress" && payload) onProgress(payload as ProgressEvent);
        cut = buf.search(/\r?\n\r?\n/);
      }
      if (done) return null;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Saves a Blob as a file through a temporary object URL (no navigation, CSP-neutral). */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** Human text for any thrown value. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const f = e.fields.map((x) => `${x.path}: ${x.message}`).join("; ");
    return f && !e.message.includes(f) ? `${e.message} (${f})` : e.message;
  }
  if (e instanceof Error) return e.message;
  return String(e);
}
