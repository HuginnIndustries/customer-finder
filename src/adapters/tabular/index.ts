// spec-M42 adapters/tabular (A01) — `TabularReader`: ZIP entry streaming (yauzl; entry chosen by regex), bytes decoded
// with `TextDecoder(<adapter encoding>)` (a UTF-8 BOM is stripped by the decoder), csv-parse with the adapter's
// delimiter, header / field-count assertion (spec-R237; T-KIT-05, T-DS-05, T-DS-12). File-only: no network. The source
// is a path or the bytes of a file a shell already read (D081, Q2-2), streamed in 64 KiB slices like a file.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { pipeline, Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parse } from "csv-parse";
import yauzl from "yauzl";
import { decodeWindows1252, isWindows1252Label } from "../../domain/text/index.js";
import type { Artifact, FileInspection, TabularFailure, TabularReader, TabularSource } from "../../ports/sources.js";

export function tabularError(f: TabularFailure): Error {
  return new Error(f.message, { cause: f });
}

const drift = (what: string) => tabularError({ kind: "schema_drift", message: `schema_drift: ${what}` });
const cancelled = () => tabularError({ kind: "cancelled", message: "Cancelled" });

/** Bytes handed over in place of a path are read in slices of this size (as a file stream would deliver them). */
const SLICE_BYTES = 64 * 1024;

const asBuffer = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength);

/** Slices handed over between two turns of the event loop (256 KiB). */
const SLICES_PER_TURN = 4;

/**
 * The bytes as slices, giving the event loop a turn every few slices. A file stream yields on every read by itself;
 * a synchronous generator would hand all slices over in microtasks, so a 45 MiB parse in `serve` blocked the web
 * app and the agent route for seconds (PR #3 final-review fixes, open item 1).
 */
async function* slices(b: Uint8Array): AsyncGenerator<Buffer> {
  const buf = asBuffer(b);
  let n = 0;
  for (let i = 0; i < buf.length; i += SLICE_BYTES) {
    yield buf.subarray(i, i + SLICE_BYTES);
    if (++n % SLICES_PER_TURN === 0) await nextTurn();
  }
}

/** A byte stream of the source: the file read by path, or the given bytes (never a path opened for them). */
function streamOf(source: TabularSource): Readable {
  return typeof source === "string" ? createReadStream(source) : Readable.from(slices(source), { objectMode: false });
}

/** Opens the first ZIP entry whose base name matches `re` (other entries, e.g. a SAS decoy, are skipped). */
async function openZipEntry(
  file: TabularSource,
  re: RegExp | undefined,
): Promise<{ stream: Readable; close: () => void }> {
  let zip: yauzl.ZipFile;
  try {
    const opts = { lazyEntries: true, autoClose: false };
    zip = await (typeof file === "string"
      ? yauzl.openPromise(file, opts)
      : yauzl.fromBufferPromise(asBuffer(file), opts));
  } catch (e) {
    throw tabularError({ kind: "unsupported", message: `Unreadable ZIP file: ${(e as Error).message}` });
  }
  const entry = await new Promise<yauzl.Entry | null>((resolve, reject) => {
    zip.on("entry", (en: yauzl.Entry) => {
      const base = path.posix.basename(en.fileName);
      if (!en.fileName.endsWith("/") && (re === undefined || re.test(base))) resolve(en);
      else zip.readEntry();
    });
    zip.on("end", () => resolve(null));
    zip.on("error", reject);
    zip.readEntry();
  });
  if (!entry) {
    zip.close();
    throw drift(`no ZIP entry matches ${re ? re.source : "*"}`);
  }
  const stream = await zip.openReadStreamPromise(entry);
  return { stream, close: () => zip.close() };
}

async function* decode(source: AsyncIterable<Buffer>, encoding: string): AsyncGenerator<string> {
  if (isWindows1252Label(encoding)) {
    // single-byte: every chunk decodes on its own (WHATWG table; see domain/text)
    for await (const chunk of source) yield decodeWindows1252(chunk);
    return;
  }
  const dec = new TextDecoder(encoding);
  for await (const chunk of source) yield dec.decode(chunk, { stream: true });
  const tail = dec.decode();
  if (tail !== "") yield tail;
}

/** Malformed rows of a headerless fixed-width-count file tolerated before the 1-in-1 000 drift rule applies. */
export const MALFORMED_MIN = 10;

