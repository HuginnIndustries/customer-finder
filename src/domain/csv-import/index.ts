// spec-M40 domain/csv-import (A01) — encoding/delimiter sniff rules, header synonyms, value sniffers, header
// fingerprint, row → record, within-file dedupe (spec §CSV import protocol, spec-R247…R251).
import { stateCode } from "../catalogue/index.js";
import { zip5 } from "../dedupe/index.js";
import type { NormalisedRecord } from "../model/index.js";
import { finaliseRecord, normaliseRecordWebsite } from "../records/index.js";
import { normKey } from "../text/index.js";

export const CSV_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB (spec-R247, review F25)
export const CSV_MAX_ROWS = 500_000;
export const CSV_PREVIEW_ROWS = 20;
export const CSV_SNIFF_BYTES = 64 * 1024;
export const FILE_TOO_LARGE_MESSAGE = "File too large (50 MiB max)";
export const MAP_NAME_MESSAGE = "Map a column to name";

// ---------------------------------------------------------------- encoding + delimiter (spec §CSV import step 2)

export type CsvEncoding = "utf-8" | "windows-1252";

/** Decodes UTF-8 (fatal); on failure windows-1252. A leading BOM is stripped. */
export function decodeCsvBytes(bytes: Uint8Array): { text: string; encoding: CsvEncoding } {
  let text: string;
  let encoding: CsvEncoding = "utf-8";
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
    encoding = "windows-1252";
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, encoding };
}

export const DELIMITERS = [",", ";", "\t", "|"] as const;
export type Delimiter = (typeof DELIMITERS)[number];

/** Count of `delim` outside double-quoted sections of one line. */
function countOutsideQuotes(line: string, delim: string): number {
  let n = 0;
  let inQ = false;
  for (const ch of line) {
    if (ch === '"') inQ = !inQ;
    else if (ch === delim && !inQ) n++;
  }
  return n;
}

/**
 * Delimiter = the candidate among `,` `;` TAB `|` with the most consistent non-zero count over the first 20 lines
 * (consistency = share of lines with the modal count; ties → higher modal count, then candidate order).
 */
export function sniffDelimiter(text: string): Delimiter {
  const lines = text
    .slice(0, CSV_SNIFF_BYTES)
    .split(/\r\n|\n|\r/)
    .filter((l) => l.trim() !== "")
    .slice(0, CSV_PREVIEW_ROWS);
  let best: { d: Delimiter; share: number; mode: number } = { d: ",", share: -1, mode: 0 };
  for (const d of DELIMITERS) {
    const counts = lines.map((l) => countOutsideQuotes(l, d));
    const freq = new Map<number, number>();
    for (const c of counts) if (c > 0) freq.set(c, (freq.get(c) ?? 0) + 1);
    let mode = 0;
    let modeN = 0;
    for (const [c, k] of freq) if (k > modeN || (k === modeN && c > mode)) [mode, modeN] = [c, k];
    if (mode === 0) continue;
    const share = modeN / lines.length;
    if (share > best.share || (share === best.share && mode > best.mode)) best = { d, share, mode };
  }
  return best.d;
}

// ---------------------------------------------------------------- mapping suggestions (spec §CSV import step 3)

export const CSV_TARGETS = [
  "name",
  "street",
  "city",
  "state",
  "zip",
  "phone",
  "website",
  "email",
  "type",
  "contact_name",
  "contact_title",
  "notes",
  "external_id",
] as const;
export type CsvTarget = (typeof CSV_TARGETS)[number];

export const HEADER_SYNONYMS: Readonly<Record<Exclude<CsvTarget, "type">, readonly string[]>> = {
  name: ["name", "organization", "organisation", "org", "company", "account name", "business"],
  website: ["website", "url", "web", "homepage", "site"],
  phone: ["phone", "telephone", "tel", "mobile"],
  email: ["email", "e-mail", "mail"],
  zip: ["zip", "zipcode", "postal", "postcode", "postal code"],
  state: ["state", "province", "region"],
  city: ["city", "town"],
  street: ["street", "address", "address1"],
  contact_name: ["contact", "contact name", "person"],
  contact_title: ["title", "role", "position"],
  notes: ["notes", "comment"],
  external_id: ["id", "external id", "account id"],
};

export function normaliseHeader(h: string): string {
  return h
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ");
}

/** column index → target */
export type CsvMapping = Partial<Record<CsvTarget, number>>;

const SNIFFERS: readonly [CsvTarget, RegExp][] = [
  ["email", /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i],
  ["website", /^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i],
  ["phone", /^\+?[\d\s().-]{7,20}$/],
  ["zip", /^\d{5}(-\d{4})?$/],
];

/**
 * Suggests a mapping: header synonyms first (each target used once, each column once), then value sniffing on the
 * preview rows (email / URL / phone / ZIP) for still-unmapped targets — a column is sniffed as a target when every
 * non-empty preview value matches.
 */
export function suggestMapping(headers: readonly string[], preview: readonly (readonly string[])[] = []): CsvMapping {
  const mapping: CsvMapping = {};
  const used = new Set<number>();
  const norm = headers.map(normaliseHeader);
  for (const [target, syns] of Object.entries(HEADER_SYNONYMS) as [CsvTarget, readonly string[]][]) {
    const idx = norm.findIndex((h, i) => !used.has(i) && syns.includes(h));
    if (idx >= 0) {
      mapping[target] = idx;
      used.add(idx);
    }
  }
  for (const [target, re] of SNIFFERS) {
    if (mapping[target] !== undefined) continue;
    for (let i = 0; i < headers.length; i++) {
      if (used.has(i)) continue;
      const vals = preview.map((r) => (r[i] ?? "").trim()).filter((v) => v !== "");
      if (vals.length > 0 && vals.every((v) => re.test(v))) {
        mapping[target] = i;
        used.add(i);
        break;
      }
    }
  }
  return mapping;
}

