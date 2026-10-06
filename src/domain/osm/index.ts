// spec-M39 domain/osm (A01) — import predicate, OSM tag mapping, GNIS/chain flags, Overpass QL builder, /api/status
// parser, area-id rule, ODbL attribution constants and URL builders (spec §OSM offline extract, §Overpass protocol,
// spec-R220…R233, R252).
import { OSM_IMPORT_KEYS, OSM_IMPORT_PAIRS, type OsmSelector } from "../catalogue/index.js";
import type { NormalisedRecord, SearchArea } from "../model/index.js";
import { finaliseRecord, normaliseRecordWebsite } from "../records/index.js";
import { normaliseEmail, normalisePhone } from "../text/index.js";

export type OsmTags = Readonly<Record<string, string>>;
export type OsmElementType = "node" | "way" | "relation";

// ---------------------------------------------------------------- attribution (ODbL, spec-R252)

export const OSM_ATTRIBUTION_TEXT = "© OpenStreetMap contributors";
export const OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright";
export const OSM_VOLUNTEER_NOTE = "Mapped by volunteers; may be incomplete or outdated";
export const OSM_UNVERIFIED_BADGE = "Unverified (2009 import)";
export const OSM_ADD_PLACE = "Missing a place? Add it on openstreetmap.org";

export function osmObjectUrl(type: OsmElementType, id: number | string): string {
  return `https://www.openstreetmap.org/${type}/${id}`;
}
export function osmBadge(type: OsmElementType, id: number | string): string {
  return `OSM ${type} ${id}`;
}

// ---------------------------------------------------------------- import predicate (spec §OSM offline extract)

/**
 * Element has a `name` AND (any key of the import key set OR `man_made=works` OR `place=farm`). Lifecycle-prefixed
 * keys (`disused:amenity`) do not count — only exact keys are tested.
 */
export function isImportablePoi(tags: OsmTags): boolean {
  const name = tags.name;
  if (name === undefined || name.trim() === "") return false;
  if (OSM_IMPORT_KEYS.some((k) => tags[k] !== undefined && tags[k] !== "no")) return true;
  return OSM_IMPORT_PAIRS.some(([k, v]) => tags[k] === v);
}

const POI_TEXT_KEYS = [...OSM_IMPORT_KEYS, "man_made", "place", "sport", "religion", "cuisine"];

// ---------------------------------------------------------------- tag mapping (spec-R222, §OSM tag mapping)

const first = (tags: OsmTags, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = tags[k];
    if (v !== undefined && v.trim() !== "") return v;
  }
  return undefined;
};

const WEB_KEYS = ["website", "contact:website", "url"] as const;
const PHONE_KEYS = ["phone", "contact:phone", "contact:mobile"] as const;

/** GNIS-only object: `gnis:feature_id` present and none of `addr:*`, website, phone, `opening_hours`. */
export function gnisVerifyFlag(tags: OsmTags): boolean {
  if (tags["gnis:feature_id"] === undefined) return false;
  const keys = Object.keys(tags);
  if (keys.some((k) => k.startsWith("addr:"))) return false;
  if ([...WEB_KEYS, ...PHONE_KEYS, "opening_hours"].some((k) => tags[k] !== undefined)) return false;
  return true;
}

export function chainFlag(tags: OsmTags): boolean {
  return tags["brand:wikidata"] !== undefined;
}

/**
 * Maps one OSM element to a NormalisedRecord: website ← website ?? contact:website ?? url; phone ← phone ??
 * contact:phone ?? contact:mobile; email ← email ?? contact:email; street ← addr:housenumber + addr:street; city,
 * state, postcode from addr:*; alt names ← operator, brand, alt_name; all tags kept in `codes`.
 */
