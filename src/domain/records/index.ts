// spec-M38 domain/records (A01) — NormalisedRecord normalisers (spec §Record normalisation, spec-R238),
// field-precedence merge, `field_sources` map, prospect fields from a merged group (spec-R204, §Source planner),
// and the D046 proximity merge rule (matching names within 250 m).
import { haversineKm, stateCode } from "../catalogue/index.js";
import { isWebsiteKey, namesMatch, recordMergeKeys, zip5 } from "../dedupe/index.js";
import type { NormalisedRecord, ProspectProvenance, RecordStatus, SourceId } from "../model/index.js";
import { collapseWhitespace, normaliseEmail, normalisePhone, normKey } from "../text/index.js";
import { normaliseWebsite } from "../url/index.js";

export { normalisePhone, zip5 };

/** Name: trim, collapse whitespace; published case kept (all-caps IRS/NPI names are title-cased for display only). */
export function normaliseRecordName(s: string | null | undefined): string | null {
  if (!s) return null;
  const v = collapseWhitespace(s);
  return v === "" ? null : v;
}

/** Display form of an all-caps published name ("EMPORIA LIONS CLUB" → "Emporia Lions Club"); others unchanged. */
export function displayName(name: string): string {
  if (!/[A-Z]/.test(name) || name !== name.toUpperCase()) return name;
  return name
    .toLowerCase()
    .replace(/(^|[\s\-/(&'.])(\p{L})/gu, (_m, pre: string, ch: string) => pre + ch.toUpperCase());
}

export interface WebsiteNormalisation {
  website?: string;
  email?: string;
  dropped?: "whitespace" | "no_dot" | "invalid";
}

/**
 * Website rules (spec §Record normalisation): `@` inside → moved to email (990-N case); whitespace inside or no `.`
 * in the host → dropped (CCD `http://601 South Clinton Street`); schemeless → `https://`; then spec-M02
 * normalisation; invalid (incl. `javascript:`) → dropped.
 */
export function normaliseRecordWebsite(raw: string | null | undefined): WebsiteNormalisation {
  const s = (raw ?? "").trim();
  if (s === "") return {};
  if (s.includes("@") && !/^https?:\/\//i.test(s)) {
    const email = normaliseEmail(s);
    return email ? { email } : { dropped: "invalid" };
  }
  if (/\s/.test(s)) return { dropped: "whitespace" };
  const r = normaliseWebsite(s);
  if (!r.ok) return { dropped: "invalid" };
  if (r.url.host.kind !== "domain" || !r.url.host.value.includes(".")) return { dropped: "no_dot" };
  return { website: r.url.href };
}

/** State → USPS code (names mapped); unknown → undefined. */
export function normaliseState(s: string | null | undefined): string | undefined {
  return stateCode(s) ?? undefined;
}

/**
 * Status texts (spec §Record normalisation): CCD `SY_STATUS_TEXT` Open/New/Added/Reopened/Changed… → open,
 * Closed → closed, Inactive/Future → inactive; anything else → unknown.
 */
export function ccdStatus(text: string | null | undefined): RecordStatus {
  const t = (text ?? "").trim().toLowerCase();
  if (/^(open|new|added|reopened|changed)/.test(t)) return "open";
  if (t.startsWith("closed")) return "closed";
  if (/^(inactive|future)/.test(t)) return "inactive";
  return "unknown";
}

/** IPEDS `CYACTIVE = 1` → open; any other value → inactive (such rows are not imported, spec-R243). */
export function ipedsStatus(cyactive: string | number | null | undefined): RecordStatus {
  return String(cyactive ?? "").trim() === "1" ? "open" : "inactive";
}

/** Common field cleaning for a record draft built by an adapter or importer. */
export function finaliseRecord(r: NormalisedRecord): NormalisedRecord {
  const out: NormalisedRecord = { ...r };
  out.name = normaliseRecordName(r.name) ?? "";
  const web = normaliseRecordWebsite(r.website);
  if (web.website) out.website = web.website;
  else delete out.website;
  const email = normaliseEmail(r.email) ?? web.email;
  if (email) out.email = email;
  else delete out.email;
  const phone = normalisePhone(r.phone);
  if (phone) out.phone = phone;
  else delete out.phone;
  const st = normaliseState(r.state);
  if (st) out.state = st;
  else delete out.state;
  const z = zip5(r.postcode);
  if (z) out.postcode = z;
  else delete out.postcode;
  for (const k of ["street", "city", "contactName", "contactTitle"] as const) {
    const v = normaliseRecordName(r[k]);
    if (v) out[k] = v;
    else delete out[k];
  }
  if ((out.lat === undefined) !== (out.lon === undefined)) {
    delete out.lat;
    delete out.lon;
  }
  return out;
}

// ---------------------------------------------------------------- merge (spec-R204, §Source planner)

export interface MergeInput {
  recordId: number;
  record: NormalisedRecord;
  /** `sources.precedence` (lower wins): user list 10 < NCES 20 < IRS/USGS/NPI 30 < OSM 40. */
  precedence: number;
  sourceTitle: string;
  /** Short code label, e.g. "NTEE X21" → description "<source title>: <codes label>". */
  codesLabel?: string;
}

export interface ProspectDraft {
  name: string;
  type: string;
  location: string | null;
  website: string | null;
  main_phone: string | null;
  main_email: string | null;
  address: string | null;
  description: string | null;
  provenance: ProspectProvenance;
  field_sources: Record<string, SourceId>;
  primaryRecordId: number;
  /** Links in role order: the primary first, then merged records. */
  records: { recordId: number; role: "primary" | "merged" }[];
}

export function provenanceOf(sourceId: SourceId): ProspectProvenance {
  if (sourceId === "osm_extract" || sourceId === "osm_overpass") return "osm";
  if (sourceId === "csv_import") return "user_list";
  return "dataset";
}

export function recordLocation(r: NormalisedRecord): string | null {
  if (r.city && r.state) return `${r.city}, ${r.state}`;
  return r.city ?? r.state ?? null;
}

export function recordAddress(r: NormalisedRecord): string | null {
  if (!r.street) return null;
  const tail = [r.state, r.postcode].filter(Boolean).join(" ");
  return [r.street, r.city, tail].filter((x) => x && x !== "").join(", ");
}

/**
 * Prospect fields from a merged group: the primary record is the highest-precedence one (lowest `precedence`,
 * ties → lowest record id); `name` and `provenance` come from it; every other field takes the highest-precedence
 * non-empty value; `field_sources` names the winning source per filled field.
 */
export function mergeGroup(group: readonly MergeInput[], type: string): ProspectDraft {
  if (group.length === 0) throw new Error("mergeGroup: empty group");
  const ordered = [...group].sort((a, b) => a.precedence - b.precedence || a.recordId - b.recordId);
  const primary = ordered[0] as MergeInput;
  const fieldSources: Record<string, SourceId> = {};
  const pick = <T>(field: string, get: (m: MergeInput) => T | null | undefined): T | null => {
    for (const m of ordered) {
      const v = get(m);
      if (v !== null && v !== undefined && v !== "") {
        fieldSources[field] = m.record.sourceId;
        return v;
      }
    }
    return null;
  };
  const name = primary.record.name;
  fieldSources.name = primary.record.sourceId;
  const draft: ProspectDraft = {
    name,
    type,
    location: pick("location", (m) => recordLocation(m.record)),
    website: pick("website", (m) => m.record.website),
    main_phone: pick("main_phone", (m) => m.record.phone),
    main_email: pick("main_email", (m) => m.record.email),
    address: pick("address", (m) => recordAddress(m.record)),
    description: pick("description", (m) => (m.codesLabel ? `${m.sourceTitle}: ${m.codesLabel}` : m.sourceTitle)),
    provenance: provenanceOf(primary.record.sourceId),
    field_sources: fieldSources,
    primaryRecordId: primary.recordId,
    records: ordered.map((m, i) => ({ recordId: m.recordId, role: i === 0 ? "primary" : "merged" })),
  };
  return draft;
}

/** D046: the largest distance at which two records with matching names are the same organisation. */
export const PROXIMITY_MERGE_M = 250;

/** Great-circle distance in metres (haversine, mean Earth radius). */
export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  return haversineKm(a, b) * 1000;
}

/**
 * D046 proximity rule: both records have coordinates, their normalised names match under the D045 rule (equal or
 * token-prefix) and they lie within `PROXIMITY_MERGE_M`. A name mismatch never merges, whatever the distance.
 */
export function proximityMatch(
  a: { name: string; lat?: number | null; lon?: number | null },
  b: { name: string; lat?: number | null; lon?: number | null },
): boolean {
  if (a.lat == null || a.lon == null || b.lat == null || b.lon == null) return false;
  if (!namesMatch(a.name, b.name)) return false;
  return distanceM({ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }) <= PROXIMITY_MERGE_M;
}

/** Latitude span of `PROXIMITY_MERGE_M` in degrees, rounded up (sweep window; the exact test is `proximityMatch`). */
const PROXIMITY_LAT_DEG = (PROXIMITY_MERGE_M / 1000 / 6371.0088) * (180 / Math.PI) * 1.001;

/**
 * Index pairs `[i, j]` (i < j) of records that match under the D046 proximity rule. Records whose names match share
 * the first normalised name token, so the search is bucketed by that token and swept in latitude order.
 */
export function proximityPairs(
  records: readonly { name: string; lat?: number | null; lon?: number | null }[],
): [number, number][] {
  const buckets = new Map<string, number[]>();
  records.forEach((r, i) => {
    if (r.lat == null || r.lon == null) return;
    const first = normKey(r.name).split(" ").find(Boolean);
    if (!first) return;
    const b = buckets.get(first);
    if (b) b.push(i);
    else buckets.set(first, [i]);
  });
  const pairs: [number, number][] = [];
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    const byLat = [...bucket].sort((x, y) => (records[x]?.lat as number) - (records[y]?.lat as number));
    for (let p = 0; p < byLat.length; p++) {
      const i = byLat[p] as number;
      const ri = records[i] as { name: string; lat: number; lon: number };
      for (let q = p + 1; q < byLat.length; q++) {
        const j = byLat[q] as number;
        const rj = records[j] as { name: string; lat: number; lon: number };
        if (rj.lat - ri.lat > PROXIMITY_LAT_DEG) break;
        if (proximityMatch(ri, rj)) pairs.push(i < j ? [i, j] : [j, i]);
      }
    }
  }
  return pairs;
}

/**
 * Groups records that share a merge key (`host:` / `page:`, `tel:`, `nz:`) or match under the D046 proximity rule
 * (matching names within 250 m). The name-gated joins of D045/D046 — a website key and the proximity key — use
 * COMPLETE LINKAGE (D047 F4): a record (with its group) joins another group only when every name of one is compatible
 * (D045 rule: equal or token-prefix) with every name of the other, so a short or prefix name can never bridge two
 * organisations whose names do not match each other. `tel:` / `nz:` keys (spec-R204, not name-gated; `nz:` implies
 * equal names) join unconditionally, as before. Records are taken in input order; each first takes its `tel:` / `nz:`
 * joins, then its name-gated joins (earliest group first) as far as the rule allows. Input order is kept inside each
 * group and groups are returned in order of their first member.
 */
export function groupByMergeKeys<T extends { record: NormalisedRecord }>(items: readonly T[]): T[][] {
  const root = items.map((_, i) => i);
  const members = new Map<number, number[]>(items.map((_, i) => [i, [i]]));
  const find = (i: number): number => {
    let r = i;
    while (root[r] !== r) r = root[r] as number;
    let c = i;
    while (root[c] !== r) {
      const n = root[c] as number;
      root[c] = r;
      c = n;
    }
    return r;
  };
  const name = (i: number) => (items[i] as T).record.name;
  /** Joins the groups of i and j when every pair of names across them is compatible (complete linkage). */
  const tryJoin = (i: number, j: number, gated: boolean): void => {
    const a = find(i);
    const b = find(j);
    if (a === b) return;
    const ma = members.get(a) as number[];
    const mb = members.get(b) as number[];
    if (gated) for (const x of ma) for (const y of mb) if (!namesMatch(name(x), name(y))) return;
    const [keep, drop] = a < b ? [a, b] : [b, a];
    root[drop] = keep;
    members.set(keep, [...(members.get(keep) as number[]), ...(members.get(drop) as number[])]);
    members.delete(drop);
  };
  // D046 proximity key: matching names (D045 rule) AND both coordinates within PROXIMITY_MERGE_M (later index → earlier)
  const near = new Map<number, number[]>();
  for (const [i, j] of proximityPairs(items.map((it) => it.record))) {
    const l = near.get(j);
    if (l) l.push(i);
    else near.set(j, [i]);
  }
  // key → earlier holders; a website key (`host:` / `page:`) links only holders whose names match (D045 b)
  const seen = new Map<string, number[]>();
  items.forEach((it, i) => {
    const gatedLinks: number[] = [...(near.get(i) ?? [])];
    for (const k of recordMergeKeys(it.record)) {
      const holders = seen.get(k);
      if (holders === undefined) {
        seen.set(k, [i]);
        continue;
      }
      if (!isWebsiteKey(k)) {
        // `tel:` / `nz:`: one holder suffices, they are all in one group already
        tryJoin(holders[0] as number, i, false);
        continue;
      }
      for (const h of holders) if (namesMatch(name(h), it.record.name)) gatedLinks.push(h);
      holders.push(i);
    }
    for (const r of [...new Set(gatedLinks.map(find))].sort((a, b) => a - b)) tryJoin(r, i, true);
  });
  const groups = new Map<number, T[]>();
  items.forEach((it, i) => {
    const r = find(i);
    const g = groups.get(r);
    if (g) g.push(it);
    else groups.set(r, [it]);
  });
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, g]) => g);
}
