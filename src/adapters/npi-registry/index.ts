// spec-M46 adapters/npi-registry (A01) — the NPI Registry `ProspectSource` (spec §NPI Registry protocol, spec-R245, R246):
// opt-in only; one tile per (area city + state, mapping `taxonomy_description`), pages `skip = 0, 200, …, 1000`
// (≤ 6 per tile; a full sixth page = the API's 1 200-record cap → `truncated`, "Results truncated — narrow the area"),
// never `state` alone, ≥ 1 s between requests (process-wide, on the injected clock), each page one call against the
// run's `budgets.onlineSourceQueries` (review F16), fixed host, no redirects, connect 5 s / total 15 s, 2 MiB cap,
// response read defensively with zod; rows whose `enumeration_type` is not `NPI-2` are dropped before normalisation
// (spec-R245 — individuals never reach a record, a log line or a prospect). Cache: one `online_query` run per tile
// (key sha256(endpoint + city + state + taxonomy_description), `npi.cacheTtlDays`), records linked in
// `import_run_records`, hits per spec-R232 (link set, count guard, `truncated` warning repeated).
import { createHash } from "node:crypto";
import { Agent, type Dispatcher, request } from "undici";
import { z } from "zod";
import {
  type NormalisedRecord,
  NPI_REGISTRY_HOST,
  type SearchArea,
  type SourceOutcome,
} from "../../domain/model/index.js";
import { finaliseRecord } from "../../domain/records/index.js";
import { type Redactor, redactAndTruncate } from "../../domain/redact/index.js";
import { collapseWhitespace } from "../../domain/text/index.js";
import type { Clock } from "../../ports/clock.js";
import type { ProspectSource, SourceQueryContext, SourceSelector } from "../../ports/sources.js";
import type { Store, StoredRecord } from "../../ports/store.js";
import type { UsageLedger } from "../../ports/usage.js";

export const NPI_ENDPOINT = "https://npiregistry.cms.hhs.gov/api/";
/** The fixed host (spec-R120 class 3; the constant lives in domain/model, A05 §9.5). */
export const NPI_HOST = NPI_REGISTRY_HOST;
export const NPI_PAGE_SIZE = 200;
export const NPI_MAX_PAGES = 6;
export const NPI_MAX_BYTES = 2 * 1024 * 1024;
export const NPI_CONNECT_TIMEOUT_MS = 5_000;
export const NPI_TOTAL_TIMEOUT_MS = 15_000;
export const NPI_MIN_INTERVAL_MS = 1_000;
export const NPI_TRUNCATED_WARNING = "Results truncated — narrow the area";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The process-wide pacing of the NPI Registry (≥ 1 s between requests, one queue; review R2): an App owns one by
 * default, and a shell that opens many Apps in one process (the MCP server, A05 §4) passes the same object to each.
 */
export class NpiPacing {
  lastRequestAt = Number.NEGATIVE_INFINITY;
  chain: Promise<unknown> = Promise.resolve();
}

export interface NpiOptions {
  config: () => { enabled: boolean; acknowledgedAt: string | null; cacheTtlDays: number };
  contact: () => string;
  version: string;
  clock: Clock;
  usage: UsageLedger;
  store: Store;
  redactor: Redactor;
  dispatcher?: Dispatcher;
  /** Overrides the endpoint (tests point it at a 127.0.0.1 stub); the host stays the only one requested. */
  endpoint?: string;
  /** The process-wide pacing (review R2); default: a fresh one for this instance. */
  pacing?: NpiPacing;
}

// ---------------------------------------------------------------- response (all optional; spec-SP8 unverified names)

const Str = z.string().optional().catch(undefined);
const AddressSchema = z
  .object({
    address_purpose: Str,
    address_1: Str,
    address_2: Str,
    city: Str,
    state: Str,
    postal_code: Str,
    telephone_number: Str,
  })
  .passthrough();
const ResultSchema = z
  .object({
    number: z.union([z.string(), z.number()]).optional().catch(undefined),
    enumeration_type: Str,
    basic: z
      .object({
        organization_name: Str,
        authorized_official_first_name: Str,
        authorized_official_last_name: Str,
        authorized_official_title_or_position: Str,
        status: Str,
      })
      .passthrough()
      .optional()
      .catch(undefined),
    addresses: z.array(AddressSchema.catch({})).optional().catch(undefined),
    taxonomies: z
      .array(
        z
          .object({ code: Str, desc: Str, primary: z.boolean().optional().catch(undefined) })
          .passthrough()
          .catch({}),
      )
      .optional()
      .catch(undefined),
    other_names: z
      .array(z.object({ organization_name: Str }).passthrough().catch({}))
      .optional()
      .catch(undefined),
  })
  .passthrough();