export function osmElementToRecord(
  sourceId: "osm_extract" | "osm_overpass",
  type: OsmElementType,
  id: number | string,
  tags: OsmTags,
  coords?: { lat: number; lon: number },
): NormalisedRecord {
  const web = normaliseRecordWebsite(first(tags, ...WEB_KEYS));
  const email = normaliseEmail(first(tags, "email", "contact:email")) ?? web.email;
  const phone = normalisePhone(first(tags, ...PHONE_KEYS));
  const house = tags["addr:housenumber"];
  const streetName = tags["addr:street"];
  const street = streetName ? (house ? `${house} ${streetName}` : streetName) : undefined;
  const alt = [tags.operator, tags.brand, tags.alt_name].filter((x): x is string => !!x && x.trim() !== "");
  const codes: Record<string, string> = { ...tags };
  const codesText = POI_TEXT_KEYS.filter((k) => tags[k] !== undefined)
    .map((k) => `${k} ${tags[k]}`)
    .join(" ");
  const rec: NormalisedRecord = {
    sourceId,
    sourceKey: `${type}/${id}`,
    name: tags.name ?? "",
    status: "unknown",
    verifyFlag: gnisVerifyFlag(tags),
    chainFlag: chainFlag(tags),
    codes,
    codesText,
  };
  if (alt.length > 0) rec.altNames = [...new Set(alt)];
  if (street) rec.street = street;
  if (tags["addr:city"]) rec.city = tags["addr:city"];
  if (tags["addr:state"]) rec.state = tags["addr:state"];
  if (tags["addr:postcode"]) rec.postcode = tags["addr:postcode"];
  if (web.website) rec.website = web.website;
  if (email) rec.email = email;
  if (phone) rec.phone = phone;
  if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lon)) {
    rec.lat = coords.lat;
    rec.lon = coords.lon;
  }
  return finaliseRecord(rec);
}

/** Way centre = centre of the bounding box of its nodes (Overpass `out center` semantics). */
export function bboxCentre(points: readonly { lat: number; lon: number }[]): { lat: number; lon: number } | null {
  if (points.length === 0) return null;
  let s = Number.POSITIVE_INFINITY;
  let n = Number.NEGATIVE_INFINITY;
  let w = Number.POSITIVE_INFINITY;
  let e = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    s = Math.min(s, p.lat);
    n = Math.max(n, p.lat);
    w = Math.min(w, p.lon);
    e = Math.max(e, p.lon);
  }
  return { lat: (s + n) / 2, lon: (w + e) / 2 };
}

// ---------------------------------------------------------------- Overpass QL (spec-R228, §Overpass protocol)

export const OVERPASS_AREA_BASE = 3_600_000_000;
/** Overpass area id of an OSM relation. */
export function overpassAreaId(relationId: number): number {
  return OVERPASS_AREA_BASE + relationId;
}

const round7 = (x: number) => Number(x.toFixed(7));

function valuesFilter(key: string, values: readonly string[], op: "=" | "!"): string {
  if (op === "=") {
    if (values.includes("*")) return `["${key}"]`;
    if (values.length === 1) return `["${key}"="${values[0]}"]`;
    return `["${key}"~"^(${values.join("|")})$"]`;
  }
  return `["${key}"!~"^(${values.join("|")})$"]`;
}

/** One `nwr[...]["name"]` filter line body for a selector (without the area suffix). */
export function selectorFilter(sel: OsmSelector): string {
  let f = valuesFilter(sel.key, sel.values, "=");
  for (const a of sel.and ?? []) f += valuesFilter(a.key, a.values, "=");
  if (sel.exclude_values && sel.exclude_values.length > 0) f += valuesFilter(sel.key, sel.exclude_values, "!");
  if (sel.name_regex) f += `["name"~"${sel.name_regex.replace(/\./g, "\\\\.")}",i]`;
  return `nwr${f}["name"]`;
}

export type OverpassAreaSpec =
  | { kind: "relation"; relationId: number }
  | { kind: "bbox"; s: number; w: number; n: number; e: number };

export function overpassAreaOf(area: SearchArea): OverpassAreaSpec | null {
  if (area.osmRelationId !== undefined) return { kind: "relation", relationId: area.osmRelationId };
  if (area.bbox) return { kind: "bbox", ...area.bbox };
  return null;
}

/**
 * The single union query of a discovery run: `[out:json][timeout:25];`, area by relation id (else the global
 * `[bbox:s,w,n,e]` setting), one line per selector (de-duplicated and sorted → canonical text), `out center tags;`.
 */
export function buildOverpassQuery(area: OverpassAreaSpec, selectors: readonly OsmSelector[], timeoutS = 25): string {
  const bodies = [...new Set(selectors.map(selectorFilter))].sort();
  const lines: string[] = [];
  if (area.kind === "relation") {
    lines.push(`[out:json][timeout:${timeoutS}];`, `area(id:${overpassAreaId(area.relationId)})->.a;`, "(");
    for (const b of bodies) lines.push(`  ${b}(area.a);`);
  } else {
    lines.push(
      `[out:json][timeout:${timeoutS}][bbox:${round7(area.s)},${round7(area.w)},${round7(area.n)},${round7(area.e)}];`,
      "(",
    );
    for (const b of bodies) lines.push(`  ${b};`);
  }
  lines.push(");", "out center tags;");
  return lines.join("\n");
}

