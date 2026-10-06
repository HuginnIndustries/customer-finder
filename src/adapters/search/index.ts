// spec-M15 adapters/search — Serper, SerpAPI and Google CSE clients on **fixed origins** (spec §Search provider
// protocol; spec-R128; R-SEM-02, R-SEM-03, R-SEM-06). No origin parameter exists: the host is a constant of each
// class. No redirects (a 3xx is a `provider_error`, nothing is sent to the `Location`), header auth where the
// provider supports it (Serper `X-API-KEY`), query-string keys only where required (SerpAPI `api_key`, Google `key`)
// and redacted from every message, `User-Agent: customer-finder/<version>`, connect 5 s / total 15 s, a 2 MiB
// streaming cap, one undici pool per provider. The location is never a provider parameter (spec-R046). Responses go
// through the pure normaliser (spec-M08). Never rejects. Usage rows are written by the calling service.
import { type Dispatcher, Pool, request } from "undici";
import type { SearchErrorReason, SearchOutcome, SearchProviderId } from "../../domain/model/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { normaliseSearchResponse } from "../../domain/search-normalise/index.js";
import type { Clock } from "../../ports/clock.js";
import type { SearchProvider, SearchRequest } from "../../ports/search.js";

export const SEARCH_CONNECT_TIMEOUT_MS = 5_000;
export const SEARCH_TOTAL_TIMEOUT_MS = 15_000;
export const SEARCH_MAX_BYTES = 2 * 1024 * 1024;

/** The only origins the search clients ever contact (spec-R120 class 3). */
export const SEARCH_ORIGINS = Object.freeze({
  serper: "https://google.serper.dev",
  serpapi: "https://serpapi.com",
  google_cse: "https://www.googleapis.com",
} as const satisfies Record<SearchProviderId, string>);

export interface SearchAdapterOptions {
  key: string;
  /** Google CSE engine id (required for `google_cse`). */
  googleCx?: string | null;
  /** App version for the User-Agent. */
  version: string;
  clock: Clock;
  /** Shared redactor; the adapter registers its key before any request. */
  redactor: Redactor;
  /**
   * Transport. Default: one undici `Pool` on the provider's fixed origin with the connect timeout. Tests pass an
   * undici `MockAgent`; the request URL (origin included) is fixed either way.
   */
  dispatcher?: Dispatcher;
}

interface Built {
  method: "GET" | "POST";
  path: string;
  headers: Record<string, string>;
  body?: string;
}

type Raw = { kind: "response"; status: number; body: unknown } | { kind: "failed"; outcome: SearchOutcome };

const TIMEOUT = Symbol("timeout");
const CANCEL = Symbol("cancel");

abstract class FixedHostSearch implements SearchProvider {
  abstract readonly id: SearchProviderId;
  protected readonly key: string;
  readonly #o: SearchAdapterOptions;
  #dispatcher: Dispatcher | null;

  constructor(opts: SearchAdapterOptions) {
    this.#o = opts;
    this.key = opts.key;
    opts.redactor.register(opts.key);
    this.#dispatcher = opts.dispatcher ?? null;
  }

  protected abstract build(req: SearchRequest): Built;

  protected get userAgent(): string {
    return `customer-finder/${this.#o.version}`;
  }

