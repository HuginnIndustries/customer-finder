// spec-M05 domain/text — code-point-safe truncation, name/email/phone normalisers, RFC 4180 CSV writer with the
// formula-injection guard (H4/H5, M2.3, spec-R197; T-DOM-03, T-DOM-16); A05: the prospect-note append rule (spec-R276).

/** Length in Unicode code points (never UTF-16 units). */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Truncates to at most `max` code points; never splits a surrogate pair. */
export function truncateCodePoints(s: string, max: number): string {
  if (max <= 0) return "";
  let n = 0;
  let end = 0;
  for (const cp of s) {
    if (n === max) return s.slice(0, end);
    n++;
    end += cp.length;
  }
  return s;
}

/** Trim and collapse all whitespace runs (incl. newlines) to single spaces. */
export function collapseWhitespace(s: string): string {
  return s.replace(/\s+/gu, " ").trim();
}

/**
 * Normalisation used by dedupe keys (spec §Dedupe keys): NFKC, lower-case, punctuation and symbols → space,
 * collapse spaces, trim.
 */
export function normKey(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Name normaliser for display/storage: trim + collapse whitespace (record names keep their published case). */
export function normaliseName(s: string | null | undefined): string | null {
  if (s === null || s === undefined) return null;
  const v = collapseWhitespace(s);
  return v === "" ? null : v;
}

// Pragmatic address syntax check: one @, non-empty local part without spaces, a dotted domain of LDH labels.
const EMAIL_RE = /^[^\s@"<>(),;:\\[\]]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Lower-cased, syntax-checked email or `null` (spec §Decoder v2 step 4, §Record normalisation). */
export function normaliseEmail(s: string | null | undefined): string | null {
  if (!s) return null;
  let v = s.trim().toLowerCase();
  if (v.startsWith("mailto:")) v = v.slice(7);
  if (v.length > 254) return null;
  return EMAIL_RE.test(v) ? v : null;
}

/** Digits of a phone number (all non-digits removed). */
export function phoneDigits(s: string | null | undefined): string {
  return (s ?? "").replace(/\D+/g, "");
}

/**
 * What identifies a phone number when deciding whether an edit changed it (PR #2 review Q2-1): its letters and digits,
 * case-folded. Punctuation and spacing are formatting (`+1 620 555 0100` = `+1-620-555-0100`), but the letters of a
 * vanity number are part of it (`1-800-FLOWERS` ≠ `1-800-ATTACKR`, although both have the digits `1800`).
 */
export function phoneAlphanumerics(s: string | null | undefined): string {
  return (s ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toUpperCase();
}

/**
 * Phone normaliser (spec §Record normalisation): keep digits; 10 digits → `+1` + digits; 11 digits starting with 1 →
 * `+` + digits; otherwise the digits as given. `null` when there are no digits.
 */
export function normalisePhone(s: string | null | undefined): string | null {
  const d = phoneDigits(s);
  if (d === "") return null;
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return d;
}

// ---------------------------------------------------------------- CSV (RFC 4180 + formula guard, spec-R197)

const FORMULA_TRIGGERS = new Set(["=", "+", "-", "@", "\t", "\r"]);

/** Prefixes `'` when a cell starts with `=`, `+`, `-`, `@`, TAB or CR (formula-injection guard). */
export function guardFormula(cell: string): string {
  return cell.length > 0 && FORMULA_TRIGGERS.has(cell[0] as string) ? `'${cell}` : cell;
}

/** One RFC 4180 field: guarded, then quoted when it contains `,`, `"`, CR or LF (quotes doubled). */
export function csvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  const guarded = guardFormula(String(value));
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

/** RFC 4180 rows joined with CRLF; every row (including the last) ends with CRLF. */
export function csvWrite(rows: readonly (readonly (string | number | boolean | null | undefined)[])[]): string {
  return rows.map((r) => `${r.map(csvField).join(",")}\r\n`).join("");
}

// ---------------------------------------------------------------- untrusted-block escaping (R-SEM-04, H13)

/** Escapes text placed inside `<search_result>`, `<page>`, `<prospect>` and `<business_profile>` blocks. */
export function escapeBlockText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escapes an attribute value of an untrusted block (adds `"` → `&quot;`). */
export function escapeBlockAttr(s: string): string {
  return escapeBlockText(s).replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------- windows-1252 (WHATWG Encoding)

/** WHATWG `index-windows-1252` for bytes 0x80–0x9F (the rest equals Latin-1). */
const CP1252_80_9F = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

/** Labels the WHATWG Encoding standard maps to windows-1252 (incl. `latin1`, `iso-8859-1`, `us-ascii`). */
const CP1252_LABELS = new Set([
  "ansi_x3.4-1968",
  "ascii",
  "cp1252",
  "cp819",
  "csisolatin1",
  "ibm819",
  "iso-8859-1",
  "iso-ir-100",
  "iso8859-1",
  "iso88591",
  "iso_8859-1",
  "iso_8859-1:1987",
  "l1",
  "latin1",
  "us-ascii",
  "windows-1252",
  "x-cp1252",
]);

export function isWindows1252Label(label: string): boolean {
  return CP1252_LABELS.has(label.trim().toLowerCase());
}

/**
 * Decodes windows-1252 per WHATWG. Node's `TextDecoder("windows-1252")` decodes 0x80–0x9F as C1 controls on some
 * supported runtimes (observed on Node 22.19.0), so the table is applied here. Single-byte: chunks decode independently.
 */
export function decodeWindows1252(bytes: Uint8Array): string {
  let out = "";
  const CHUNK = 8192;
  const codes: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    codes.push(b >= 0x80 && b <= 0x9f ? (CP1252_80_9F[b - 0x80] as number) : b);
    if (codes.length === CHUNK) {
      out += String.fromCharCode(...codes);
      codes.length = 0;
    }
  }
  if (codes.length > 0) out += String.fromCharCode(...codes);
  return out;
}

// ---------------------------------------------------------------- prospect notes (A05 §9.2, spec-R276)

/** The longest prospect note (the patch's `notes` limit; append and merge refuse beyond it, never truncate). */
export const NOTE_MAX = 10_000;
/** Between an existing note and appended text (none when the note is empty). */
export const NOTE_SEPARATOR = "\n\n";

/** The note after appending `text`: no separator when the note is null, empty or blank. */
export function appendNoteText(note: string | null, text: string): string {
  return note === null || note.trim() === "" ? text : `${note}${NOTE_SEPARATOR}${text}`;
}
