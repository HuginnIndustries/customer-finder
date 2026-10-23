// FakeDownloader (spec-M36, A01): a Downloader serving files from test/fixtures/sources/ under fake https URLs, with
// configurable Content-Length, Last-Modified, ETag, Range support, truncation and redirects. It follows the
// Downloader algorithm of spec §Downloader steps 1–4 (allow-list, https only, same-or-upgraded redirects, size cap and
// `needs_confirmation`, `Range` + `If-Range` resume, restart on a 200 answer, Content-Length equality) so services
// written against it see the same outcomes as against the real adapter (MS19). No network, no cookies.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CachedFile,
  Downloader,
  DownloadFailure,
  FetchToCacheOptions,
  HeadInfo,
} from "../../src/ports/sources.js";

export const SOURCES_FIXTURES = path.resolve(import.meta.dirname, "../fixtures/sources");

export interface FakeFile {
  /** Path relative to test/fixtures/sources/, or literal bytes. */
  fixture?: string;
  bytes?: Uint8Array;
  /** Header values sent (`contentLength: null` = header omitted; default = the real length). */
  contentLength?: number | null;
  lastModified?: string;
  etag?: string;
  /** Whether a `Range` request is honoured with 206 (default true). */
  acceptRanges?: boolean;
  /** Body cut after this many bytes while Content-Length still announces the full size (→ `network`). */
  truncateAt?: number;
  /** 30x target (absolute URL). */
  redirect?: string;
  status?: number;
}

export interface FakeRequest {
  method: "HEAD" | "GET";
  url: string;
  headers: Record<string, string>;
}

export function downloadError(f: DownloadFailure): Error {
  return new Error(f.message, { cause: f });
}

export class FakeDownloader implements Downloader {
  readonly requests: FakeRequest[] = [];
  readonly #files = new Map<string, FakeFile>();

  constructor(
    readonly cacheDir: string,
    readonly hosts: readonly string[] = [
      "nces.ed.gov",
      "www.irs.gov",
      "apps.irs.gov",
      "carto.nationalmap.gov",
      "npiregistry.cms.hhs.gov",
    ],
    files: Record<string, FakeFile> = {},
  ) {
    for (const [u, f] of Object.entries(files)) this.serve(u, f);
  }

  serve(url: string, f: FakeFile): this {
    this.#files.set(new URL(url).href, f);
    return this;
  }

