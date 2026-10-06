// spec-M06 domain/dedupe — prospect and contact dedupe keys (spec §Dedupe keys, R-SEM-13; T-DOM-04) and the A01
// record merge keys `host:`, `tel:`, `nz:` (spec §Record normalisation).

import { normaliseEmail, normKey, phoneDigits } from "../text/index.js";
import { normaliseWebsite } from "../url/index.js";

/** Host for dedupe: lower-cased, trailing dot removed, one leading `www.` removed. */
export function dedupeHost(website: string | null | undefined): string | null {
  if (!website) return null;
  const r = normaliseWebsite(website);
  if (!r.ok) return null;
  let h = r.url.host.value;
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h.startsWith("www.")) h = h.slice(4);
  return h === "" ? null : h;
}

/**
 * Prospect key: website present (and valid) → `host:<host>`; else `name:<norm(name)>|<norm(location)>`.
 * A website that does not parse falls back to the name key (it is never stored, spec-R093).
 */
export function prospectDedupeKey(p: { website?: string | null; name: string; location?: string | null }): string {
  const host = dedupeHost(p.website);
  if (host) return `host:${host}`;
  return `name:${normKey(p.name)}|${normKey(p.location)}`;
}

/** Contact key: email present → `email:<lower-cased email>`; else `name:<norm(name)>|<norm(title)>`. */
export function contactDedupeKey(c: { email?: string | null; name: string; title?: string | null }): string {
  const raw = c.email?.trim();
  if (raw) {
    const email = normaliseEmail(raw) ?? raw.toLowerCase();
    return `email:${email}`;
  }
  return `name:${normKey(c.name)}|${normKey(c.title)}`;
}

/** First five digits of a ZIP / postcode, or null. */
export function zip5(postcode: string | null | undefined): string | null {
  if (!postcode) return null;
  const m = /^\s*(\d{5})(?!\d)/.exec(postcode);
  return m ? (m[1] as string) : null;
}

/**
 * Record merge keys across sources (spec-R204, §Record normalisation): `host:<host>` · `tel:<digits>` (≥ 10 digits)
 * · `nz:<norm name>|<ZIP5>`. Returned in that priority order; missing parts produce no key.
 */
export function recordMergeKeys(r: {
  website?: string | null;
  phone?: string | null;
  name: string;
  postcode?: string | null;
}): string[] {
  const keys: string[] = [];
  const host = dedupeHost(r.website);
  if (host) keys.push(`host:${host}`);
  const digits = phoneDigits(r.phone);
  if (digits.length >= 10)
    keys.push(`tel:${digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits}`);
  const z = zip5(r.postcode);
  const n = normKey(r.name);
  if (z && n) keys.push(`nz:${n}|${z}`);
  return keys;
}
