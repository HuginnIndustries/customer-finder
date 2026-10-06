// spec-M41 adapters/download (A01) — the `Downloader` of spec §Downloader (spec-R235/R236; review F07, F19):
// class-3 fixed hosts (`https` only) or a class-2 configured endpoint (the OSM extract base: `http` only for a
// loopback / LAN host). Per instance: one host allow-list and one cache directory (`<data dir>/cache/<source>/`).
//   HEAD → whichever of Content-Length / Last-Modified / ETag the server sent (none required).
//   GET  → `.part` file with SHA-256 and a byte counter; `Range` + `If-Range` only with a stored validator; `206` →
//          append, `200` to a `Range` request → restart from zero with "server does not support resume"; the cap
//          (`maxBytes`) is checked against an announced `Content-Length` before streaming and while streaming
//          (`needs_confirmation`); the received count must equal the GET's `Content-Length` (no Content-Encoding).
//   Redirects followed manually only to an allow-listed host with the same or an upgraded scheme (≤ 5 hops); no
//   cookies stored or sent; fixed User-Agent (spec-R227); 3 retries with 5 s / 20 s / 60 s backoff on network
//   errors and 5xx; every request is one `api_usage` row (`service = 'download'`, provider = host, counted bytes).
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { Agent, type Dispatcher, request } from "undici";
import { collapseWhitespace } from "../../domain/text/index.js";
import type { Clock } from "../../ports/clock.js";
import type {
  CachedFile,
  DownloadContext,
  Downloader,
  DownloadFailure,
  FetchToCacheOptions,
  HeadInfo,
} from "../../ports/sources.js";
import type { UsageLedger } from "../../ports/usage.js";

export const DOWNLOAD_RETRY_DELAYS_MS: readonly number[] = [5_000, 20_000, 60_000];
export const DOWNLOAD_MAX_REDIRECTS = 5;
export const DOWNLOAD_CONNECT_TIMEOUT_MS = 10_000;
/** Time to first byte and between body chunks (large public files; Geofabrik was seen to stall 60 s, [osm §5.1]). */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;
export const NO_RESUME_WARNING = "server does not support resume";

