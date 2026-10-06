// spec-M14 adapters/fetch-gate — the class-1 egress gate for untrusted URLs (spec §FetchGate; R-SEM-01, R-SEM-06,
// R-SEM-08; spec-R121…R127, R129). The gate works on the connection, not the string: the host is resolved in-app
// through the `Resolver` port, every A/AAAA answer must be public, and the socket is opened to the first validated
// address only (undici `Agent` whose connector's `lookup` returns that address; `Host`/SNI stay the hostname).
// Redirects are manual and every hop restarts at step 1. Bodies are streamed with a byte counter, never buffered
// whole. No cookies, no credentials, a fixed identifying User-Agent. Every call is one `api_usage` row.
import { TextDecoder } from "node:util";
import { Agent, buildConnector, request } from "undici";
import { classifyIp, type IpClass } from "../../domain/ip-policy/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { decodeWindows1252, isWindows1252Label } from "../../domain/text/index.js";
import { parseHttpUrl, refusedHostName } from "../../domain/url/index.js";
import type { Clock } from "../../ports/clock.js";
import type { FetchBudgets, FetchContext, FetchErrorKind, FetchOutcome, PageFetcher } from "../../ports/fetch.js";
import type { ResolvedAddress, Resolver } from "../../ports/resolver.js";
import type { UsageLedger } from "../../ports/usage.js";

/** Content types the gate accepts (spec §FetchGate step 6). */
export const ALLOWED_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "text/plain"] as const;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Bytes scanned for `<meta charset>` / `http-equiv` (spec §FetchGate step 7). */
export const META_SNIFF_BYTES = 4096;

/** What a test-only dial hook sees: the validated (pinned) address and the URL's port and scheme. */
export interface DialTarget {
  hostname: string;
  address: string;
  port: number;
  protocol: "http:" | "https:";
}

export interface FetchGateOptions {
  resolver: Resolver;
  usage: UsageLedger;
  clock: Clock;
  redactor: Redactor;
  /** App version for `User-Agent: customer-finder/<version> (+local install)` (spec-R127). */
  version: string;
  /**
   * TEST ONLY — never set by the app container (spec §Acceptance Scenarios harness: "a test-only address classifier
   * that treats the stub's address as public only in positive-path tests"). `classifyResolved` replaces the IP
   * policy for DNS answers only (IP-literal URLs always meet the real policy); `dial` lets the stub server on
   * 127.0.0.1:<ephemeral> answer for port 80/443 (and serve an `https:` hop in plain text) — the socket still goes to
   * the pinned address; returning `null` refuses the socket (negative-path tests never open one). Neither bypasses
   * the URL, host-name, redirect, cap or content-type rules.
   */
  testOnly?: {
    classifyResolved?: (ip: string) => IpClass;
    dial?: (t: DialTarget) => { port: number; tls: boolean } | null;
  };
}

type Gated = { ok: true; href: string; scheme: "http" | "https"; host: string; pinned: ResolvedAddress } | Refusal;
type Refusal = { ok: false; outcome: FetchOutcome };

const TIMEOUT = Symbol("timeout");
const CANCEL = Symbol("cancel");

function blocked(reason: string): Refusal {
  return { ok: false, outcome: { kind: "blocked", reason } };
}

function validBudgets(b: FetchBudgets): boolean {
  const pos = (n: number) => Number.isInteger(n) && n > 0;
  return pos(b.maxBytes) && pos(b.connectTimeoutMs) && pos(b.totalTimeoutMs) && Number.isInteger(b.maxRedirects);
}

/** Charset label from a `Content-Type` value, or null. */
export function headerCharset(contentType: string): string | null {
  const m = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** Charset declared by `<meta charset>` or `<meta http-equiv content="…; charset=…">` in the first 4 096 bytes. */
export function metaCharset(bytes: Uint8Array): string | null {
  const head = decodeWindows1252(bytes.subarray(0, META_SNIFF_BYTES));
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const m = /charset\s*=\s*["']?\s*([a-zA-Z0-9_:.-]+)/i.exec(tag);
    if (m?.[1]) return m[1].toLowerCase();
  }
  return null;
}

function decoderFor(label: string | null, fromMeta: boolean): TextDecoder {
  // a meta-declared UTF-16 cannot be true for an ASCII-compatible document (HTML spec): use UTF-8
  if (!label || (fromMeta && label.startsWith("utf-16"))) return new TextDecoder("utf-8");
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder("utf-8");
  }
}

/**
 * Decodes with the header charset, else a `<meta charset>` in the first 4 096 bytes, else UTF-8 (non-fatal;
 * spec-R126). A body cut at the byte cap loses its incomplete trailing character instead of gaining U+FFFD.
 */
export function decodeBody(bytes: Uint8Array, contentType: string, truncated: boolean): string {
  const fromHeader = headerCharset(contentType);
  const d = fromHeader ? decoderFor(fromHeader, false) : decoderFor(metaCharset(bytes), true);
  if (isWindows1252Label(d.encoding)) return decodeWindows1252(bytes);
  return d.decode(bytes, { stream: truncated });
}

