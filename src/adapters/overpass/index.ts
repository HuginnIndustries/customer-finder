// spec-M44 adapters/overpass (A01) — the Overpass `ProspectSource` (spec §Overpass protocol, spec-R226…R233): opt-in
// only (no default endpoint), one union query per discovery run (`buildOverpassQuery`, canonical text), area by
// relation id else the global bbox, areas above `osm.overpass.maxAreaKm2` refused ("Use the offline extract for large
// areas"), a process-wide single flight, rolling 24 h caps per endpoint over `api_usage` (`skipped_budget`), the
// `/api/status` preflight (wait ≤ 60 s, else skipped `busy`), backoff on 429 / 406 / 504 / timeout (≥ 30 s, 30 s then
// 60 s, at most 3 attempts), `POST data=<query>` with the identifying User-Agent, no redirects, a 16 MiB cap, connect
// 5 s / total 45 s, `remark` = failure, and the `online_query` cache of spec-R232 (key sha256(endpoint + query),
// membership through `import_run_records`, hit only when the link count equals `rows_upserted`).
import { createHash } from "node:crypto";
import { Agent, type Dispatcher, request } from "undici";
import type { OsmSelector } from "../../domain/catalogue/index.js";
import type { NormalisedRecord, SearchArea, SourceOutcome } from "../../domain/model/index.js";
import {
  buildOverpassQuery,
  type OsmTags,
  type OverpassAreaSpec,
  osmElementToRecord,
  overpassAreaOf,
  parseOverpassStatus,
} from "../../domain/osm/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { redactAndTruncate } from "../../domain/redact/index.js";
import { collapseWhitespace } from "../../domain/text/index.js";
import type { Clock } from "../../ports/clock.js";
import type { Logger } from "../../ports/logger.js";
import type { ProspectSource, SourceQueryContext, SourceSelector } from "../../ports/sources.js";
import type { Store, StoredRecord } from "../../ports/store.js";
import type { UsageLedger } from "../../ports/usage.js";

export const PUBLIC_OVERPASS_ENDPOINT = "https://overpass-api.de/api/interpreter";
export const PUBLIC_OVERPASS_HOST = "overpass-api.de";
export const PUBLIC_MAX_REQUESTS = 100;
export const PUBLIC_MAX_BYTES = 10_000_000;
export const OVERPASS_MAX_BYTES = 16 * 1024 * 1024;
export const OVERPASS_CONNECT_TIMEOUT_MS = 5_000;
export const OVERPASS_TOTAL_TIMEOUT_MS = 45_000;
export const OVERPASS_STATUS_MAX_WAIT_S = 60;
export const OVERPASS_BACKOFF_MS: readonly number[] = [30_000, 60_000];
export const OVERPASS_BUSY_MESSAGE = "Overpass is busy — try later or use the offline extract";
export const LARGE_AREA_MESSAGE = "Use the offline extract for large areas";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface OverpassConfig {
  mode: "off" | "public" | "custom";
  endpoint: string | null;
  policyAcknowledgedAt: string | null;
  maxRequestsPerDay: number;
  maxBytesPerDay: number;
  cacheTtlDays: number;
  maxAreaKm2: number;
}

export interface OverpassOptions {
  config: () => OverpassConfig;
  /** `network.contact` (empty → "local install"). */
  contact: () => string;
  version: string;
  clock: Clock;
  usage: UsageLedger;
  store: Store;
  redactor: Redactor;
  logger?: Logger;
  dispatcher?: Dispatcher;
}

/** Area of a bbox in km² (spherical approximation; spec-R228 area rule). */
export function bboxAreaKm2(b: { s: number; w: number; n: number; e: number }): number {
  const kmPerDeg = 111.32;
  const mid = ((b.s + b.n) / 2) * (Math.PI / 180);
  return Math.abs(b.n - b.s) * kmPerDeg * Math.abs(b.e - b.w) * kmPerDeg * Math.cos(mid);
}

/** The canonical query and its cache key (spec-R232: only an identical request hits). */
export function overpassRequestKey(endpoint: string, query: string): string {
  return createHash("sha256").update(`${endpoint}\n${query}`).digest("hex");
}

// process-wide single flight (spec-R227): one Overpass request in flight per app instance
let flight: Promise<unknown> = Promise.resolve();
function single<T>(fn: () => Promise<T>): Promise<T> {
  const run = flight.then(fn, fn);
  flight = run.catch(() => undefined);
  return run;
}

type Http =
  | { kind: "ok"; status: number; text: string; bytes: number }
  | { kind: "error"; reason: "timeout" | "network" | "too_large" | "cancelled"; message: string; bytes: number };

