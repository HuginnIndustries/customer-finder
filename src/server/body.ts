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

async function readCapped(c: Context, limit: number): Promise<Uint8Array> {
  const len = c.req.header("content-length");
  if (len !== undefined && Number(len) > limit) throw tooLarge(limit);
  const body = c.req.raw.body;
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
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

/** Parses and validates a JSON body; an absent body is `{}`. */
export async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const bytes = await readCapped(c, JSON_LIMIT);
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
  if (len !== undefined && Number(len) > CSV_LIMIT) throw tooLarge(CSV_LIMIT);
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
          await reader.cancel().catch(() => undefined);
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