  #transport(): Dispatcher {
    if (!this.#dispatcher) {
      this.#dispatcher = new Pool(SEARCH_ORIGINS[this.id], {
        connect: { timeout: SEARCH_CONNECT_TIMEOUT_MS },
        headersTimeout: SEARCH_TOTAL_TIMEOUT_MS,
        bodyTimeout: SEARCH_TOTAL_TIMEOUT_MS,
      });
    }
    return this.#dispatcher;
  }

  #error(message: string, reason: SearchErrorReason, retryable: boolean, status?: number): SearchOutcome {
    return {
      kind: "provider_error",
      provider: this.id,
      message: this.#o.redactor.redact(message),
      retryable,
      reason,
      ...(status !== undefined ? { status } : {}),
    };
  }

  async search(req: SearchRequest): Promise<SearchOutcome> {
    if (req.signal.aborted) return { kind: "cancelled" };
    let raw: Raw;
    try {
      raw = await this.#send(this.build(req), req.signal);
    } catch (e) {
      raw = { kind: "failed", outcome: this.#error(this.#o.redactor.redactError(e), "network", true) };
    }
    if (raw.kind === "failed") return raw.outcome;
    if (req.signal.aborted) return { kind: "cancelled" };
    const out = normaliseSearchResponse(this.id, raw.status, raw.body, {
      query: req.query,
      retrievedAt: this.#o.clock.nowIso(),
      cap: req.maxResults,
      idStart: req.idStart,
    });
    if (out.kind === "provider_error") {
      return {
        ...out,
        message: this.#o.redactor.redact(out.message),
        reason: raw.status >= 300 && raw.status < 400 ? "redirect" : "http",
      };
    }
    if (out.kind === "shape_drift") return { ...out, detail: this.#o.redactor.redact(out.detail) };
    return out;
  }

  async #send(b: Built, signal: AbortSignal): Promise<Raw> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(TIMEOUT), SEARCH_TOTAL_TIMEOUT_MS);
    const onAbort = () => ac.abort(CANCEL);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await request(`${SEARCH_ORIGINS[this.id]}${b.path}`, {
        dispatcher: this.#transport(),
        method: b.method,
        headers: { "user-agent": this.userAgent, accept: "application/json", ...b.headers },
        ...(b.body !== undefined ? { body: b.body } : {}),
        signal: ac.signal,
      });
      if (res.statusCode >= 300 && res.statusCode < 400) {
        // never followed (R-SEM-03): the Location is not contacted and the key never leaves for another host
        drop(res.body);
        return { kind: "response", status: res.statusCode, body: null };
      }
      const announced = Number(res.headers["content-length"] ?? Number.NaN);
      if (Number.isFinite(announced) && announced > SEARCH_MAX_BYTES) {
        drop(res.body);
        return {
          kind: "failed",
          outcome: this.#error(
            `response of ${announced} bytes above the 2 MiB cap`,
            "too_large",
            false,
            res.statusCode,
          ),
        };
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of res.body as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > SEARCH_MAX_BYTES) {
          drop(res.body);
          return {
            kind: "failed",
            outcome: this.#error("response above the 2 MiB cap", "too_large", false, res.statusCode),
          };
        }
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown = null;
      if (text.trim() !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            return {
              kind: "failed",
              outcome: { kind: "shape_drift", provider: this.id, detail: "response body is not JSON" },
            };
          }
        }
      }
      return { kind: "response", status: res.statusCode, body };
    } catch (e) {
      if (ac.signal.aborted && ac.signal.reason === CANCEL) return { kind: "failed", outcome: { kind: "cancelled" } };
      if (ac.signal.aborted && ac.signal.reason === TIMEOUT) {
        return {
          kind: "failed",
          outcome: this.#error(`timeout after ${SEARCH_TOTAL_TIMEOUT_MS / 1000} s`, "timeout", true),
        };
      }
      const code = (e as { code?: string }).code ?? "";
      if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT") {
        return { kind: "failed", outcome: this.#error(this.#o.redactor.redactError(e), "timeout", true) };
      }
      return { kind: "failed", outcome: this.#error(this.#o.redactor.redactError(e), "network", true) };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Closes the provider pool (app shutdown). */
  async close(): Promise<void> {
    if (this.#dispatcher && !this.#o.dispatcher) await this.#dispatcher.close();
  }
}

function drop(body: { on(event: "error", fn: () => void): unknown; destroy(): unknown }): void {
  body.on("error", () => undefined);
  body.destroy();
}

/** Serper: `POST https://google.serper.dev/search` with JSON `{q, num}` and the key in `X-API-KEY`. */
export class SerperSearch extends FixedHostSearch {
  readonly id = "serper" as const;
  protected build(req: SearchRequest): Built {
    return {
      method: "POST",
      path: "/search",
      headers: { "content-type": "application/json", "x-api-key": this.key },
      body: JSON.stringify({ q: req.query, num: req.num }),
    };
  }
}

/** SerpAPI: `GET https://serpapi.com/search.json?engine=google&q=…&num=…&api_key=…` (query-string key, redacted). */
export class SerpApiSearch extends FixedHostSearch {
  readonly id = "serpapi" as const;
  protected build(req: SearchRequest): Built {
    const q = new URLSearchParams({ engine: "google", q: req.query, num: String(req.num), api_key: this.key });
    return { method: "GET", path: `/search.json?${q.toString()}`, headers: {} };
  }
}

/**
 * Google CSE: `GET https://www.googleapis.com/customsearch/v1?cx=…&q=…&num=min(n,10)` with the key in the
 * `x-goog-api-key` header (Google APIs' documented header form of the API key; spec-R128 "header auth where the
 * provider supports it", A04 F9) — never in the URL. Location not added.
 */
export class GoogleCseSearch extends FixedHostSearch {
  readonly id = "google_cse" as const;
  readonly #cx: string;
  constructor(opts: SearchAdapterOptions) {
    super(opts);
    this.#cx = opts.googleCx ?? "";
  }
  protected build(req: SearchRequest): Built {
    const q = new URLSearchParams({ cx: this.#cx, q: req.query, num: String(Math.min(req.num, 10)) });
    return { method: "GET", path: `/customsearch/v1?${q.toString()}`, headers: { "x-goog-api-key": this.key } };
  }
}

/** The `SearchFactory` of the settings service (spec-M21) over the real adapters. */
export function createSearchProvider(
  provider: SearchProviderId,
  opts: SearchAdapterOptions,
): SerperSearch | SerpApiSearch | GoogleCseSearch {
  switch (provider) {
    case "serper":
      return new SerperSearch(opts);
    case "serpapi":
      return new SerpApiSearch(opts);
    case "google_cse":
      return new GoogleCseSearch(opts);
  }
}
