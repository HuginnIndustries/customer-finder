// spec-M37 domain/catalogue (A01) — selector grammar schemas per source, selector matcher over `codes`, OSM import
// key set, coverage-status rules, US state name ↔ USPS code table (spec §Selector grammar, spec-R201/R202/R213/R214).
import { z } from "zod";
import type { CoverageStatus, RegistrySourceId, SearchArea, SourceId } from "../model/index.js";
import { SOURCE_IDS } from "../model/index.js";

// ---------------------------------------------------------------- OSM import key set (spec §OSM offline extract)

/** Keys whose presence (with a `name`) makes an OSM element a POI kept by the offline import. */
export const OSM_IMPORT_KEYS = [
  "amenity",
  "shop",
  "office",
  "craft",
  "healthcare",
  "club",
  "tourism",
  "leisure",
] as const;
/** The two key=value pairs kept besides the key set. */
export const OSM_IMPORT_PAIRS: readonly (readonly [string, string])[] = [
  ["man_made", "works"],
  ["place", "farm"],
];
/** Keys allowed in AI-suggested OSM tags (spec §Prompt suggest_types@1). */
export const SUGGEST_OSM_KEYS = [
  "amenity",
  "shop",
  "office",
  "craft",
  "healthcare",
  "club",
  "leisure",
  "tourism",
  "sport",
  "man_made",
] as const;

export const OSM_NOT_KEPT_MESSAGE = "This tag is not kept by the offline import";
export const NAME_PATTERN_MESSAGE = "Use words separated by |";
export const NO_SELECTORS_MESSAGE = "This source takes no selectors (web templates live in query templates)";

// ---------------------------------------------------------------- grammar (zod, strict objects)

const SLUG = /^[a-z0-9_:]+$/;
const slug = z.string().regex(SLUG, "Use lower-case letters, digits, _ and :");
const osmValues = z
  .array(z.union([z.literal("*"), slug]))
  .min(1)
  .max(50);
/** `name_regex`: 1–20 literal alternatives of `[A-Za-z0-9 '&.-]{1,40}` separated by `|`, ≤ 200 chars (review F15). */
const NAME_PATTERN = /^[A-Za-z0-9 '&.-]{1,40}(\|[A-Za-z0-9 '&.-]{1,40}){0,19}$/;
const namePattern = z.string().max(200, NAME_PATTERN_MESSAGE).regex(NAME_PATTERN, NAME_PATTERN_MESSAGE);

export const OsmSelectorSchema = z.strictObject({
  key: slug,
  values: osmValues,
  and: z
    .array(z.strictObject({ key: slug, values: osmValues }))
    .max(5)
    .optional(),
  exclude_values: z.array(slug).min(1).max(50).optional(),
  name_regex: namePattern.optional(),
});
export type OsmSelector = z.infer<typeof OsmSelectorSchema>;

export const CcdSelectorSchema = z.strictObject({
  file: z.enum(["school", "lea"]),
  level: z.array(z.string().min(1).max(40)).min(1).optional(),
});
export const PssSelectorSchema = z.union([
  z.strictObject({ all: z.literal(true) }),
  z.strictObject({ level: z.array(z.string().min(1).max(10)).min(1) }),
]);
export const IpedsSelectorSchema = z.union([
  z.strictObject({ all: z.literal(true) }),
  z.strictObject({ sector: z.array(z.number().int().min(0).max(9)).min(1) }),
]);
const NTEE_PREFIX = /^[A-Z][0-9]{0,2}$/;
const nteePrefixes = z.array(z.string().regex(NTEE_PREFIX, "NTEE prefixes look like X2 or X21")).min(1);
const twoDigit = z.array(z.string().regex(/^\d{1,2}$/, "Use the IRS code digits")).min(1);
export const BmfSelectorSchema = z
  .strictObject({
    ntee_prefix: nteePrefixes.optional(),
    exclude_ntee_prefix: nteePrefixes.optional(),
    subsection: twoDigit.optional(),
    foundation: twoDigit.optional(),
    filing_req: twoDigit.optional(),
    subsection_classification: z
      .array(z.tuple([z.string().regex(/^\d{1,2}$/), z.string().regex(/^\d{1,4}$/)]))
      .min(1)
      .optional(),
  })
  .refine(
    (s) =>
      s.ntee_prefix !== undefined ||
      s.subsection !== undefined ||
      s.foundation !== undefined ||
      s.filing_req !== undefined ||
      s.subsection_classification !== undefined,
    { message: "Give at least one IRS criterion" },
  );