export interface HttpDownloaderOptions {
  /** Cache directory of this source (`<data dir>/cache/<source>/`). */
  cacheDir: string;
  /** Host allow-list (exact host names, lower-case). */
  hosts: readonly string[];
  /** Class-2 rule: `http` is allowed only for hosts this returns true for (loopback / LAN). Default: never. */
  httpAllowed?: (host: string) => boolean;
  version: string;
  /** `network.contact` for the User-Agent (empty → "local install"). */
  contact?: () => string;
  usage?: UsageLedger;
  clock?: Clock;
  /** Transport (default: an undici `Agent`). Tests pass a `MockAgent`. */
  dispatcher?: Dispatcher;
  /** Backoff before retries 1..3 (tests pass zeros). */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export function downloadError(f: DownloadFailure): Error {
  return new Error(f.message, { cause: f });
}

/** "500 MB" / "2 GB" for round decimal sizes, else the plain byte count. */
export function formatBytes(n: number): string {
  if (n >= 1e9 && n % 1e9 === 0) return `${n / 1e9} GB`;
  if (n >= 1e6 && n % 1e6 === 0) return `${n / 1e6} MB`;
  return String(n);
}

const failureOf = (e: unknown): DownloadFailure | null => {
  const c = (e as Error | undefined)?.cause as DownloadFailure | undefined;
  return c && typeof c.kind === "string" && typeof c.message === "string" ? c : null;
};

const header = (h: Record<string, string | string[] | undefined>, name: string): string | undefined => {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
};

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(downloadError({ kind: "cancelled", message: "Cancelled" }));
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(downloadError({ kind: "cancelled", message: "Cancelled" }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

interface Hop {
  url: URL;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Dispatcher.ResponseData["body"];
}

export class HttpDownloader implements Downloader {
  readonly #o: HttpDownloaderOptions;
  #dispatcher: Dispatcher | null;
  /** Requests made, for diagnostics and tests (method, url, headers sent). */
  readonly sent: { method: string; url: string; headers: Record<string, string> }[] = [];

  constructor(opts: HttpDownloaderOptions) {
    this.#o = { ...opts, hosts: opts.hosts.map((h) => h.toLowerCase()) };
    this.#dispatcher = opts.dispatcher ?? null;
  }

  get hosts(): readonly string[] {
    return this.#o.hosts;
  }

  get userAgent(): string {
    const contact = collapseWhitespace(this.#o.contact?.() ?? "");
    return `customer-finder/${this.#o.version} (+${contact === "" ? "local install" : contact})`;
  }

  #transport(): Dispatcher {
    if (!this.#dispatcher) {
      this.#dispatcher = new Agent({
        connect: { timeout: DOWNLOAD_CONNECT_TIMEOUT_MS },
        headersTimeout: DOWNLOAD_IDLE_TIMEOUT_MS,
        bodyTimeout: DOWNLOAD_IDLE_TIMEOUT_MS,
      });
    }
    return this.#dispatcher;
  }

  /** Allow-list and scheme rules; `from` is the previous hop (same or upgraded scheme only). */
  #check(raw: string, from?: URL): URL {
    let u: URL;
    try {
      u = new URL(raw, from);
    } catch {
      throw downloadError({ kind: "refused", message: "refused: not a valid URL" });
    }
    if (u.username !== "" || u.password !== "")
      throw downloadError({ kind: "refused", message: "refused: credentials in URL" });
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (u.protocol !== "https:" && u.protocol !== "http:")
      throw downloadError({ kind: "refused", message: `refused: ${u.protocol} (https only)` });
    if (from && from.protocol === "https:" && u.protocol !== "https:")
      throw downloadError({ kind: "refused", message: "refused: https → http redirect" });
    if (!this.#o.hosts.includes(host))
      throw downloadError({ kind: "refused", message: `refused: host ${host} is not allowed for this source` });
    if (u.protocol === "http:" && !(this.#o.httpAllowed?.(host) ?? false))
      throw downloadError({ kind: "refused", message: `refused: http:// on ${host} (https only)` });
    return u;
  }

  #record(
    ctx: DownloadContext | undefined,
    host: string,
    outcome: "ok" | "error" | "cancelled" | "blocked_gate",
    bytes: number,
    startedMs: number,
  ): void {
    if (!ctx || !this.#o.usage) return;
    const now = this.#o.clock ? this.#o.clock.now().getTime() : Date.now();
    this.#o.usage.record({
      operationId: ctx.operationId,
      operationKind: ctx.operationKind,
      service: "download",
      provider: host,
      outcome,
      bytes,
      durationMs: Math.max(0, now - startedMs),
    });
  }

  #now(): number {
    return this.#o.clock ? this.#o.clock.now().getTime() : Date.now();
  }

