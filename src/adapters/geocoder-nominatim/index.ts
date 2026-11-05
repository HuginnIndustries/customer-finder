// spec-M18 adapters/geocoder-nominatim — the `Geocoder` for LOC:1 (spec §Nominatim protocol; spec-R041…R045, D026,
// PH13). A configured endpoint (class 2: loopback / LAN allowed, validated at save): `GET <endpoint>/search?q=<text>
// &format=jsonv2&addressdetails=1&limit=5` with `User-Agent: customer-finder/<v> (+<network.contact or "local
// install">)`, no redirects, connect / total timeouts, a 256 KiB streaming cap, a process-wide rate limit of one
// request per second (queued, cancellable) and a per-query cache for the process lifetime. Both live in a
// `NominatimShared` object: an App owns one by default, and a shell that opens many Apps in one process (the MCP
// server opens one per call, A05 §4) passes the same object to every App (review R2), so the limit and the cache
// stay process-wide. The response is read defensively (zod, all optional). Never rejects. Usage rows are written by
// the geocode service (spec-M31), which skips them for cache hits.
import { Agent, type Dispatcher, request } from "undici";
import { z } from "zod";
import { OSM_ATTRIBUTION_TEXT } from "../../domain/osm/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { collapseWhitespace } from "../../domain/text/index.js";
import { parseHttpUrl } from "../../domain/url/index.js";
import type { Clock } from "../../ports/clock.js";
import type { GeoCandidate, GeocodeOutcome, Geocoder } from "../../ports/geocoder.js";

export const NOMINATIM_MAX_BYTES = 256 * 1024;
export const NOMINATIM_MIN_INTERVAL_MS = 1_000;
export const NOMINATIM_CONNECT_TIMEOUT_MS = 5_000;
export const NOMINATIM_TOTAL_TIMEOUT_MS = 10_000;

/** Entries the per-query cache keeps (oldest dropped first; a long-lived MCP process must not grow without bound). */
export const NOMINATIM_CACHE_MAX = 1_000;

/**
 * The process-wide part of the geocoder (review R2): the 1 request / s slot and the per-query cache. One object per
 * process; every NominatimGeocoder of that process shares it.
 */
export class NominatimShared {
  readonly cache = new Map<string, GeoCandidate[]>();
  /** Earliest time (ms) the next request may start (process-wide ≤ 1/s). */
  nextSlot = 0;