// ---------------------------------------------------------------- /api/status parser (spec-R229)

export interface OverpassStatus {
  rateLimit: number | null;
  free: number;
  /** Smallest "Slot available after: …, in <s> seconds." wait, or null. */
  waitS: number | null;
}

export function parseOverpassStatus(text: string): OverpassStatus {
  const rl = /^Rate limit: (\d+)\s*$/m.exec(text);
  const free = /^(\d+) slots? available now\.\s*$/m.exec(text);
  const waits = [...text.matchAll(/^Slot available after: (\S+), in (\d+) seconds\.\s*$/gm)].map((m) => Number(m[2]));
  return {
    rateLimit: rl ? Number(rl[1]) : null,
    free: free ? Number(free[1]) : 0,
    waitS: waits.length > 0 ? Math.min(...waits) : null,
  };
}

// ---------------------------------------------------------------- extract regions (spec-R220, §OSM offline extract)

/** Geofabrik file stems of the 50 US states + DC. */
export const US_STATE_REGION_SLUGS: Readonly<Record<string, string>> = {
  AL: "alabama",
  AK: "alaska",
  AZ: "arizona",
  AR: "arkansas",
  CA: "california",
  CO: "colorado",
  CT: "connecticut",
  DE: "delaware",
  DC: "district-of-columbia",
  FL: "florida",
  GA: "georgia",
  HI: "hawaii",
  ID: "idaho",
  IL: "illinois",
  IN: "indiana",
  IA: "iowa",
  KS: "kansas",
  KY: "kentucky",
  LA: "louisiana",
  ME: "maine",
  MD: "maryland",
  MA: "massachusetts",
  MI: "michigan",
  MN: "minnesota",
  MS: "mississippi",
  MO: "missouri",
  MT: "montana",
  NE: "nebraska",
  NV: "nevada",
  NH: "new-hampshire",
  NJ: "new-jersey",
  NM: "new-mexico",
  NY: "new-york",
  NC: "north-carolina",
  ND: "north-dakota",
  OH: "ohio",
  OK: "oklahoma",
  OR: "oregon",
  PA: "pennsylvania",
  RI: "rhode-island",
  SC: "south-carolina",
  SD: "south-dakota",
  TN: "tennessee",
  TX: "texas",
  UT: "utah",
  VT: "vermont",
  VA: "virginia",
  WA: "washington",
  WV: "west-virginia",
  WI: "wisconsin",
  WY: "wyoming",
};

export type RegionPathResult = { ok: true; path: string } | { ok: false; error: string };

/** Whole-country / continent files are refused (spec-R220: state-level only for the US). */
const REFUSED_REGIONS = new Set(["north-america", "north-america/us", "europe", "asia", "africa", "south-america"]);

/** Validates a Geofabrik region path (`north-america/us/kansas`, `europe/germany/bayern`). */
export function validateRegionPath(input: string): RegionPathResult {
  const p = input
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/-latest\.osm\.pbf$/, "");
  if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(p))
    return { ok: false, error: "Enter a Geofabrik region path such as north-america/us/kansas" };
  if (REFUSED_REGIONS.has(p) || p === "us") return { ok: false, error: "Choose a state" };
  return { ok: true, path: p };
}

export function usStateRegionPath(code: string): string | null {
  const slug = US_STATE_REGION_SLUGS[code.toUpperCase()];
  return slug ? `north-america/us/${slug}` : null;
}

export function extractUrl(baseUrl: string, regionPath: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${regionPath}-latest.osm.pbf`;
}

/** Measured reference for the import notice (spec-R224, [osm §5.3]): Kansas 116 MB in 19.3 s at 355 MB peak RSS. */
export const OSM_IMPORT_REFERENCE = { region: "Kansas", bytes: 116_000_000, seconds: 19.3, peakRssMb: 355 } as const;

/** Size-proportional time estimate in seconds from the reference (spec-R224; always shown labelled *estimate*). */
export function osmImportEstimateSeconds(bytes: number): number {
  return Math.max(1, Math.round((bytes / OSM_IMPORT_REFERENCE.bytes) * OSM_IMPORT_REFERENCE.seconds));
}
