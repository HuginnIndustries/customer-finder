// spec-M31 services/geocode — the LOC:1 use case: the geocoder is contacted only on an explicit Resolve action
// (spec-R041), the endpoint receiving the typed text is disclosed (spec-R044), a chosen candidate becomes the canonical
// short name + the stored `ResolvedLocation` (spec-R046, A01 bbox + USPS state), and editing the text drops the
// resolution. Free text always works (spec-R040). Layer S0.
import { stateCode } from "../../domain/catalogue/index.js";
import type { OperationReport, ResolvedLocation } from "../../domain/model/index.js";
import { ServiceError } from "../../domain/model/index.js";
import { OSM_ATTRIBUTION_TEXT, OSM_COPYRIGHT_URL } from "../../domain/osm/index.js";
import { collapseWhitespace } from "../../domain/text/index.js";
import type { Clock } from "../../ports/clock.js";
import type { GeoCandidate, Geocoder } from "../../ports/geocoder.js";
import type { UsageLedger } from "../../ports/usage.js";

export const GEOCODER_DOWN_MESSAGE = "Location lookup unavailable — you can still search with the text as typed";
export const ATTRIBUTION = { text: OSM_ATTRIBUTION_TEXT, url: OSM_COPYRIGHT_URL };

const PLACE_KEYS = ["city", "town", "village", "hamlet", "municipality", "suburb", "county"] as const;

/** Disclosure shown before the first resolve (spec-R044, T-LOC-09). */
export function geocodeDisclosure(endpoint: string): string {
  return `Resolve location sends the text you typed to ${endpoint} (OpenStreetMap Nominatim). Nothing is sent until you press Resolve.`;
}

/**
 * Canonical short name (spec-R046): the first present of city / town / village / hamlet / municipality / suburb /
 * county, then the state, then the upper-cased country code, joined ", "; fallback `display_name`.
 */
export function canonicalShortName(c: GeoCandidate): string {
  const a = c.address ?? {};
  const parts: string[] = [];
  const place = PLACE_KEYS.map((k) => a[k]).find((v) => typeof v === "string" && v.trim() !== "");
  if (place) parts.push(place.trim());
  if (a.state?.trim()) parts.push(a.state.trim());
  if (a.country_code?.trim()) parts.push(a.country_code.trim().toUpperCase());
  return parts.length > 0 ? parts.join(", ") : collapseWhitespace(c.display_name);
}

/** The stored resolution of a chosen candidate (`search_runs.location_resolved_json`). */
export function toResolvedLocation(c: GeoCandidate): ResolvedLocation {
  const us = (c.address?.country_code ?? "").toLowerCase() === "us";
  const iso = c.address?.["ISO3166-2-lvl4"];
  const isoState = iso && /^US-[A-Z]{2}$/.test(iso) ? iso.slice(3) : null;
  return {
    osm_type: c.osm_type,
    osm_id: c.osm_id,
    display_name: c.display_name,
    lat: c.lat,
    lon: c.lon,
    short_name: canonicalShortName(c),
    boundingbox: c.boundingbox ?? null,
    // the US state-name table is authoritative; the ISO key is unverified (spec §Nominatim protocol)
    state_code: us ? (stateCode(c.address?.state) ?? isoState) : null,
  };
}

/** What the location field holds: the text, and the resolution while the text still equals its short name. */
export interface LocationSelection {
  text: string;
  resolved: ResolvedLocation | null;
}

/** Choosing a candidate sets the text to its short name (spec-R046). */
export function chooseCandidate(c: GeoCandidate): LocationSelection {
  const resolved = toResolvedLocation(c);
  return { text: resolved.short_name, resolved };
}

/** Editing the text drops the resolution as soon as it differs from the chosen short name. */
export function editLocation(sel: LocationSelection, text: string): LocationSelection {
  return sel.resolved && text === sel.resolved.short_name ? sel : { text, resolved: null };
}

export interface ResolveValue {
  candidates: (GeoCandidate & { shortName: string; resolved: ResolvedLocation })[];
  attribution: { text: string; url: string };
}

export interface ResolveOutcome {
  report: OperationReport;
  value?: ResolveValue;
}

/**
 * The explicit Resolve action (spec-R041). Location resolution runs as an operation with a 30 s deadline
 * (spec-R140); the operation manager is the same service layer (S0), so the caller (app / shells) wraps
 * `resolve` in `ops.start("geocode", …)` and passes the operation id and signal.
 */
export class GeocodeService {
  constructor(
    private readonly deps: {
      geocoder: Geocoder;
      usage: UsageLedger;
      clock: Clock;
      /** Host of the configured Nominatim endpoint (usage provider). */
      endpointHost: () => string;
    },
  ) {}

  /** Validates the text before an operation is started (blank → 422). */
  static validate(text: string): string {
    const q = collapseWhitespace(text ?? "");
    if (q === "")
      throw new ServiceError("validation", "Enter a location", { fields: [{ path: "text", message: "Required" }] });
    return q;
  }

  /** One geocoder request; failures keep free text usable (T-LOC-05). */
  async resolve(text: string, ctx: { id: string; signal: AbortSignal }): Promise<ResolveOutcome> {
    const q = GeocodeService.validate(text);
    const started = this.deps.clock.now().getTime();
    const out = await this.deps.geocoder.search(q, ctx.signal);
    // a cache hit made no request: no egress, no usage row (spec-R129)
    if (!(out.kind === "ok" && out.cached))
      this.deps.usage.record({
        operationId: ctx.id,
        operationKind: "geocode",
        service: "geocode",
        provider: this.deps.endpointHost(),
        outcome: out.kind === "ok" ? "ok" : out.kind === "cancelled" ? "cancelled" : "error",
        durationMs: this.deps.clock.now().getTime() - started,
      });
    if (out.kind === "cancelled") {
      return {
        report: {
          status: "cancelled",
          counts: {},
          steps: [],
          warnings: [],
          error: { kind: "cancelled", message: "Cancelled" },
        },
      };
    }
    if (out.kind === "error") {
      return {
        report: {
          status: "failed",
          counts: {},
          steps: [{ step: "geocode", outcome: "error", message: GEOCODER_DOWN_MESSAGE }],
          warnings: [],
          error: { kind: "network", message: GEOCODER_DOWN_MESSAGE },
        },
      };
    }
    // `resolved`: the stored resolution of each candidate, so a shell (the web UI, MS15) sends it back unchanged
    const candidates = out.candidates.map((c) => ({
      ...c,
      shortName: canonicalShortName(c),
      resolved: toResolvedLocation(c),
    }));
    return {
      report: {
        status: candidates.length > 0 ? "succeeded" : "empty",
        counts: { candidates: candidates.length },
        steps: [
          {
            step: "geocode",
            outcome: candidates.length > 0 ? "ok" : "empty",
            message: `${candidates.length} candidate(s)`,
          },
        ],
        warnings: [],
      },
      value: { candidates, attribution: ATTRIBUTION },
    };
  }
}