/** Canonical fingerprint input: the sorted lower-cased trimmed headers, JSON-encoded. Hash with SHA-256. */
export function headerFingerprintInput(headers: readonly string[]): string {
  return JSON.stringify(
    headers
      .map((h) =>
        h
          .replace(/^\uFEFF/, "")
          .trim()
          .toLowerCase(),
      )
      .sort(),
  );
}

/** SHA-256 hex of the fingerprint input (WebCrypto global; no node:* import in the domain ring). */
export async function headerFingerprint(headers: readonly string[]): Promise<string> {
  const data = new TextEncoder().encode(headerFingerprintInput(headers));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- row → record (spec-R248, R250, R251)

export type RowResult =
  | { ok: true; record: NormalisedRecord; typeValue: string | null; withinFileKey: string | null }
  | { ok: false; reason: "no_name" };

/** `csv:<import run id>:row:<n>` (n = 1-based data row; DDL enforces the namespace). */
export function csvSourceKey(runId: number, rowNumber: number): string {
  return `csv:${runId}:row:${rowNumber}`;
}

/**
 * Builds a `csv_import` record from one data row. Every cell is untrusted text: websites are validated
 * (`javascript:` dropped), state names mapped, unmapped columns go to `extra`, `external_id` to `codes` (dedupe only).
 */
export function rowToRecord(
  row: readonly string[],
  headers: readonly string[],
  mapping: CsvMapping,
  runId: number,
  rowNumber: number,
): RowResult {
  const cell = (t: CsvTarget): string | undefined => {
    const i = mapping[t];
    if (i === undefined) return undefined;
    const v = (row[i] ?? "").trim();
    return v === "" ? undefined : v;
  };
  const name = cell("name");
  if (!name) return { ok: false, reason: "no_name" };
  const mapped = new Set(Object.values(mapping));
  const extra: Record<string, string> = {};
  headers.forEach((h, i) => {
    const v = (row[i] ?? "").trim();
    if (!mapped.has(i) && v !== "") extra[h.replace(/^\uFEFF/, "").trim() || `column_${i + 1}`] = v;
  });
  const codes: Record<string, string> = {};
  const ext = cell("external_id");
  if (ext) codes.external_id = ext;
  const typeValue = cell("type") ?? null;
  if (typeValue) codes.type_value = typeValue;
  const web = normaliseRecordWebsite(cell("website"));
  const rec: NormalisedRecord = {
    sourceId: "csv_import",
    sourceKey: csvSourceKey(runId, rowNumber),
    name,
    status: "unknown",
    verifyFlag: false,
    chainFlag: false,
    codes,
    codesText: typeValue ?? "",
  };
  const set = <K extends keyof NormalisedRecord>(k: K, v: NormalisedRecord[K] | undefined) => {
    if (v !== undefined) rec[k] = v;
  };
  set("street", cell("street"));
  set("city", cell("city"));
  set("state", stateCode(cell("state")) ?? undefined);
  set("postcode", cell("zip"));
  set("phone", cell("phone"));
  set("website", web.website);
  set("email", cell("email") ?? web.email);
  set("contactName", cell("contact_name"));
  set("contactTitle", cell("contact_title"));
  const notes = cell("notes");
  if (notes) extra.notes = notes;
  if (Object.keys(extra).length > 0) rec.extra = extra;
  const finalised = finaliseRecord(rec);
  return { ok: true, record: finalised, typeValue, withinFileKey: withinFileKey(finalised) };
}

/** Within-file dedupe key: normalised name + ZIP5 (spec-R249); null when the ZIP is missing. */
export function withinFileKey(r: Pick<NormalisedRecord, "name" | "postcode">): string | null {
  const z = zip5(r.postcode);
  const n = normKey(r.name);
  return z && n ? `${n}|${z}` : null;
}

/** Collapses within-file duplicates (first wins); returns kept items and the indexes of collapsed rows. */
export function dedupeWithinFile<T extends { withinFileKey: string | null }>(
  items: readonly T[],
): { kept: T[]; duplicates: number[] } {
  const seen = new Set<string>();
  const kept: T[] = [];
  const duplicates: number[] = [];
  items.forEach((it, i) => {
    if (it.withinFileKey && seen.has(it.withinFileKey)) duplicates.push(i);
    else {
      if (it.withinFileKey) seen.add(it.withinFileKey);
      kept.push(it);
    }
  });
  return { kept, duplicates };
}

/** Value → type step for a type column: exact id, label or plural label (case-insensitive); unknown → `other`. */
export function mapTypeValue(
  value: string | null,
  catalogue: readonly { id: string; label: string; pluralLabel: string }[],
  explicit: Readonly<Record<string, string>> = {},
): string {
  if (!value) return "other";
  const v = value.trim().toLowerCase();
  const ex = Object.entries(explicit).find(([k]) => k.trim().toLowerCase() === v);
  if (ex) return ex[1];
  const hit = catalogue.find((t) => t.id === v || t.label.toLowerCase() === v || t.pluralLabel.toLowerCase() === v);
  return hit ? hit.id : "other";
}