export const USGS_LAYERS = [3, 4, 5, 14, 15, 16, 18] as const;
export const UsgsSelectorSchema = z.strictObject({
  layer: z
    .number()
    .int()
    .refine((n) => (USGS_LAYERS as readonly number[]).includes(n), {
      message: `Layer must be one of ${USGS_LAYERS.join(", ")}`,
    }),
  fcode: z.array(z.number().int().nonnegative()).min(1).optional(),
});
export const NpiSelectorSchema = z.strictObject({ taxonomy_description: z.string().trim().min(1).max(100) });

const SCHEMAS: Record<SourceId, z.ZodType> = {
  osm_extract: OsmSelectorSchema,
  osm_overpass: OsmSelectorSchema,
  nces_ccd: CcdSelectorSchema,
  nces_pss: PssSelectorSchema,
  ipeds_hd: IpedsSelectorSchema,
  irs_bmf: BmfSelectorSchema,
  usgs_structures: UsgsSelectorSchema,
  npi_registry: NpiSelectorSchema,
  csv_import: z.never(),
};

export interface FieldError {
  path: string;
  message: string;
}
export type SelectorValidation = { ok: true; selector: Record<string, unknown> } | { ok: false; errors: FieldError[] };

function isStructured(id: string): id is Exclude<SourceId, "csv_import"> {
  return (SOURCE_IDS as readonly string[]).includes(id) && id !== "csv_import";
}

/** True when an OSM selector's key (or every key=value pair) is kept by the offline extract import. */
export function osmSelectorKept(sel: Pick<OsmSelector, "key" | "values">): boolean {
  if ((OSM_IMPORT_KEYS as readonly string[]).includes(sel.key)) return true;
  return sel.values.every((v) => OSM_IMPORT_PAIRS.some(([k, pv]) => k === sel.key && pv === v));
}

/**
 * Validates a mapping selector for a source (spec-R213; 422 with field errors on failure). `web_search`,
 * `ai_knowledge` and `csv_import` take no selectors. For `osm_extract` the key must be in the import key set
 * (spec-R214), `osm_overpass` accepts any well-formed tag.
 */
export function validateSelector(sourceId: RegistrySourceId | string, selector: unknown): SelectorValidation {
  if (!isStructured(sourceId)) return { ok: false, errors: [{ path: "source_id", message: NO_SELECTORS_MESSAGE }] };
  const parsed = SCHEMAS[sourceId].safeParse(selector);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({ path: i.path.join(".") || "selector", message: i.message })),
    };
  }
  const sel = parsed.data as Record<string, unknown>;
  if (sourceId === "osm_extract" && !osmSelectorKept(sel as OsmSelector)) {
    return { ok: false, errors: [{ path: "key", message: OSM_NOT_KEPT_MESSAGE }] };
  }
  return { ok: true, selector: sel };
}

// ---------------------------------------------------------------- matcher (applied to codes_json)

export type Codes = Readonly<Record<string, string | number>>;

/**
 * `name_regex` match: any `|`-separated alternative occurs in the name as a case-insensitive substring. Plain
 * substring scan — no regex engine (review F15).
 */
export function nameMatches(pattern: string, name: string): boolean {
  const hay = name.toLowerCase();
  return pattern.split("|").some((alt) => alt.length > 0 && hay.includes(alt.toLowerCase()));
}

function osmTagMatches(codes: Codes, key: string, values: readonly string[]): boolean {
  const v = codes[key];
  if (v === undefined || v === null) return false;
  const s = String(v);
  if (s === "no") return false;
  return values.includes("*") || values.includes(s);
}

function str(v: string | number | undefined): string {
  return v === undefined || v === null ? "" : String(v);
}

/**
 * Selector semantics of §Selector grammar. Codes conventions (shared with the dataset adapters / normalisers):
 * OSM = all tags; `nces_ccd` `{file, level?}`; `nces_pss` `{level?}`; `ipeds_hd` `{sector?}`; `irs_bmf`
 * `{ntee, subsection, classification, foundation, filing_req}`; `usgs_structures` `{layer, fcode?}`;
 * `npi_registry` `{taxonomy_query}` (the query string that fetched the record).
 */