interface OverpassElement {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: OsmTags;
}

export function fromStored(r: StoredRecord): NormalisedRecord {
  const { id: _i, importRunId: _r, geoPrecision: _g, firstSeenAt: _f, lastSeenAt: _l, staleSince: _s, ...rest } = r;
  return rest;
}

export class OverpassSource implements ProspectSource {
  readonly id = "osm_overpass" as const;
  readonly #o: OverpassOptions;
  #dispatcher: Dispatcher | null;
  /** Requests sent (method, url, body, headers, clock time) — diagnostics and tests. */
  readonly sent: { method: string; url: string; body: string | null; headers: Record<string, string>; at: number }[] =
    [];

  constructor(opts: OverpassOptions) {
    this.#o = opts;
    this.#dispatcher = opts.dispatcher ?? null;
  }

  get userAgent(): string {
    const contact = collapseWhitespace(this.#o.contact() ?? "");
    return `customer-finder/${this.#o.version} (+${contact === "" ? "local install" : contact})`;
  }

  #transport(): Dispatcher {
    if (!this.#dispatcher) {
      this.#dispatcher = new Agent({
        connect: { timeout: OVERPASS_CONNECT_TIMEOUT_MS },
        headersTimeout: OVERPASS_TOTAL_TIMEOUT_MS,
        bodyTimeout: OVERPASS_TOTAL_TIMEOUT_MS,
      });
    }
    return this.#dispatcher;
  }

  /** The effective endpoint, or null when the opt-in is incomplete (spec-R226: no default endpoint). */
  endpoint(cfg = this.#o.config()): string | null {
    if (cfg.mode === "public") return cfg.policyAcknowledgedAt ? PUBLIC_OVERPASS_ENDPOINT : null;
    if (cfg.mode === "custom") return cfg.endpoint;
    return null;
  }

  async query(
    area: SearchArea,
    selectors: readonly SourceSelector[],
    signal: AbortSignal,
    ctx: SourceQueryContext = { operationId: "source_query", operationKind: "source_query" },
  ): Promise<SourceOutcome> {
    const cancelled: SourceOutcome = { kind: "error", message: "Cancelled", retryable: false };
    if (signal.aborted) return cancelled;
    const cfg = this.#o.config();
    const endpoint = this.endpoint(cfg);
    if (!endpoint) return { kind: "skipped", reason: "needs_opt_in" };
    const spec = overpassAreaOf(area);
    if (!spec) return { kind: "skipped", reason: "needs_area" };
    const sizeBox = area.bbox ?? (spec.kind === "bbox" ? spec : null);
    if (sizeBox && bboxAreaKm2(sizeBox) > cfg.maxAreaKm2) return { kind: "skipped", reason: "area_too_large" };
    const sels = selectors.map((s) => s.selector as unknown as OsmSelector);
    if (sels.length === 0) return { kind: "ok", records: [], truncated: false, warnings: [] };
    const query = buildOverpassQuery(spec, sels);
    const key = overpassRequestKey(endpoint, query);

    // cache (spec-R232): exactly the hit run's linked records, never a request
    const now = this.#o.clock.nowIso();
    const hit = this.#o.store.repos.importRuns.cacheHit(this.id, key, now);
    if (hit) {
      const records = this.#o.store.repos.records.runRecords(hit.id).map(fromStored);
      const out: SourceOutcome = { kind: "ok", records, truncated: hit.truncated, warnings: [] };
      if (hit.vintage) out.vintage = hit.vintage;
      if (hit.dataTimestamp) out.dataTimestamp = hit.dataTimestamp;
      return out;
    }
    const damaged = this.#o.store.repos.importRuns
      .list({ sourceId: this.id, limit: 50 })
      .find((r) => r.requestHash === key && r.status === "succeeded" && (r.expiresAt ?? "") > now);
    if (damaged) {
      this.#o.logger?.warn("overpass.cache_damaged", { runId: damaged.id, message: "link count differs; re-querying" });
    }

    return single(async () => {
      if (signal.aborted) return cancelled;
      const host = new URL(endpoint).hostname;
      // caps (spec-R231): every request to the endpoint counts; the public host can never exceed 100 / 10 MB
      const isPublic = host === PUBLIC_OVERPASS_HOST;
      const maxReq = isPublic ? Math.min(cfg.maxRequestsPerDay, PUBLIC_MAX_REQUESTS) : cfg.maxRequestsPerDay;
      const maxBytes = isPublic ? Math.min(cfg.maxBytesPerDay, PUBLIC_MAX_BYTES) : cfg.maxBytesPerDay;
      const overCap = (): boolean => {
        const since = new Date(this.#o.clock.now().getTime() - DAY_MS).toISOString();
        const m = this.#o.usage.meter("overpass", host, since);
        return m.requests >= maxReq || m.bytes >= maxBytes;
      };
      const skipBudget = (): SourceOutcome => {
        this.#record(ctx, host, "skipped_budget", 0, this.#o.clock.now().getTime());
        return { kind: "skipped", reason: "budget" };
      };
      if (overCap()) return skipBudget();

      // status preflight (spec-R229); a custom endpoint without a status page is tolerated
      const status = await this.#http("GET", `${new URL(endpoint).origin}/api/status`, null, signal, ctx, host, 10_000);
      if (signal.aborted) return cancelled;
      if (status.kind === "ok" && status.status === 200) {
        const s = parseOverpassStatus(status.text);
        if (s.free <= 0 && s.waitS !== null) {
          if (s.waitS > OVERPASS_STATUS_MAX_WAIT_S) return { kind: "skipped", reason: "busy" };
          try {
            await this.#o.clock.sleep(s.waitS * 1000, signal);
          } catch {
            return cancelled;
          }
        }
      }

      // the query, with backoff on 429 / 406 / 504 / timeout (spec-R230)
      for (let attempt = 0; ; attempt++) {
        if (overCap()) return skipBudget();
        if (ctx.budget) {
          if (ctx.budget.remaining <= 0) return skipBudget();
          ctx.budget.remaining--;
        }
        const r = await this.#http("POST", endpoint, `data=${encodeURIComponent(query)}`, signal, ctx, host);
        if (signal.aborted || (r.kind === "error" && r.reason === "cancelled")) return cancelled;
        const busy =
          (r.kind === "ok" && [429, 406, 504].includes(r.status)) || (r.kind === "error" && r.reason === "timeout");
        if (busy) {
          const wait = OVERPASS_BACKOFF_MS[attempt];
          if (wait === undefined) return { kind: "error", message: OVERPASS_BUSY_MESSAGE, retryable: true };
          try {
            await this.#o.clock.sleep(wait, signal);
          } catch {
            return cancelled;
          }
          continue;
        }
        if (r.kind === "error") {
          return {
            kind: "error",
            message:
              r.reason === "too_large"
                ? "Overpass response larger than 16 MiB — narrow the area"
                : redactAndTruncate(this.#o.redactor, `Overpass request failed: ${r.message}`),
            retryable: r.reason === "network",
          };
        }
        if (r.status !== 200) {
          return {
            kind: "error",
            message: redactAndTruncate(this.#o.redactor, `Overpass answered HTTP ${r.status}`),
            retryable: r.status >= 500,
          };
        }
        return this.#accept(r.text, endpoint, key, spec, cfg, ctx, signal);
      }
    });
  }

  /** Parses a 200 answer, persists the `online_query` run with its record links and returns the records. */
  #accept(
    text: string,
    endpoint: string,
    key: string,
    spec: OverpassAreaSpec,
    cfg: OverpassConfig,
    ctx: SourceQueryContext,
    signal: AbortSignal,
  ): SourceOutcome {
    let json: { elements?: unknown; remark?: unknown; osm3s?: { timestamp_osm_base?: unknown; copyright?: unknown } };
    try {
      json = JSON.parse(text);
    } catch {
      return { kind: "error", message: "Overpass answered with invalid JSON", retryable: true };
    }
    if (typeof json.remark === "string" && json.remark.trim() !== "") {
      return {
        kind: "error",
        message: redactAndTruncate(this.#o.redactor, `Overpass error: ${json.remark.trim()}`),
        retryable: false,
      };
    }
    if (!Array.isArray(json.elements))
      return { kind: "error", message: "Overpass response has no elements", retryable: false };
    const records: NormalisedRecord[] = [];
    const seen = new Set<string>();
    for (const el of json.elements as OverpassElement[]) {
      if (!el || (el.type !== "node" && el.type !== "way" && el.type !== "relation") || el.id === undefined) continue;
      const tags = el.tags ?? {};
      if (!tags.name) continue;
      const lat = el.lat ?? el.center?.lat;
      const lon = el.lon ?? el.center?.lon;
      const rec = osmElementToRecord(
        "osm_overpass",
        el.type,
        el.id,
        tags,
        lat !== undefined && lon !== undefined ? { lat, lon } : undefined,
      );
      if (seen.has(rec.sourceKey)) continue;
      seen.add(rec.sourceKey);
      records.push(rec);
    }
    const base = typeof json.osm3s?.timestamp_osm_base === "string" ? json.osm3s.timestamp_osm_base : null;
    const copyright = typeof json.osm3s?.copyright === "string" ? json.osm3s.copyright : null;
    const at = this.#o.clock.nowIso();
    const expires = new Date(this.#o.clock.now().getTime() + cfg.cacheTtlDays * DAY_MS).toISOString();
    // the abort signal reaches the cache write too (A04 F12): a cancelled query never commits a run
    if (
      !persistUnlessCancelled(signal, () =>
        this.#o.store.transaction((tx) => {
          const runId = tx.importRuns.start({
            operationId: ctx.operationId,
            sourceId: this.id,
            kind: "online_query",
            scope: { area: spec, ...(copyright ? { copyright } : {}) },
            requestHash: key,
            url: endpoint,
            fileName: null,
            bytes: null,
            sha256: null,
            etag: null,
            lastModified: null,
            vintage: base,
            dataTimestamp: base,
            mapping: null,
            expiresAt: expires,
          });
          const ids = records.length > 0 ? tx.records.upsertBatch(runId, records, at) : [];
          tx.records.linkRunRecords(runId, ids);
          tx.importRuns.finish(
            runId,
            {
              status: "succeeded",
              rowsIn: records.length,
              rowsUpserted: ids.length,
              vintage: base,
              dataTimestamp: base,
            },
            at,
          );
        }, signal),
      )
    )
      return { kind: "error", message: "Cancelled", retryable: false };
    const out: SourceOutcome = { kind: "ok", records, truncated: false, warnings: [] };
    if (base) {
      out.vintage = base;
      out.dataTimestamp = base;
    }
    return out;
  }

  #record(
    ctx: SourceQueryContext,
    host: string,
    outcome: "ok" | "error" | "cancelled" | "skipped_budget",
    bytes: number,
    startedMs: number,
  ): void {
    this.#o.usage.record({
      operationId: ctx.operationId,
      operationKind: ctx.operationKind,
      service: "overpass",
      provider: host,
      outcome,
      bytes,
      durationMs: Math.max(0, this.#o.clock.now().getTime() - startedMs),
    });
  }

  /** One request: no redirects, streamed with the 16 MiB cap, total timer; metered. Never rejects. */
  async #http(
    method: "GET" | "POST",
    url: string,
    body: string | null,
    signal: AbortSignal,
    ctx: SourceQueryContext,
    host: string,
    totalMs = OVERPASS_TOTAL_TIMEOUT_MS,
  ): Promise<Http> {
    const started = this.#o.clock.now().getTime();
    const headers: Record<string, string> = { "user-agent": this.userAgent, accept: "application/json, text/plain" };
    if (body !== null) headers["content-type"] = "application/x-www-form-urlencoded";
    this.sent.push({ method, url, body, headers: { ...headers }, at: started });
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, totalMs);
    let bytes = 0;
    try {
      const res = await request(url, {
        method,
        headers,
        ...(body !== null ? { body } : {}),
        signal: ac.signal,
        dispatcher: this.#transport(),
      });
      const chunks: Buffer[] = [];
      for await (const c of res.body) {
        const b = c as Buffer;
        bytes += b.length;
        if (bytes > OVERPASS_MAX_BYTES) {
          res.body.destroy();
          this.#record(ctx, host, "error", bytes, started);
          return { kind: "error", reason: "too_large", message: "response too large", bytes };
        }
        chunks.push(b);
      }
      this.#record(ctx, host, res.statusCode < 400 ? "ok" : "error", bytes, started);
      if (res.statusCode >= 300 && res.statusCode < 400) {
        return { kind: "ok", status: res.statusCode, text: "", bytes };
      }
      return { kind: "ok", status: res.statusCode, text: Buffer.concat(chunks).toString("utf8"), bytes };
    } catch (e) {
      if (signal.aborted) {
        this.#record(ctx, host, "cancelled", bytes, started);
        return { kind: "error", reason: "cancelled", message: "Cancelled", bytes };
      }
      this.#record(ctx, host, "error", bytes, started);
      if (timedOut) return { kind: "error", reason: "timeout", message: `timed out after ${totalMs / 1000} s`, bytes };
      return { kind: "error", reason: "network", message: (e as Error).message, bytes };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Runs a cache-write transaction; false when the signal aborted it (rolled back), other errors propagate. */
function persistUnlessCancelled(signal: AbortSignal, write: () => void): boolean {
  if (signal.aborted) return false;
  try {
    write();
    return true;
  } catch (e) {
    if (signal.aborted || (e as Error).name === "AbortError") return false;
    throw e;
  }
}