  #bytes(f: FakeFile): Uint8Array {
    if (f.bytes) return f.bytes;
    if (f.fixture) return new Uint8Array(readFileSync(path.join(SOURCES_FIXTURES, f.fixture)));
    return new Uint8Array();
  }

  #check(url: string, from?: URL): URL {
    const u = new URL(url);
    if (u.protocol !== "https:")
      throw downloadError({ kind: "refused", message: `refused: ${u.protocol} (https only)` });
    if (!this.hosts.includes(u.hostname))
      throw downloadError({ kind: "refused", message: `refused: host ${u.hostname} not allowed` });
    if (from && from.protocol === "https:" && u.protocol !== "https:")
      throw downloadError({ kind: "refused", message: "refused: https → http" });
    return u;
  }

  /** Resolves redirects (allow-listed hosts only) and returns the final URL + file. */
  #route(
    url: string,
    method: "HEAD" | "GET",
    headers: Record<string, string>,
    signal: AbortSignal,
  ): { url: URL; file: FakeFile } {
    let u = this.#check(url);
    for (let hop = 0; hop <= 5; hop++) {
      if (signal.aborted) throw downloadError({ kind: "cancelled", message: "Cancelled" });
      this.requests.push({ method, url: u.href, headers: { ...headers } });
      const f = this.#files.get(u.href);
      if (!f) throw downloadError({ kind: "http_status", message: `HTTP 404 ${u.href}`, status: 404 });
      if (f.redirect) {
        u = this.#check(new URL(f.redirect, u).href, u);
        continue;
      }
      if (f.status !== undefined && f.status >= 400) {
        throw downloadError({ kind: "http_status", message: `HTTP ${f.status}`, status: f.status });
      }
      return { url: u, file: f };
    }
    throw downloadError({ kind: "refused", message: "too many redirects" });
  }

  async head(url: string, signal: AbortSignal): Promise<HeadInfo> {
    const { url: u, file } = this.#route(url, "HEAD", {}, signal);
    const len = file.contentLength === undefined ? this.#bytes(file).length : file.contentLength;
    const h: HeadInfo = { url: u.href, status: 200, acceptRanges: file.acceptRanges ?? true };
    if (len !== null) h.contentLength = len;
    if (file.lastModified) h.lastModified = file.lastModified;
    if (file.etag) h.etag = file.etag;
    return h;
  }

  /** `.part` path of `url` inside the (created) cache dir. */
  partPath(url: string): string {
    mkdirSync(this.cacheDir, { recursive: true });
    const name = createHash("sha256").update(new URL(url).href).digest("hex").slice(0, 16);
    return path.join(this.cacheDir, `${name}${path.extname(new URL(url).pathname)}.part`);
  }

  async fetchToCache(url: string, opts: FetchToCacheOptions): Promise<CachedFile> {
    mkdirSync(this.cacheDir, { recursive: true });
    const part = this.partPath(url);
    const finalPath = part.slice(0, -".part".length);
    const warnings: string[] = [];
    // D047 F1: resume only with the validator stored next to the part, and only when it equals the current one
    const metaFile = `${part}.meta`;
    const current = opts.validator?.etag ?? opts.validator?.lastModified;
    let stored: string | undefined;
    if (existsSync(part) && existsSync(metaFile)) {
      try {
        const m = JSON.parse(readFileSync(metaFile, "utf8")) as { url?: string; etag?: string; lastModified?: string };
        if (m.url === url) stored = opts.validator?.etag ? m.etag : m.lastModified;
      } catch {
        stored = undefined;
      }
    }
    if (existsSync(part) && (current === undefined || stored !== current)) rmSync(part);
    rmSync(metaFile, { force: true });
    const validator = existsSync(part) ? stored : current;
    const partial = existsSync(part) ? readFileSync(part) : null;
    const headers: Record<string, string> = {};
    if (partial) {
      headers.range = `bytes=${partial.length}-`;
      headers["if-range"] = validator as string;
    }
    const { file } = this.#route(url, "GET", headers, opts.signal);
    const all = this.#bytes(file);
    const sameValidator = validator !== undefined && (validator === file.etag || validator === file.lastModified);
    let prefix = new Uint8Array();
    let body = all;
    if (partial) {
      if ((file.acceptRanges ?? true) && sameValidator) {
        prefix = new Uint8Array(partial);
        body = all.slice(partial.length);
      } else warnings.push("server does not support resume");
    }
    const announced =
      file.contentLength === undefined
        ? body.length
        : file.contentLength === null
          ? null
          : file.contentLength - prefix.length;
    if (file.truncateAt !== undefined) body = body.slice(0, Math.max(0, file.truncateAt - prefix.length));
    const total = prefix.length + body.length;
    if (total > opts.maxBytes) {
      rmSync(part, { force: true });
      throw downloadError({
        kind: "needs_confirmation",
        message:
          announced === null
            ? `size not announced; larger than ${opts.maxBytes}`
            : `size ${total} above ${opts.maxBytes}`,
        bytes: total,
      });
    }
    if (opts.signal.aborted) throw downloadError({ kind: "cancelled", message: "Cancelled" });
    if (announced !== null && announced !== body.length) {
      writeFileSync(part, Buffer.concat([prefix, body]));
      const meta: Record<string, string> = { url };
      if (file.etag) meta.etag = file.etag;
      if (file.lastModified) meta.lastModified = file.lastModified;
      writeFileSync(metaFile, JSON.stringify(meta));
      throw downloadError({ kind: "network", message: `received ${body.length} of ${announced} bytes` });
    }
    const out = Buffer.concat([prefix, body]);
    writeFileSync(part, out);
    renameSync(part, finalPath);
    return { path: finalPath, bytes: out.length, sha256: createHash("sha256").update(out).digest("hex"), warnings };
  }

  async discard(p: string): Promise<void> {
    rmSync(p, { force: true });
  }
}

/** A Downloader whose transfers wait for `release()` (slow imports: T-DS-13, T-CAT-11); honours the abort signal. */
export class GatedDownloader implements Downloader {
  #open = false;
  #waiters: (() => void)[] = [];
  started = 0;
  constructor(readonly inner: Downloader) {}
  release(): void {
    this.#open = true;
    for (const w of this.#waiters.splice(0)) w();
  }
  head(url: string, signal: AbortSignal): Promise<HeadInfo> {
    return this.inner.head(url, signal);
  }
  async fetchToCache(url: string, opts: FetchToCacheOptions): Promise<CachedFile> {
    this.started++;
    if (!this.#open) {
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
        opts.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    if (opts.signal.aborted) throw downloadError({ kind: "cancelled", message: "Cancelled" });
    return this.inner.fetchToCache(url, opts);
  }
  discard(p: string): Promise<void> {
    return this.inner.discard?.(p) ?? Promise.resolve();
  }
}