function headerValue(v: string | string[] | undefined): string | null {
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

function errorCode(e: unknown): string {
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string") return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return "";
}

export class FetchGate implements PageFetcher {
  readonly #o: FetchGateOptions;
  readonly #ua: string;
  readonly #classifyResolved: (ip: string) => IpClass;

  constructor(opts: FetchGateOptions) {
    this.#o = opts;
    this.#ua = `customer-finder/${opts.version} (+local install)`;
    this.#classifyResolved = opts.testOnly?.classifyResolved ?? classifyIp;
  }

  get userAgent(): string {
    return this.#ua;
  }

  async fetch(url: string, budgets: FetchBudgets, signal: AbortSignal, ctx: FetchContext): Promise<FetchOutcome> {
    const started = this.#o.clock.now().getTime();
    let out: FetchOutcome;
    try {
      out = await this.#run(url, budgets, signal);
    } catch (e) {
      out = { kind: "error", error: "network", message: this.#o.redactor.redactError(e) };
    }
    if (out.kind === "error") out = { ...out, message: this.#o.redactor.redact(out.message) };
    if (out.kind === "blocked") out = { ...out, reason: this.#o.redactor.redact(out.reason) };
    const first = parseHttpUrl(url);
    this.#o.usage.record({
      operationId: ctx.operationId,
      operationKind: ctx.operationKind,
      service: "fetch",
      provider: first.ok ? first.url.host.value : "invalid-url",
      outcome:
        out.kind === "ok"
          ? "ok"
          : out.kind === "blocked"
            ? "blocked_gate"
            : out.error === "cancelled"
              ? "cancelled"
              : "error",
      prospectId: ctx.prospectId ?? null,
      searchRunId: ctx.searchRunId ?? null,
      durationMs: this.#o.clock.now().getTime() - started,
      bytes: out.kind === "ok" ? out.bytes : null,
    });
    return out;
  }

  /** Steps 1–3 for one hop: URL rules, host-name rules, in-app resolution with every answer public. */
  async #gate(input: string, previousScheme: string | null, signal: AbortSignal): Promise<Gated> {
    const p = parseHttpUrl(input);
    if (!p.ok) return blocked(`URL refused (${p.error})`);
    const u = p.url;
    if (u.port !== "" && u.port !== "80" && u.port !== "443") return blocked(`port ${u.port} not allowed`);
    if (previousScheme === "https" && u.scheme === "http") return blocked("redirect from https to http refused");
    if (u.host.kind === "domain") {
      const rule = refusedHostName(u.host.value);
      if (rule) return blocked(`host name refused (${rule})`);
      let addrs: ResolvedAddress[];
      try {
        addrs = await abortable(this.#o.resolver.lookup(u.host.value, signal), signal);
      } catch (e) {
        if (signal.aborted) throw e;
        return {
          ok: false,
          outcome: { kind: "error", error: "network", message: `DNS lookup failed for ${u.host.value}` },
        };
      }
      if (addrs.length === 0) return blocked(`${u.host.value} has no address`);
      for (const a of addrs) {
        const c = this.#classifyResolved(a.address);
        if (!c.public) return blocked(`${u.host.value} resolves to a non-public address (${a.address}: ${c.reason})`);
      }
      const pinned = addrs[0] as ResolvedAddress;
      return { ok: true, href: u.href, scheme: u.scheme, host: u.host.value, pinned };
    }
    const c = classifyIp(u.host.value);
    if (!c.public) return blocked(`address refused (${u.host.value}: ${c.reason})`);
    return {
      ok: true,
      href: u.href,
      scheme: u.scheme,
      host: u.host.value,
      pinned: { address: u.host.value, family: u.host.kind === "ipv6" ? 6 : 4 },
    };
  }

  #agent(pinned: ResolvedAddress, connectTimeoutMs: number, totalTimeoutMs: number): Agent {
    const lookup = (
      _host: string,
      opts: { all?: boolean } | undefined,
      cb: (err: Error | null, address: unknown, family?: number) => void,
    ) => {
      if (opts?.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
      else cb(null, pinned.address, pinned.family);
    };
    const base = buildConnector({ timeout: connectTimeoutMs, lookup } as buildConnector.BuildOptions);
    const dial = this.#o.testOnly?.dial;
    const connect: buildConnector.connector = dial
      ? (opts, cb) => {
          const protocol = opts.protocol === "https:" ? "https:" : "http:";
          const port = Number(opts.port) || (protocol === "https:" ? 443 : 80);
          const d = dial({ hostname: opts.hostname, address: pinned.address, port, protocol });
          if (d === null) {
            cb(new Error(`test hook refused a socket to ${pinned.address}`), null);
            return;
          }
          return base({ ...opts, port: String(d.port), protocol: d.tls ? protocol : "http:" }, cb);
        }
      : base;
    return new Agent({
      connect,
      connections: 1,
      pipelining: 1,
      headersTimeout: totalTimeoutMs,
      bodyTimeout: totalTimeoutMs,
    });
  }

  async #run(url: string, budgets: FetchBudgets, signal: AbortSignal): Promise<FetchOutcome> {
    if (signal.aborted) return { kind: "error", error: "cancelled", message: "Cancelled" };
    if (!validBudgets(budgets)) return { kind: "error", error: "network", message: "invalid fetch budgets" };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(TIMEOUT), budgets.totalTimeoutMs);
    const onAbort = () => ac.abort(CANCEL);
    signal.addEventListener("abort", onAbort, { once: true });
    const hops: string[] = [];
    let current = url;
    let previousScheme: string | null = null;
    let redirects = 0;
    try {
      for (;;) {
        let gated: Gated;
        try {
          gated = await this.#gate(current, previousScheme, ac.signal);
        } catch (e) {
          return this.#failure(e, ac.signal, budgets);
        }
        if (!gated.ok) return gated.outcome;
        hops.push(gated.href);
        const agent = this.#agent(gated.pinned, budgets.connectTimeoutMs, budgets.totalTimeoutMs);
        try {
          const res = await request(gated.href, {
            dispatcher: agent,
            method: "GET",
            headers: {
              "user-agent": this.#ua,
              accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
            },
            signal: ac.signal,
          });
          if (REDIRECT_STATUSES.has(res.statusCode)) {
            drop(res.body);
            const location = headerValue(res.headers.location);
            if (!location) {
              return {
                kind: "error",
                error: "http_status",
                status: res.statusCode,
                message: `HTTP ${res.statusCode} without Location`,
              };
            }
            if (redirects >= budgets.maxRedirects) {
              return { kind: "blocked", reason: `too many redirects (more than ${budgets.maxRedirects})` };
            }
            let next: string;
            try {
              next = new URL(location, gated.href).href;
            } catch {
              return { kind: "blocked", reason: "redirect target is not a valid URL" };
            }
            redirects++;
            previousScheme = gated.scheme;
            current = next;
            continue;
          }
          const contentType = headerValue(res.headers["content-type"]) ?? "";
          const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
          if (!(ALLOWED_CONTENT_TYPES as readonly string[]).includes(mime)) {
            drop(res.body);
            return {
              kind: "error",
              error: "content_type",
              status: res.statusCode,
              message: `content type ${mime === "" ? "(none)" : mime} refused`,
            };
          }
          const announced = headerValue(res.headers["content-length"]);
          if (announced !== null && /^\d+$/.test(announced) && Number(announced) > budgets.maxBytes) {
            drop(res.body);
            return {
              kind: "error",
              error: "too_large",
              status: res.statusCode,
              message: `Content-Length ${announced} above the ${budgets.maxBytes}-byte cap`,
            };
          }
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          let truncated = false;
          for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
            const room = budgets.maxBytes - bytes;
            if (chunk.length > room) {
              if (room > 0) chunks.push(chunk.subarray(0, room));
              bytes += Math.max(0, room);
              truncated = true;
              break;
            }
            chunks.push(chunk);
            bytes += chunk.length;
          }
          if (truncated) drop(res.body);
          const all = new Uint8Array(bytes);
          let off = 0;
          for (const c of chunks) {
            all.set(c, off);
            off += c.length;
          }
          return {
            kind: "ok",
            finalUrl: gated.href,
            status: res.statusCode,
            hops,
            bytes,
            truncated,
            contentType,
            body: decodeBody(all, contentType, truncated),
          };
        } catch (e) {
          return this.#failure(e, ac.signal, budgets);
        } finally {
          agent.destroy().catch(() => undefined);
        }
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  #failure(e: unknown, signal: AbortSignal, budgets: FetchBudgets): FetchOutcome {
    if (signal.aborted && signal.reason === CANCEL) return { kind: "error", error: "cancelled", message: "Cancelled" };
    if (signal.aborted && signal.reason === TIMEOUT) {
      return { kind: "error", error: "timeout", message: `total timeout after ${budgets.totalTimeoutMs} ms` };
    }
    const code = errorCode(e);
    let kind: FetchErrorKind = "network";
    let message = this.#o.redactor.redactError(e);
    if (code === "UND_ERR_CONNECT_TIMEOUT") {
      kind = "timeout";
      message = `connect timeout after ${budgets.connectTimeoutMs} ms`;
    } else if (code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT") {
      kind = "timeout";
      message = `total timeout after ${budgets.totalTimeoutMs} ms`;
    } else if (code.startsWith("ERR_TLS") || code.includes("CERT") || code.startsWith("ERR_SSL")) {
      kind = "tls";
    }
    return { kind: "error", error: kind, message };
  }
}

/** Stops reading a response body without surfacing the resulting abort as an unhandled error. */
function drop(body: { on(event: "error", fn: () => void): unknown; destroy(): unknown }): void {
  body.on("error", () => undefined);
  body.destroy();
}

/** Races a promise against an abort signal (resolvers need not honour the signal themselves). */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
