// spec-M06 domain/dedupe — prospect and contact dedupe keys (spec §Dedupe keys, R-SEM-13; T-DOM-04) and the A01
// record merge keys `host:`, `page:`, `tel:`, `nz:` (spec §Record normalisation), amended by A02 / D045: a website
// host identifies an organisation only when it is not shared.
//   (a) a multi-tenant or denylisted host never gives a bare `host:` key — `page:<host>/<first path segment>`
//       instead, and no website key when the URL has no path segment;
//   (b) a website-key collision (`host:` or `page:`) counts as the same organisation only when the normalised names
//       also match (equal, or one is a token-prefix of the other) — `namesMatch`.

import { isDenylistedHost } from "../heuristics/denylist.js";
import { normaliseEmail, normKey, phoneDigits } from "../text/index.js";
import { normaliseWebsite } from "../url/index.js";

/**
 * Multi-tenant platform hosts (D045): one host serves many unrelated organisations, so the host alone never
 * identifies one. Matched like the denylist (host equal to, or a dot-suffix of, an entry). A data constant; the
 * `denylist@2` hosts (facebook.com, …) are shared hosts too.
 */
export const SHARED_PLATFORM_HOSTS: readonly string[] = [
  "sites.google.com",
  "google.com",
  "goo.gl",
  "g.page",
  "business.site",
  "wixsite.com",
  "wix.com",
  "squarespace.com",
  "weebly.com",
  "wordpress.com",
  "blogspot.com",
  "godaddysites.com",
  "webs.com",
  "jimdofree.com",
  "site123.me",
  "carrd.co",
  "linktr.ee",
  "about.me",
  "eventbrite.com",
  "meetup.com",
  "nextdoor.com",
  "patreon.com",
  "github.io",
  "netlify.app",
  "vercel.app",
  "angelfire.com",
  "tripod.com",
];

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

/** True when the host is shared by unrelated organisations: denylisted (`denylist@2`) or a multi-tenant platform. */
export function isSharedHost(host: string): boolean {
  return isDenylistedHost(host) || isDenylistedHost(host, SHARED_PLATFORM_HOSTS);
}

/**
 * Website key (D045): `host:<host>` for an ordinary host; for a shared host `page:<host>/<first non-empty path
 * segment, lower-cased>`, or null when the URL has no path segment. Null for a missing / invalid website.
 */
export function websiteKey(website: string | null | undefined): string | null {
  const host = dedupeHost(website);
  if (!host) return null;
  if (!isSharedHost(host)) return `host:${host}`;
  const r = normaliseWebsite(website as string);
  if (!r.ok) return null;
  let path: string;
  try {
    path = new URL(r.url.href).pathname;
  } catch {
    return null;
  }
  const seg = path.split("/").find((s) => s !== "");
  return seg ? `page:${host}/${seg.toLowerCase()}` : null;
}

/** Name key: `name:<norm(name)>|<norm(location)>`. */
export function nameKey(p: { name: string; location?: string | null }): string {
  return `name:${normKey(p.name)}|${normKey(p.location)}`;
}

/**
 * Prospect key: a website key (D045: `host:` for an ordinary host, `page:` for a shared host with a path) when the
 * website gives one; else `name:<norm(name)>|<norm(location)>`. A website that does not parse falls back to the name
 * key (it is never stored, spec-R093). This is the *preferred* key; when it collides with an organisation of another
 * name, `resolveProspectKey` stores the prospect under its name key instead (D045 b).
 */
export function prospectDedupeKey(p: { website?: string | null; name: string; location?: string | null }): string {
  return websiteKey(p.website) ?? nameKey(p);
}

/** True for keys derived from a website (`host:` / `page:`), whose collisions are name-gated (D045 b). */
export function isWebsiteKey(key: string): boolean {
  return key.startsWith("host:") || key.startsWith("page:");
}

/**
 * Name gate of D045 (b): the normalised names (NFKC, lower-case, punctuation → space) are equal, or the tokens of one
 * are a leading run of the tokens of the other ("First Baptist" ~ "First Baptist Church"). Empty names never match.
 */
export function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = normKey(a).split(" ").filter(Boolean);
  const tb = normKey(b).split(" ").filter(Boolean);
  if (ta.length === 0 || tb.length === 0) return false;
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return short.every((t, i) => long[i] === t);
}

/** An existing holder of a prospect dedupe key (the store's `findByDedupeKey`). */
export interface KeyHolder {
  id: number;
  name: string;
  deletedAt: string | null;
}

/**
 * Resolves the dedupe key a prospect is stored / looked up under (D045). The website key is used when it is free or
 * held by an organisation with a matching name; a website-key holder with another name is a different organisation
 * sharing the host, so the prospect falls back to its name key. `existing` is the holder that makes it a duplicate.
 */
export function resolveProspectKey(
  p: { website?: string | null; name: string; location?: string | null },
  find: (key: string) => KeyHolder | null,
): { key: string; existing: KeyHolder | null } {
  const wk = websiteKey(p.website);
  if (wk) {
    const hit = find(wk);
    if (!hit || namesMatch(hit.name, p.name)) return { key: wk, existing: hit };
  }
  const nk = nameKey(p);
  return { key: nk, existing: find(nk) };
}

/**
 * Within-run first-wins dedupe with the same key semantics as the store (spec-R062 + D045): returns, for each input
 * in order, the index of the earlier input it duplicates, or -1 when it is new.
 */
export function firstWinsDuplicates(
  items: readonly { website?: string | null; name: string; location?: string | null }[],
): number[] {
  const taken = new Map<string, number>();
  return items.map((it, i) => {
    const { key, existing } = resolveProspectKey(it, (k) => {
      const j = taken.get(k);
      if (j === undefined) return null;
      return { id: j, name: (items[j] as { name: string }).name, deletedAt: null };
    });
    if (existing) return existing.id;
    taken.set(key, i);
    return -1;
  });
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
 * Record merge keys across sources (spec-R204, §Record normalisation, D045): the website key (`host:<host>`, or
 * `page:<host>/<segment>` for a shared host) · `tel:<digits>` (≥ 10 digits) · `nz:<norm name>|<ZIP5>`. Returned in
 * that priority order; missing parts produce no key. Website-key collisions are name-gated by the grouping
 * (`groupByMergeKeys`).
 */
export function recordMergeKeys(r: {
  website?: string | null;
  phone?: string | null;
  name: string;
  postcode?: string | null;
}): string[] {
  const keys: string[] = [];
  const wk = websiteKey(r.website);
  if (wk) keys.push(wk);
  const digits = phoneDigits(r.phone);
  if (digits.length >= 10)
    keys.push(`tel:${digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits}`);
  const z = zip5(r.postcode);
  const n = normKey(r.name);
  if (z && n) keys.push(`nz:${n}|${z}`);
  return keys;
}