  /** One request per hop, redirects followed manually (each hop re-checked and metered). */
  async #send(
    method: "HEAD" | "GET",
    url: string,
    extra: Record<string, string>,
    signal: AbortSignal,
    ctx: DownloadContext | undefined,
  ): Promise<Hop & { started: number }> {
    let u = this.#check(url);
    for (let hop = 0; hop <= DOWNLOAD_MAX_REDIRECTS; hop++) {
      if (signal.aborted) throw downloadError({ kind: "cancelled", message: "Cancelled" });
      const headers: Record<string, string> = {
        "user-agent": this.userAgent,
        accept: "*/*",
        "accept-encoding": "identity",
        ...extra,
      };
      this.sent.push({ method, url: u.href, headers: { ...headers } });
      const started = this.#now();
      let res: Dispatcher.ResponseData;
      try {
        res = await request(u.href, { method, headers, signal, dispatcher: this.#transport() });
      } catch (e) {
        if (signal.aborted) {
          this.#record(ctx, u.hostname, "cancelled", 0, started);
          throw downloadError({ kind: "cancelled", message: "Cancelled" });
        }
        this.#record(ctx, u.hostname, "error", 0, started);
        throw downloadError({ kind: "network", message: `${u.hostname}: ${(e as Error).message}` });
      }
      if (res.statusCode >= 300 && res.statusCode < 400 && res.statusCode !== 304) {
        await res.body.dump().catch(() => undefined);
        const loc = header(res.headers, "location");
        if (!loc) {
          this.#record(ctx, u.hostname, "error", 0, started);
          throw downloadError({
            kind: "http_status",
            message: `HTTP ${res.statusCode} without Location`,
            status: res.statusCode,
          });
        }
        let next: URL;
        try {
          next = this.#check(loc, u);
        } catch (e) {
          this.#record(ctx, u.hostname, "blocked_gate", 0, started);
          throw e;
        }
        this.#record(ctx, u.hostname, "ok", 0, started);
        u = next;
        continue;
      }
      return { url: u, status: res.statusCode, headers: res.headers, body: res.body, started };
    }
    throw downloadError({ kind: "refused", message: `refused: more than ${DOWNLOAD_MAX_REDIRECTS} redirects` });
  }

  /** Runs `fn` with 3 retries on network errors and 5xx (spec §Downloader), honouring the signal. */
  async #retrying<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const delays = this.#o.retryDelaysMs ?? DOWNLOAD_RETRY_DELAYS_MS;
    const sleep = this.#o.sleep ?? defaultSleep;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const f = failureOf(e);
        const retryable = f !== null && (f.kind === "network" || (f.kind === "http_status" && (f.status ?? 0) >= 500));
        if (!retryable || attempt >= delays.length || signal.aborted) throw e;
        await sleep(delays[attempt] as number, signal);
      }
    }
  }

  async head(url: string, signal: AbortSignal, ctx?: DownloadContext): Promise<HeadInfo> {
    return this.#retrying(signal, async () => {
      const r = await this.#send("HEAD", url, {}, signal, ctx);
      await r.body.dump().catch(() => undefined);
      if (r.status >= 400) {
        this.#record(ctx, r.url.hostname, "error", 0, r.started);
        throw downloadError({ kind: "http_status", message: `HTTP ${r.status} ${r.url.href}`, status: r.status });
      }
      this.#record(ctx, r.url.hostname, "ok", 0, r.started);
      const out: HeadInfo = { url: r.url.href, status: r.status };
      const len = header(r.headers, "content-length");
      if (len !== undefined && /^\d+$/.test(len)) out.contentLength = Number(len);
      const lm = header(r.headers, "last-modified");
      if (lm) out.lastModified = lm;
      const et = header(r.headers, "etag");
      if (et) out.etag = et;
      const ar = header(r.headers, "accept-ranges");
      if (ar !== undefined) out.acceptRanges = ar.toLowerCase() === "bytes";
      return out;
    });
  }

  /** `.part` path of `url` inside the (created) cache dir: `<sha256(url)[0..16]><ext>.part`. */
  partPath(url: string): string {
    mkdirSync(this.#o.cacheDir, { recursive: true });
    const u = new URL(url);
    const name = createHash("sha256").update(u.href).digest("hex").slice(0, 16);
    const ext = path
      .extname(u.pathname)
      .replace(/[^.a-zA-Z0-9]/g, "")
      .slice(0, 8);
    return path.join(this.#o.cacheDir, `${name}${ext}.part`);
  }

  async fetchToCache(url: string, opts: FetchToCacheOptions): Promise<CachedFile> {
    const warnings: string[] = [];
    const out = await this.#retrying(opts.signal, () => this.#fetchOnce(url, opts, warnings));
    return warnings.length > 0 ? { ...out, warnings: [...new Set(warnings)] } : out;
  }

  async #fetchOnce(url: string, opts: FetchToCacheOptions, warnings: string[]): Promise<CachedFile> {
    const { signal, ctx } = opts;
    if (signal.aborted) throw downloadError({ kind: "cancelled", message: "Cancelled" });
    this.#check(url);
    const part = this.partPath(url);
    const finalPath = part.slice(0, -".part".length);
    const validator = opts.validator?.etag ?? opts.validator?.lastModified;
    if (existsSync(part) && !validator) rmSync(part, { force: true });
    const partial = existsSync(part) ? statSync(part).size : 0;
    const extra: Record<string, string> = {};
    if (partial > 0 && validator) {
      extra.range = `bytes=${partial}-`;
      extra["if-range"] = validator;
    }
    const r = await this.#send("GET", url, extra, signal, ctx);
    const host = r.url.hostname;
    if (r.status >= 400 || (r.status !== 200 && r.status !== 206)) {
      await r.body.dump().catch(() => undefined);
      this.#record(ctx, host, "error", 0, r.started);
      throw downloadError({ kind: "http_status", message: `HTTP ${r.status} ${r.url.href}`, status: r.status });
    }
    let append = false;
    if (r.status === 206) {
      const cr = header(r.headers, "content-range") ?? "";
      const m = /^bytes\s+(\d+)-\d+\/(\d+|\*)$/i.exec(cr.trim());
      if (partial > 0 && m && Number(m[1]) === partial) append = true;
      else {
        // a 206 that does not continue our part file: treat as unusable
        await r.body.dump().catch(() => undefined);
        rmSync(part, { force: true });
        this.#record(ctx, host, "error", 0, r.started);
        throw downloadError({ kind: "network", message: `unexpected partial response (${cr || "no Content-Range"})` });
      }
    } else if (partial > 0) {
      // Range ignored or validator changed: restart from zero
      if (extra.range) warnings.push(NO_RESUME_WARNING);
      rmSync(part, { force: true });
    }
    const lenHeader = header(r.headers, "content-length");
    const announced = lenHeader !== undefined && /^\d+$/.test(lenHeader) ? Number(lenHeader) : null;
    const encoded = (header(r.headers, "content-encoding") ?? "identity").toLowerCase() !== "identity";
    const prefix = append ? partial : 0;
    if (announced !== null && prefix + announced > opts.maxBytes) {
      await r.body.dump().catch(() => undefined);
      rmSync(part, { force: true });
      this.#record(ctx, host, "ok", 0, r.started);
      throw downloadError({
        kind: "needs_confirmation",
        message: `size ${formatBytes(prefix + announced)} above ${formatBytes(opts.maxBytes)}`,
        bytes: prefix + announced,
      });
    }
    const hash = createHash("sha256");
    if (append) {
      for await (const chunk of createReadStream(part)) hash.update(chunk as Buffer);
    }
    mkdirSync(path.dirname(part), { recursive: true });
    const sink = createWriteStream(part, { flags: append ? "a" : "w" });
    let received = 0;
    let failure: DownloadFailure | null = null;
    try {
      for await (const chunk of r.body) {
        const b = chunk as Buffer;
        received += b.length;
        if (prefix + received > opts.maxBytes) {
          failure = {
            kind: "needs_confirmation",
            message:
              announced === null
                ? `size not announced; larger than ${formatBytes(opts.maxBytes)}`
                : `size above ${formatBytes(opts.maxBytes)}`,
            bytes: prefix + received,
          };
          break;
        }
        hash.update(b);
        if (!sink.write(b)) await new Promise<void>((res) => sink.once("drain", () => res()));
      }
    } catch (e) {
      failure = signal.aborted
        ? { kind: "cancelled", message: "Cancelled" }
        : { kind: "network", message: `${host}: ${(e as Error).message}` };
    } finally {
      await new Promise<void>((res) => sink.end(() => res()));
    }
    if (failure) {
      r.body.destroy();
      // over the cap the partial file is useless; a network break keeps it for a resume
      if (failure.kind === "needs_confirmation") rmSync(part, { force: true });
      this.#record(
        ctx,
        host,
        failure.kind === "cancelled" ? "cancelled" : failure.kind === "network" ? "error" : "ok",
        received,
        r.started,
      );
      throw downloadError(failure);
    }
    if (announced !== null && !encoded && received !== announced) {
      this.#record(ctx, host, "error", received, r.started);
      throw downloadError({ kind: "network", message: `received ${received} of ${announced} bytes` });
    }
    if (signal.aborted) {
      this.#record(ctx, host, "cancelled", received, r.started);
      throw downloadError({ kind: "cancelled", message: "Cancelled" });
    }
    this.#record(ctx, host, "ok", received, r.started);
    renameSync(part, finalPath);
    return { path: finalPath, bytes: prefix + received, sha256: hash.digest("hex") };
  }

  async discard(p: string): Promise<void> {
    rmSync(p, { force: true });
  }
}
