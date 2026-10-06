// spec-M38 domain/records (A01) — NormalisedRecord normalisers (spec §Record normalisation, spec-R238),
// field-precedence merge, `field_sources` map, prospect fields from a merged group (spec-R204, §Source planner).
import { stateCode } from "../catalogue/index.js";
import { isWebsiteKey, namesMatch, recordMergeKeys, zip5 } from "../dedupe/index.js";
import type { NormalisedRecord, ProspectProvenance, RecordStatus, SourceId } from "../model/index.js";
import { collapseWhitespace, normaliseEmail, normalisePhone } from "../text/index.js";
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

/**
 * Groups records that share a merge key (`host:`, `tel:`, `nz:`), transitively (union-find). Input order is kept
 * inside each group and groups are returned in order of their first member.
 */
export function groupByMergeKeys<T extends { record: NormalisedRecord }>(items: readonly T[]): T[][] {
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r] as number;
    let c = i;
    while (parent[c] !== r) {
      const n = parent[c] as number;
      parent[c] = r;
      c = n;
    }
    return r;
  };
  const union = (i: number, j: number): void => {
    const a = find(i);
    const b = find(j);
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  };
  // key → earlier holders. `tel:` / `nz:` keys union with the first holder; a website key (`host:` / `page:`) only
  // with an earlier holder whose name matches (D045 b) — holders of other names stay separate organisations.
  const seen = new Map<string, number[]>();
  items.forEach((it, i) => {
    for (const k of recordMergeKeys(it.record)) {
      const holders = seen.get(k);
      if (holders === undefined) {
        seen.set(k, [i]);
        continue;
      }
      if (!isWebsiteKey(k)) {
        union(i, holders[0] as number);
        continue;
      }
      const j = holders.find((h) => namesMatch((items[h] as T).record.name, it.record.name));
      if (j === undefined) holders.push(i);
      else union(i, j);
    }
  });
  const groups = new Map<number, T[]>();
  items.forEach((it, i) => {
    const root = find(i);
    const g = groups.get(root);
    if (g) g.push(it);
    else groups.set(root, [it]);
  });
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, g]) => g);
}
