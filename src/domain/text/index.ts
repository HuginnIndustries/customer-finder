// spec-M05 domain/text — code-point-safe truncation, name/email/phone normalisers, RFC 4180 CSV writer with the
// formula-injection guard (H4/H5, M2.3, spec-R197; T-DOM-03, T-DOM-16).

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