export function matchSelector(sourceId: SourceId, selector: Record<string, unknown>, codes: Codes, name = ""): boolean {
  switch (sourceId) {
    case "osm_extract":
    case "osm_overpass": {
      const s = selector as OsmSelector;
      if (!osmTagMatches(codes, s.key, s.values)) return false;
      if (s.exclude_values?.includes(str(codes[s.key]))) return false;
      if (s.and && !s.and.every((a) => osmTagMatches(codes, a.key, a.values))) return false;
      return s.name_regex === undefined || nameMatches(s.name_regex, name);
    }
    case "nces_ccd": {
      const s = selector as { file: string; level?: string[] };
      if (str(codes.file) !== s.file) return false;
      return s.level === undefined || s.level.includes(str(codes.level));
    }
    case "nces_pss": {
      const s = selector as { all?: true; level?: string[] };
      return s.all === true || (s.level?.includes(str(codes.level)) ?? false);
    }
    case "ipeds_hd": {
      const s = selector as { all?: true; sector?: number[] };
      return s.all === true || (s.sector?.includes(Number(codes.sector)) ?? false);
    }
    case "irs_bmf": {
      const s = selector as {
        ntee_prefix?: string[];
        exclude_ntee_prefix?: string[];
        subsection?: string[];
        foundation?: string[];
        filing_req?: string[];
        subsection_classification?: [string, string][];
      };
      const ntee = str(codes.ntee).toUpperCase();
      if (ntee !== "" && s.exclude_ntee_prefix?.some((p) => ntee.startsWith(p))) return false;
      const sub = str(codes.subsection);
      return (
        (ntee !== "" && (s.ntee_prefix?.some((p) => ntee.startsWith(p)) ?? false)) ||
        (s.subsection?.includes(sub) ?? false) ||
        (s.foundation?.includes(str(codes.foundation)) ?? false) ||
        (s.filing_req?.includes(str(codes.filing_req)) ?? false) ||
        (s.subsection_classification?.some(([a, b]) => a === sub && b === str(codes.classification)) ?? false)
      );
    }
    case "usgs_structures": {
      const s = selector as { layer: number; fcode?: number[] };
      if (Number(codes.layer) !== s.layer) return false;
      return s.fcode === undefined || s.fcode.includes(Number(codes.fcode));
    }
    case "npi_registry": {
      const s = selector as { taxonomy_description: string };
      return str(codes.taxonomy_query) === s.taxonomy_description;
    }
    default:
      return false;
  }
}

export interface MappingRow {
  orgTypeId: string;
  sourceId: string;
  selector: Record<string, unknown>;
  enabled: boolean;
}

/** Type ids of a record of `sourceId` per the enabled mappings, sorted (one record may have several types). */
export function classifyRecord(
  sourceId: SourceId,
  codes: Codes,
  name: string,
  mappings: readonly MappingRow[],
): string[] {
  const out = new Set<string>();
  for (const m of mappings) {
    if (!m.enabled || m.sourceId !== sourceId) continue;
    if (matchSelector(sourceId, m.selector, codes, name)) out.add(m.orgTypeId);
  }
  return [...out].sort();
}

// ---------------------------------------------------------------- coverage-status rules (spec-R201, R202)

export interface SourceState {
  id: SourceId;
  enabled: boolean;
  optIn: boolean;
  /** Local sources: records exist for the area's scope (state / region). Online sources: ignored. */
  hasData: boolean;
}

/** Whether the search area carries what a source needs (spec §Search area step 4). */
export function areaSatisfies(sourceId: SourceId, area: SearchArea): boolean {
  switch (sourceId) {
    case "osm_overpass":
      return area.osmRelationId !== undefined || area.bbox !== undefined;
    case "npi_registry":
      return !!area.city && !!area.state;
    case "osm_extract":
      return area.bbox !== undefined || !!area.state;
    case "csv_import":
      return true; // user lists match by name/area text; never blocked on area
    default:
      return !!area.state; // datasets need a US state (spec-R202)
  }
}

const ONLINE: ReadonlySet<SourceId> = new Set(["osm_overpass", "npi_registry"]);

/**
 * Status of one mapped source for one type (spec-R201): disabled → needs_opt_in → needs_area → not_imported →
 * ready. An opt-in source that is not enabled reports `needs_opt_in` (not `disabled`).
 */
export function sourceCoverageStatus(s: SourceState, area: SearchArea): Exclude<CoverageStatus, "no_mapping"> {
  if (!s.enabled) return s.optIn ? "needs_opt_in" : "disabled";
  if (!areaSatisfies(s.id, area)) return "needs_area";
  if (!ONLINE.has(s.id) && !s.hasData) return "not_imported";
  return "ready";
}

/** Coverage actions offered for a type with no ready source (spec-R201). */
export const COVERAGE_ACTIONS = [
  "Import a dataset",
  "Import the OpenStreetMap extract",
  "Enable Overpass",
  "Use web search",
  "Import a list",
] as const;
export const NO_STRUCTURED_SOURCE = "no structured source";
export const NEEDS_AREA_MESSAGE = "Pick a state or resolve the location";

// ---------------------------------------------------------------- US states (USPS codes)