const PageSchema = z.object({
  result_count: z.number().optional().catch(undefined),
  results: z.array(z.unknown()).optional(),
  Errors: z.unknown().optional(),
});

/**
 * One NPI result → a record, or null. Anything but `NPI-2` is dropped here, before any field is read (spec-R245).
 * `codes.taxonomy_query` is the tile's query string (the selector grammar of `npi_registry`).
 */
export function npiResultToRecord(raw: unknown, taxonomyQuery: string): NormalisedRecord | null {
  if (!raw || typeof raw !== "object" || (raw as { enumeration_type?: unknown }).enumeration_type !== "NPI-2") {
    return null;
  }
  const p = ResultSchema.safeParse(raw);
  if (!p.success) return null;
  const r = p.data;
  const number = r.number === undefined ? "" : String(r.number).trim();
  const name = r.basic?.organization_name?.trim();
  if (!/^\d{10}$/.test(number) || !name) return null;
  const addrs = r.addresses ?? [];
  const loc = addrs.find((a) => a.address_purpose?.toUpperCase() === "LOCATION") ?? addrs[0];
  const tax = r.taxonomies?.find((t) => t.primary) ?? r.taxonomies?.[0];
  const official = [r.basic?.authorized_official_first_name, r.basic?.authorized_official_last_name]
    .map((x) => x?.trim() ?? "")
    .filter((x) => x !== "")
    .join(" ");
  const alt = (r.other_names ?? []).map((o) => o.organization_name?.trim() ?? "").filter((x) => x !== "" && x !== name);
  const codes: Record<string, string> = { taxonomy_query: taxonomyQuery };
  if (tax?.code) codes.taxonomy_code = tax.code;
  if (tax?.desc) codes.taxonomy_desc = tax.desc;
  const rec: NormalisedRecord = {
    sourceId: "npi_registry",
    sourceKey: number,
    name,
    status: r.basic?.status && r.basic.status !== "A" ? "inactive" : "open",
    verifyFlag: false,
    chainFlag: false,
    codes,
    codesText: [tax?.code, tax?.desc].filter(Boolean).join(" "),
    extra: { publicPage: `https://npiregistry.cms.hhs.gov/provider-view/${number}` },
  };
  if (alt.length > 0) rec.altNames = alt;
  if (loc?.address_1) rec.street = [loc.address_1, loc.address_2].filter(Boolean).join(", ");
  if (loc?.city) rec.city = loc.city;
  if (loc?.state) rec.state = loc.state;
  // NPPES writes ZIP+4 without a hyphen (`668010002`)
  if (loc?.postal_code) rec.postcode = /^\d{9}$/.test(loc.postal_code) ? loc.postal_code.slice(0, 5) : loc.postal_code;
  if (loc?.telephone_number) rec.phone = loc.telephone_number;
  if (official) {
    rec.contactName = official;
    const title = r.basic?.authorized_official_title_or_position?.trim();
    if (title) rec.contactTitle = title;
  }
  return finaliseRecord(rec);
}

/** Cache key of one tile (spec-R246). */
export function npiTileKey(endpoint: string, city: string, state: string, taxonomy: string): string {
  return createHash("sha256").update(`${endpoint}\n${city}\n${state}\n${taxonomy}`).digest("hex");
}

/** The page URL (never `state` alone: callers guarantee a city). */
export function npiPageUrl(endpoint: string, city: string, state: string, taxonomy: string, skip: number): string {
  const q = new URLSearchParams({
    version: "2.1",
    enumeration_type: "NPI-2",
    city,
    state,
    taxonomy_description: taxonomy,
    limit: String(NPI_PAGE_SIZE),
    skip: String(skip),
  });
  return `${endpoint}?${q.toString()}`;
}

function fromStored(r: StoredRecord): NormalisedRecord {
  const { id: _i, importRunId: _r, geoPrecision: _g, firstSeenAt: _f, lastSeenAt: _l, staleSince: _s, ...rest } = r;
  return rest;
}

type Page =
  | { kind: "ok"; results: unknown[] }
  | { kind: "error"; message: string; retryable: boolean; cancelled?: boolean };

export class NpiSource implements ProspectSource {
  readonly id = "npi_registry" as const;
  readonly #o: NpiOptions;
  #dispatcher: Dispatcher | null;
  /** Requests sent (URL and clock time) — diagnostics and tests. Never includes response content. */
  readonly sent: { url: string; at: number; headers: Record<string, string> }[] = [];
  // pacing (≥ 1 s between requests, one queue): shared by every NpiSource of the process (review R2)
  readonly #pace: NpiPacing;

  constructor(opts: NpiOptions) {
    this.#o = opts;
    this.#dispatcher = opts.dispatcher ?? null;
    this.#pace = opts.pacing ?? new NpiPacing();
  }