  remember(key: string, candidates: GeoCandidate[]): void {
    this.cache.delete(key);
    this.cache.set(key, candidates);
    while (this.cache.size > NOMINATIM_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

export interface NominatimOptions {
  /** `location.nominatimEndpoint`, read per request (hot config, spec-R045). */
  endpoint: () => string;
  /** `network.contact` for the User-Agent (empty → "local install"). */
  contact: () => string;
  version: string;
  clock: Clock;
  redactor: Redactor;
  /** Transport (default: an undici `Agent` with the connect timeout). Tests pass a `MockAgent`. */
  dispatcher?: Dispatcher;
  /** The process-wide rate limit and cache (review R2); default: a fresh one for this instance. */
  shared?: NominatimShared;
}

const num = z.union([z.number(), z.string()]).optional().nullable();
const str = z.string().optional().nullable();
const Candidate = z.looseObject({
  osm_type: str,
  osm_id: num,
  display_name: str,
  lat: num,
  lon: num,
  boundingbox: z
    .array(z.union([z.string(), z.number()]))
    .optional()
    .nullable(),
  address: z.record(z.string(), z.unknown()).optional().nullable(),
});
const ADDRESS_KEYS = [
  "city",
  "town",
  "village",
  "hamlet",
  "municipality",
  "suburb",
  "county",
  "state",
  "country_code",
  "ISO3166-2-lvl4",
] as const;

const toNum = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

/** One jsonv2 candidate → port shape, or null when the essentials are missing. */
export function toCandidate(raw: unknown): GeoCandidate | null {
  const p = Candidate.safeParse(raw);
  if (!p.success) return null;
  const c = p.data;
  const osmId = toNum(c.osm_id);
  const lat = toNum(c.lat);
  const lon = toNum(c.lon);
  if (osmId === null || lat === null || lon === null || !c.display_name || !c.osm_type) return null;
  const address: GeoCandidate["address"] = {};
  for (const k of ADDRESS_KEYS) {
    const v = c.address?.[k];
    if (typeof v === "string" && v.trim() !== "") address[k] = v;
  }
  const out: GeoCandidate = { osm_type: c.osm_type, osm_id: osmId, display_name: c.display_name, lat, lon, address };
  const bb = c.boundingbox?.map(toNum);
  if (bb && bb.length === 4 && bb.every((x) => x !== null)) out.boundingbox = bb as [number, number, number, number];
  return out;
}

const TIMEOUT = Symbol("timeout");
const CANCEL = Symbol("cancel");

export class NominatimGeocoder implements Geocoder {
  readonly #o: NominatimOptions;
  #dispatcher: Dispatcher | null;
  /** The rate-limit slot and the cache, shared by every instance of the process (review R2). */
  readonly #s: NominatimShared;

  constructor(opts: NominatimOptions) {
    this.#o = opts;
    this.#dispatcher = opts.dispatcher ?? null;
    this.#s = opts.shared ?? new NominatimShared();
  }

  get userAgent(): string {
    const contact = collapseWhitespace(this.#o.contact() ?? "");
    return `customer-finder/${this.#o.version} (+${contact === "" ? "local install" : contact})`;
  }

  #transport(): Dispatcher {
    if (!this.#dispatcher) {
      this.#dispatcher = new Agent({
        connect: { timeout: NOMINATIM_CONNECT_TIMEOUT_MS },
        headersTimeout: NOMINATIM_TOTAL_TIMEOUT_MS,
        bodyTimeout: NOMINATIM_TOTAL_TIMEOUT_MS,
      });
    }
    return this.#dispatcher;
  }

  /** Cache key: the endpoint plus the whitespace-collapsed, lower-cased text. */
  static cacheKey(endpoint: string, text: string): string {
    return `${endpoint.replace(/\/+$/, "")}\n${collapseWhitespace(text).toLowerCase()}`;
  }

  async search(text: string, signal: AbortSignal): Promise<GeocodeOutcome> {
    if (signal.aborted) return { kind: "cancelled" };
    const endpoint = this.#o.endpoint();
    const base = parseHttpUrl(endpoint);
    if (!base.ok) return { kind: "error", message: "Nominatim endpoint is not a valid http(s) URL", retryable: false };
    const q = collapseWhitespace(text);
    const key = NominatimGeocoder.cacheKey(base.url.href, q);
    const hit = this.#s.cache.get(key);
    if (hit) return { kind: "ok", candidates: structuredClone(hit), attribution: OSM_ATTRIBUTION_TEXT, cached: true };
    // rate limit: reserve the next 1 s slot, wait for it (cancellable)
    const now = this.#o.clock.now().getTime();
    const slot = Math.max(now, this.#s.nextSlot);
    this.#s.nextSlot = slot + NOMINATIM_MIN_INTERVAL_MS;
    try {
      await this.#o.clock.sleep(slot - now, signal);
    } catch {
      return { kind: "cancelled" };
    }
    if (signal.aborted) return { kind: "cancelled" };
    const url = new URL(`${base.url.href.replace(/\/+$/, "")}/search`);
    url.search = new URLSearchParams({ q, format: "jsonv2", addressdetails: "1", limit: "5" }).toString();
    const out = await this.#get(url.href, signal);
    if (out.kind === "ok") this.#s.remember(key, structuredClone(out.candidates));
    return out;
  }

  async #get(href: string, signal: AbortSignal): Promise<GeocodeOutcome> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(TIMEOUT), NOMINATIM_TOTAL_TIMEOUT_MS);
    const onAbort = () => ac.abort(CANCEL);
    signal.addEventListener("abort", onAbort, { once: true });
    const err = (message: string, retryable: boolean): GeocodeOutcome => ({
      kind: "error",
      message: this.#o.redactor.redact(message),
      retryable,
    });
    try {
      const res = await request(href, {
        dispatcher: this.#transport(),
        method: "GET",
        headers: { "user-agent": this.userAgent, accept: "application/json" },
        signal: ac.signal,
      });
      const status = res.statusCode;
      if (status < 200 || status >= 300) {
        drop(res.body);
        if (status >= 300 && status < 400) return err(`HTTP ${status} (redirect refused)`, false);
        return err(`HTTP ${status}`, status === 429 || status >= 500);
      }
      const announced = Number(res.headers["content-length"] ?? Number.NaN);
      if (Number.isFinite(announced) && announced > NOMINATIM_MAX_BYTES) {
        drop(res.body);
        return err("response above the 256 KiB cap", false);
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of res.body as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > NOMINATIM_MAX_BYTES) {
          drop(res.body);
          return err("response above the 256 KiB cap", false);
        }
        chunks.push(chunk);
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return err("response is not JSON", false);
      }
      if (!Array.isArray(body)) return err("unexpected response shape (not an array)", false);
      const candidates = body.map(toCandidate).filter((c): c is GeoCandidate => c !== null);
      return { kind: "ok", candidates, attribution: OSM_ATTRIBUTION_TEXT };
    } catch (e) {
      if (ac.signal.aborted && ac.signal.reason === CANCEL) return { kind: "cancelled" };
      if (ac.signal.aborted && ac.signal.reason === TIMEOUT)
        return err(`timeout after ${NOMINATIM_TOTAL_TIMEOUT_MS / 1000} s`, true);
      return err(this.#o.redactor.redactError(e), true);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function drop(body: { on(event: "error", fn: () => void): unknown; destroy(): unknown }): void {
  body.on("error", () => undefined);
  body.destroy();
}