export const US_STATES: Readonly<Record<string, string>> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
  PR: "Puerto Rico",
  GU: "Guam",
  VI: "U.S. Virgin Islands",
  AS: "American Samoa",
  MP: "Northern Mariana Islands",
};
const NAME_TO_CODE = new Map<string, string>(
  Object.entries(US_STATES).flatMap(([code, name]) => [
    [name.toLowerCase(), code],
    [name.toLowerCase().replace(/\./g, ""), code],
  ]),
);
NAME_TO_CODE.set("virgin islands", "VI");
NAME_TO_CODE.set("washington dc", "DC");
NAME_TO_CODE.set("washington, d.c.", "DC");

/** USPS code for a state code or name (case-insensitive), else null. */
export function stateCode(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = input.trim().replace(/\s+/g, " ");
  if (/^[A-Za-z]{2}$/.test(s)) {
    const up = s.toUpperCase();
    return up in US_STATES ? up : null;
  }
  // ISO 3166-2 form "US-KS"
  const iso = /^US-([A-Za-z]{2})$/i.exec(s);
  if (iso) return stateCode(iso[1]);
  return NAME_TO_CODE.get(s.toLowerCase()) ?? null;
}

// ---------------------------------------------------------------- search area (spec §Search area, spec-R202, R203)

/** The resolved-location fields the search area reads (spec-R046 shape, A01 bbox + state). */
export interface ResolvedAreaInput {
  osm_type: string;
  osm_id: number;
  lat: number;
  lon: number;
  short_name: string;
  boundingbox: readonly [number, number, number, number] | null;
  state_code: string | null;
}

const EARTH_KM = 6371.0088;

/** Great-circle distance in km. */
export function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** bbox = centre ± radius (degrees from km; cos(lat) for longitude). */
export function bboxAround(
  c: { lat: number; lon: number },
  radiusKm: number,
): { s: number; w: number; n: number; e: number } {
  const dLat = radiusKm / 111.32;
  const dLon = radiusKm / (111.32 * Math.max(0.01, Math.cos((c.lat * Math.PI) / 180)));
  return { s: c.lat - dLat, n: c.lat + dLat, w: c.lon - dLon, e: c.lon + dLon };
}

/** Normalised city for area matching (lower-case, collapsed spaces). */
export function areaCity(s: string | null | undefined): string | undefined {
  const v = (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return v === "" ? undefined : v;
}

/**
 * Search area (spec §Search area): (1) a resolved location → bbox (Nominatim `[s, n, w, e]`), centre, OSM relation id,
 * USPS state, city (the short name's first part); (2) free text `<city>, <ST or state name>` → city + state;
 * (3) `radiusKm` with a centre → bbox = centre ± radius and an exact haversine filter; (4) anything else carries
 * neither state nor bbox, so local sources report `needs_area`.
 */
export function deriveSearchArea(input: {
  location: string;
  resolved?: ResolvedAreaInput | null;
  radiusKm?: number | null;
}): SearchArea {
  const r = input.resolved ?? null;
  const label = (r?.short_name ?? input.location ?? "").trim().replace(/\s+/g, " ");
  const area: SearchArea = { label };
  if (r) {
    if (r.boundingbox) {
      const [s, n, w, e] = r.boundingbox;
      area.bbox = { s, n, w, e };
    }
    if (Number.isFinite(r.lat) && Number.isFinite(r.lon)) area.centre = { lat: r.lat, lon: r.lon };
    if (r.osm_type === "relation") area.osmRelationId = r.osm_id;
    const st = stateCode(r.state_code ?? undefined);
    if (st) area.state = st;
    const city = areaCity(r.short_name.split(",")[0]);
    if (city) area.city = city;
  } else {
    const m = /^(.+?),\s*([^,]+?)(?:,\s*(?:US|USA|United States))?$/i.exec(label);
    const st = m ? stateCode(m[2]) : null;
    if (m && st) {
      area.state = st;
      const city = areaCity(m[1]);
      if (city) area.city = city;
    }
  }
  if (input.radiusKm && area.centre) {
    area.radiusKm = input.radiusKm;
    area.bbox = bboxAround(area.centre, input.radiusKm);
  }
  return area;
}

/** Status / staleness / radius / GNIS / chain filters of a sources-mode run (spec-R203, R206). */
export function recordInArea(
  r: { status: string; lat?: number; lon?: number; verifyFlag: boolean; chainFlag: boolean },
  area: SearchArea,
  opts: { includeUnverified: boolean; excludeChains: boolean },
): boolean {
  if (r.status === "closed" || r.status === "inactive") return false;
  if (r.verifyFlag && !opts.includeUnverified) return false;
  if (r.chainFlag && opts.excludeChains) return false;
  if (area.radiusKm && area.centre && r.lat !== undefined && r.lon !== undefined) {
    return haversineKm(area.centre, { lat: r.lat, lon: r.lon }) <= area.radiusKm;
  }
  return true;
}