  get endpoint(): string {
    return this.#o.endpoint ?? NPI_ENDPOINT;
  }

  get userAgent(): string {
    const contact = collapseWhitespace(this.#o.contact() ?? "");
    return `customer-finder/${this.#o.version} (+${contact === "" ? "local install" : contact})`;
  }

  #transport(): Dispatcher {
    this.#dispatcher ??= new Agent({
      connect: { timeout: NPI_CONNECT_TIMEOUT_MS },
      headersTimeout: NPI_TOTAL_TIMEOUT_MS,
      bodyTimeout: NPI_TOTAL_TIMEOUT_MS,
    });
    return this.#dispatcher;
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
    if (!cfg.enabled || !cfg.acknowledgedAt) return { kind: "skipped", reason: "needs_opt_in" };
    // the area city is normalised lower-case; the API is sent the conventional capitalisation ("Emporia")
    const city = area.city
      ?.trim()
      .toLowerCase()
      .replace(/(^|[\s-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
    const state = area.state?.trim().toUpperCase();
    if (!city || !state) return { kind: "skipped", reason: "needs_area" }; // never `state` alone
    const tiles = [
      ...new Set(
        selectors
          .map((s) => String((s.selector as { taxonomy_description?: unknown }).taxonomy_description ?? "").trim())
          .filter((d) => d !== ""),
      ),
    ];
    const records: NormalisedRecord[] = [];
    const seen = new Set<string>();
    const warnings: string[] = [];
    let truncated = false;
    let okTiles = 0;
    let budgetStop = false;
    let lastError: SourceOutcome | null = null;
    const push = (rs: readonly NormalisedRecord[]) => {
      for (const r of rs) {
        if (seen.has(r.sourceKey)) continue;
        seen.add(r.sourceKey);
        records.push(r);
      }
    };
    for (const taxonomy of tiles) {
      if (signal.aborted) return cancelled;
      const key = npiTileKey(this.endpoint, city, state, taxonomy);
      const hit = this.#o.store.repos.importRuns.cacheHit(this.id, key, this.#o.clock.nowIso());
      if (hit) {
        push(this.#o.store.repos.records.runRecords(hit.id).map(fromStored));
        if (hit.truncated) truncated = true;
        okTiles++;
        continue;
      }
      if (budgetStop) continue;
      const tile: NormalisedRecord[] = [];
      let full = false;
      let failed: SourceOutcome | null = null;
      for (let page = 0; page < NPI_MAX_PAGES; page++) {
        if (ctx.budget) {
          if (ctx.budget.remaining <= 0) {
            budgetStop = true;
            this.#record(ctx, "skipped_budget", 0, this.#o.clock.now().getTime());
            break;
          }
          ctx.budget.remaining--;
        }
        const r = await this.#page(npiPageUrl(this.endpoint, city, state, taxonomy, page * NPI_PAGE_SIZE), signal, ctx);
        if (r.kind === "error") {
          if (r.cancelled || signal.aborted) return cancelled;
          failed = { kind: "error", message: r.message, retryable: r.retryable };
          break;
        }
        for (const raw of r.results) {
          const rec = npiResultToRecord(raw, taxonomy);
          if (rec) tile.push(rec);
        }
        if (r.results.length < NPI_PAGE_SIZE) break;
        if (page === NPI_MAX_PAGES - 1) full = true;
      }
      if (failed) {
        lastError = failed;
        warnings.push(`${taxonomy}: ${(failed as { message: string }).message}`);
        continue;
      }
      if (budgetStop) {
        warnings.push(`online call budget reached (skipped_budget) — ${taxonomy} and later tiles not queried`);
        push(tile); // partial pages are shown but never cached
        continue;
      }
      if (full) truncated = true;
      if (
        !this.#persist(ctx, key, { city, state, taxonomy_description: taxonomy }, tile, full, cfg.cacheTtlDays, signal)
      )
        return cancelled;
      push(tile);
      okTiles++;
    }
    if (truncated) warnings.push(NPI_TRUNCATED_WARNING);
    if (okTiles === 0 && records.length === 0) {
      if (lastError) return lastError;
      if (budgetStop) return { kind: "skipped", reason: "budget" };
    }
    return { kind: "ok", records, truncated, warnings };
  }

  #persist(
    ctx: SourceQueryContext,
    key: string,
    scope: Record<string, string>,
    tile: readonly NormalisedRecord[],
    truncated: boolean,
    ttlDays: number,
    signal: AbortSignal,
  ): boolean {
    const at = this.#o.clock.nowIso();
    const uniq = [...new Map(tile.map((r) => [r.sourceKey, r])).values()];
    // the abort signal reaches the cache write too (A04 F12): false = cancelled, nothing committed
    return persistUnlessCancelled(signal, () =>
      this.#o.store.transaction((tx) => {
        const runId = tx.importRuns.start({
          operationId: ctx.operationId,
          sourceId: this.id,
          kind: "online_query",
          scope,
          requestHash: key,
          url: this.endpoint,
          fileName: null,
          bytes: null,
          sha256: null,
          etag: null,
          lastModified: null,
          vintage: at.slice(0, 10),
          dataTimestamp: null,
          mapping: null,
          expiresAt: new Date(this.#o.clock.now().getTime() + ttlDays * DAY_MS).toISOString(),
          truncated,
        });
        const ids = uniq.length > 0 ? tx.records.upsertBatch(runId, uniq, at) : [];
        tx.records.linkRunRecords(runId, ids);
        tx.importRuns.finish(
          runId,
          { status: "succeeded", rowsIn: tile.length, rowsUpserted: ids.length, truncated, vintage: at.slice(0, 10) },
          at,
        );
      }, signal),
    );
  }

  #record(
    ctx: SourceQueryContext,
    outcome: "ok" | "error" | "cancelled" | "skipped_budget",
    bytes: number,
    t0: number,
  ) {
    this.#o.usage.record({
      operationId: ctx.operationId,
      operationKind: ctx.operationKind,
      service: "registry",
      provider: NPI_HOST,
      outcome,
      bytes,
      durationMs: Math.max(0, this.#o.clock.now().getTime() - t0),
    });
  }

  /** One page: paced (≥ 1 s), no redirects, 2 MiB cap, total timer, metered. Never rejects. */
  #page(url: string, signal: AbortSignal, ctx: SourceQueryContext): Promise<Page> {
    const pace = this.#pace;
    const run = pace.chain.then(async (): Promise<Page> => {
      // clamped: a clock set backwards never stalls the queue for longer than one interval
      const wait = Math.min(
        NPI_MIN_INTERVAL_MS,
        pace.lastRequestAt + NPI_MIN_INTERVAL_MS - this.#o.clock.now().getTime(),
      );
      if (wait > 0) {
        try {
          await this.#o.clock.sleep(wait, signal);
        } catch {
          return { kind: "error", message: "Cancelled", retryable: false, cancelled: true };
        }
      }
      if (signal.aborted) return { kind: "error", message: "Cancelled", retryable: false, cancelled: true };
      const t0 = this.#o.clock.now().getTime();
      pace.lastRequestAt = t0;
      const headers = { "user-agent": this.userAgent, accept: "application/json" };
      this.sent.push({ url, at: t0, headers });
      return this.#fetch(url, headers, signal, ctx, t0);
    });
    pace.chain = run.catch(() => undefined);
    return run;
  }

  async #fetch(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    ctx: SourceQueryContext,
    t0: number,
  ): Promise<Page> {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, NPI_TOTAL_TIMEOUT_MS);
    let bytes = 0;
    try {
      const res = await request(url, { method: "GET", headers, signal: ac.signal, dispatcher: this.#transport() });
      const chunks: Buffer[] = [];
      for await (const c of res.body) {
        const b = c as Buffer;
        bytes += b.length;
        if (bytes > NPI_MAX_BYTES) {
          res.body.destroy();
          this.#record(ctx, "error", bytes, t0);
          return { kind: "error", message: "NPI Registry response larger than 2 MiB", retryable: false };
        }
        chunks.push(b);
      }
      this.#record(ctx, res.statusCode === 200 ? "ok" : "error", bytes, t0);
      if (res.statusCode !== 200) {
        return {
          kind: "error",
          message: `NPI Registry answered HTTP ${res.statusCode}`,
          retryable: res.statusCode === 429 || res.statusCode >= 500,
        };
      }
      let json: unknown;
      try {
        json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return { kind: "error", message: "NPI Registry answered with invalid JSON", retryable: true };
      }
      const page = PageSchema.safeParse(json);
      if (!page.success || page.data.Errors !== undefined || !Array.isArray(page.data.results)) {
        // an `Errors` answer or an unknown shape is a failure, never an empty result (C02)
        return { kind: "error", message: "NPI Registry answered with an error or an unknown format", retryable: false };
      }
      return { kind: "ok", results: page.data.results };
    } catch (e) {
      if (signal.aborted) {
        this.#record(ctx, "cancelled", bytes, t0);
        return { kind: "error", message: "Cancelled", retryable: false, cancelled: true };
      }
      this.#record(ctx, "error", bytes, t0);
      if (timedOut) return { kind: "error", message: "NPI Registry timed out after 15 s", retryable: true };
      return {
        kind: "error",
        message: redactAndTruncate(this.#o.redactor, `NPI Registry request failed: ${(e as Error).message}`),
        retryable: true,
      };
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
