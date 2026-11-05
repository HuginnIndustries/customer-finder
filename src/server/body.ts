// spec-M34 server/body — request bodies (spec-R156): JSON only, at most 1 MiB (413), parsed and validated with zod
// (422 with field errors); the CSV upload streams `text/csv` to `<data dir>/imports/` (0600) up to 50 MiB.
import { randomUUID } from "node:crypto";
import { createWriteStream, rmSync } from "node:fs";
import path from "node:path";
import type { Context } from "hono";
import type { z } from "zod";

export const JSON_LIMIT = 1024 * 1024;
export const CSV_LIMIT = 50 * 1024 * 1024;

/** An HTTP error with the spec-R157 envelope. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
    readonly fields?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

const tooLarge = (limit: number) => new HttpError(413, "payload_too_large", `Body larger than ${limit} bytes`);

/**
 * Bounded "lingering" read of an over-limit body before the 413 is sent (MS16, full OS matrix): closing a socket with
 * unread request data makes macOS / Windows send a TCP reset that can destroy the 413 before the client reads it
 * ("write ECONNRESET" instead of the answer). The rest of the body is read and discarded — nothing beyond the cap is
 * kept — until it ends, DRAIN_LIMIT bytes in total, DRAIN_IDLE_MS without data, or DRAIN_TOTAL_MS; then the stream is
 * released and the 413 goes out.
 */
export const DRAIN_LIMIT = 64 * 1024 * 1024;
export const DRAIN_IDLE_MS = 250;
export const DRAIN_TOTAL_MS = 5_000;

async function discardRest(reader: ReadableStreamDefaultReader<Uint8Array>, already: number): Promise<void> {
  let total = already;
  const deadline = Date.now() + DRAIN_TOTAL_MS;
  const IDLE = Symbol("idle");
  try {
    while (total <= DRAIN_LIMIT && Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<typeof IDLE>((resolve) => {
        timer = setTimeout(() => resolve(IDLE), Math.min(DRAIN_IDLE_MS, Math.max(1, deadline - Date.now())));
      });
      const r = await Promise.race([reader.read(), idle]);
      clearTimeout(timer);
      if (r === IDLE) break;
      if (r.done) return;
      total += r.value.byteLength;
    }
  } catch {
    return;
  }
  await reader.cancel().catch(() => undefined);
}

/** A declared Content-Length above `limit`: refused without keeping anything (bounded drain first, see above). */
async function refuseDeclared(c: Context, limit: number, drain: boolean): Promise<never> {
  const body = c.req.raw.body;
  if (body && drain) await discardRest(body.getReader(), 0);
  throw tooLarge(limit);
}

/**
 * Reading options. `drain: false` (the agent route, PR #3 review P3-4): a body over the cap is cut off where it
 * crossed the cap — nothing more is read, and the caller's answer closes the connection — instead of the bounded
 * lingering drain above (which reads up to DRAIN_LIMIT more so a browser sees its 413). `idleMs` / `totalMs` (the
 * agent route, PR #3 final review R3-3, D082): no byte for `idleMs`, or the body not complete `totalMs` after the read
 * began, stops the read (the reader is released, nothing more is read) with a 408 `request_timeout`; the caller's
 * answer closes the connection.
 */
export interface ReadOptions {
  drain?: boolean;
  idleMs?: number;
  totalMs?: number;
}

/** R3-3: the 408 of a body read that stalled (`idle`) or ran past its deadline (`total`). */
export function bodyTimeout(which: "idle" | "total", ms: number): HttpError {
  return new HttpError(
    408,
    "request_timeout",
    which === "idle"
      ? `No body data for ${ms} ms — the request was dropped`
      : `The body did not arrive within ${ms} ms — the request was dropped`,
  );
}

const TIMED_OUT = Symbol("timed out");

/**
 * R3-3: `reader.read()` bounded by the idle timeout and the overall deadline of the read (either absent = unbounded).
 * On a timeout the reader's lock is released (its pending read is rejected; nothing more is read) and the 408 thrown.
 * An expired timer decides only after the event loop has polled for I/O once more (`setImmediate`): when the loop was
 * blocked past the timeout (a long synchronous step elsewhere in the process), bytes that arrived meanwhile are read
 * first instead of the body being judged stalled.
 */
function boundedReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts: ReadOptions,
): () => Promise<Awaited<ReturnType<typeof reader.read>>> {
  const { idleMs, totalMs } = opts;
  const deadline = totalMs === undefined ? null : Date.now() + totalMs;
  return async () => {
    const left = deadline === null ? Number.POSITIVE_INFINITY : deadline - Date.now();
    // past the deadline nothing more is read, even when bytes are waiting
    if (left <= 0) {
      reader.releaseLock();
      throw bodyTimeout("total", totalMs as number);
    }
    const wait = Math.min(idleMs ?? Number.POSITIVE_INFINITY, left);
    if (wait === Number.POSITIVE_INFINITY) return reader.read();
    const which = idleMs !== undefined && idleMs <= left ? "idle" : "total";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => setImmediate(() => resolve(TIMED_OUT)), wait);
    });
    try {
      const r = await Promise.race([reader.read(), timeout]);
      if (r !== TIMED_OUT) return r;
    } finally {
      clearTimeout(timer);
    }
    reader.releaseLock();
    throw bodyTimeout(which, which === "idle" ? (idleMs as number) : (totalMs as number));
  };
}

async function readCapped(c: Context, limit: number, opts: ReadOptions = {}): Promise<Uint8Array> {
  const drain = opts.drain ?? true;
  const len = c.req.header("content-length");
  if (len !== undefined && Number(len) > limit) await refuseDeclared(c, limit, drain);
  const body = c.req.raw.body;
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  const read = boundedReader(reader, opts);
  for (;;) {
    const { done, value } = await read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      chunks.length = 0; // nothing beyond the cap is kept
      if (drain) await discardRest(reader, total);
      else reader.releaseLock();
      throw tooLarge(limit);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const ch of chunks) {
    out.set(ch, o);
    o += ch.byteLength;
  }
  return out;
}

/**
 * P3-3: reads a body up to `limit` bytes and keeps none of it (a refused agent call whose answer must still arrive
 * cleanly: its body is consumed, so closing the connection resets nothing). Stops at the cap and — R3-3, with
 * `opts.idleMs` / `opts.totalMs` — when the body stalls or runs past its deadline (the reader is released; the
 * caller's answer then goes out and closes the connection).
 */
export async function discardBody(
  c: Context,
  limit: number,
  opts: Pick<ReadOptions, "idleMs" | "totalMs"> = {},
): Promise<void> {
  const body = c.req.raw.body;
  if (!body) return;
  const reader = body.getReader();
  const read = boundedReader(reader, opts);
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await read();
      if (done) return;
      total += value.byteLength;
      if (total > limit) break;
    }
  } catch {
    return;
  }
  reader.releaseLock();
}

/**
 * Parses and validates a JSON body; an absent body is `{}`. `limit`: the byte cap (default 1 MiB, spec-R156);
 * `opts.drain`: see ReadOptions.
 */
export async function readJson<T>(
  c: Context,
  schema: z.ZodType<T>,
  limit = JSON_LIMIT,
  opts: ReadOptions = {},
): Promise<T> {
  const bytes = await readCapped(c, limit, opts);
  let raw: unknown = {};
  if (bytes.byteLength > 0) {
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new HttpError(422, "validation", "The body is not valid JSON");
    }
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new HttpError(
      422,
      "validation",
      "Invalid request body",
      r.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
    );
  }
  return r.data;
}

/** Streams an upload into `dir` (mode 0600) with the 50 MiB cap; returns the file path and size. */
export async function streamUpload(c: Context, dir: string): Promise<{ path: string; bytes: number }> {
  const len = c.req.header("content-length");
  if (len !== undefined && Number(len) > CSV_LIMIT) await refuseDeclared(c, CSV_LIMIT, true);
  const file = path.join(dir, `${randomUUID()}.csv`);
  const out = createWriteStream(file, { mode: 0o600, flags: "wx" });
  let writeError: Error | null = null;
  out.on("error", (e) => {
    writeError = e;
  });
  let total = 0;
  try {
    const body = c.req.raw.body;
    if (body) {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > CSV_LIMIT) {
          await discardRest(reader, total);
          throw tooLarge(CSV_LIMIT);
        }
        if (!out.write(value)) await new Promise<void>((r) => out.once("drain", () => r()));
      }
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
    if (writeError) throw writeError;
    return { path: file, bytes: total };
  } catch (e) {
    out.destroy();
    rmSync(file, { force: true });
    throw e;
  }
}