export class FileTabularReader implements TabularReader {
  async *rows(
    file: TabularSource,
    a: Artifact,
    signal: AbortSignal,
  ): AsyncGenerator<Record<string, string> | string[]> {
    if (signal.aborted) throw cancelled();
    let close: () => void = () => {};
    let source: Readable;
    if (a.kind === "zip") {
      const z = await openZipEntry(file, a.innerPath);
      source = z.stream;
      close = z.close;
    } else source = streamOf(file);
    const encoding = a.encoding ?? "utf-8";
    // pipeline: a read error reaches the parser's iterator; early exits destroy every stage (errors → ignored callback)
    const parser = pipeline(
      Readable.from(decode(source, encoding)),
      parse({
        delimiter: a.delimiter ?? ",",
        bom: true,
        columns: false,
        relax_quotes: true,
        relax_column_count: true,
        skip_empty_lines: true,
      }),
      () => undefined,
    );
    const onAbort = () => parser.destroy(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    let header: string[] | null = null;
    let good = 0;
    let malformed = 0;
    try {
      for await (const rec of parser as AsyncIterable<string[]>) {
        if (signal.aborted) throw cancelled();
        if (a.fieldCount !== undefined) {
          // Layout check: the first row decides (a changed layout fails); later rows with another field count are
          // individual malformed rows (the live Form 990-N file carries a handful with unescaped `|` in the website
          // field among 1.5 M) and are skipped — unless they exceed 1 in 1 000 rows (min. 10), which is drift.
          if (rec.length !== a.fieldCount) {
            malformed++;
            if (good === 0 || (malformed >= MALFORMED_MIN && malformed * 1000 > good + malformed))
              throw drift(`field count ${rec.length} != ${a.fieldCount}`);
            continue;
          }
          good++;
          yield rec;
          continue;
        }
        if (a.raw) {
          yield rec;
          continue;
        }
        if (header === null) {
          const h = rec.map((x) => x.replace(/^\uFEFF/, "").trim());
          const missing = (a.expectedColumns ?? []).filter((c) => !h.includes(c));
          if (missing.length > 0) throw drift(missing.join(", "));
          header = h;
          continue;
        }
        const row: Record<string, string> = {};
        header.forEach((name, i) => {
          row[name] = rec[i] ?? "";
        });
        yield row;
      }
      if (signal.aborted) throw cancelled();
      if (a.fieldCount === undefined && !a.raw && header === null && (a.expectedColumns ?? []).length > 0) {
        throw drift((a.expectedColumns ?? []).join(", "));
      }
    } catch (e) {
      if (signal.aborted) throw cancelled();
      const cause = (e as Error).cause as TabularFailure | undefined;
      if (cause && typeof cause.kind === "string") throw e;
      throw tabularError({ kind: "unsupported", message: `Unreadable file: ${(e as Error).message}` });
    } finally {
      signal.removeEventListener("abort", onAbort);
      parser.destroy();
      source.destroy();
      close();
    }
  }

  async inspect(
    file: TabularSource,
    opts: { maxBytes: number; headBytes: number },
    signal: AbortSignal,
  ): Promise<FileInspection> {
    const size = typeof file === "string" ? (await stat(file)).size : file.byteLength;
    if (size > opts.maxBytes) return { bytes: size, tooLarge: true, sha256: null, head: new Uint8Array(), utf8: false };
    const hash = createHash("sha256");
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    let valid = true;
    const head: Buffer[] = [];
    let headLen = 0;
    for await (const chunk of streamOf(file) as AsyncIterable<Buffer>) {
      if (signal.aborted) throw cancelled();
      hash.update(chunk);
      if (headLen < opts.headBytes) {
        const part = chunk.subarray(0, opts.headBytes - headLen);
        head.push(part);
        headLen += part.length;
      }
      if (valid) {
        try {
          utf8.decode(chunk, { stream: true });
        } catch {
          valid = false;
        }
      }
    }
    if (valid) {
      try {
        utf8.decode();
      } catch {
        valid = false;
      }
    }
    return {
      bytes: size,
      tooLarge: false,
      sha256: hash.digest("hex"),
      head: new Uint8Array(Buffer.concat(head)),
      utf8: valid,
    };
  }
}
