// spec-M09 domain/heuristics — official-site scorer, feed sniffer, contact-link extractor + path guesses, contact
// search queries (spec §Web heuristics; bundle §P-HEUR constants verbatim; M1.7, M1.8, M1.9, M1.15, H13).
import { parseHttpUrl, sameOrigin } from "../url/index.js";
import { isDenylistedHost } from "./denylist.js";

export { DENYLIST_V2, DENYLIST_VERSION, isDenylistedHost } from "./denylist.js";
export { type ExtractOptions, htmlToText, type PageLink, type PageText } from "./html.js";

// ---------------------------------------------------------------- query quoting (H13; T-DOM-15)

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** `"<name>"` with inner double quotes removed and whitespace collapsed. */
export function quoteForQuery(name: string): string {
  return `"${collapse(name.replace(/["\u201C\u201D]/g, " "))}"`;
}

/** Official-site query of spec-R061: `"<name>" <location_query> official website`. */
export function officialSiteQuery(name: string, locationQuery: string): string {
  return collapse(`${quoteForQuery(name)} ${locationQuery} official website`);
}

/**
 * Contact search queries (SM5): `"<org>" contact email phone` and `"<org>" <location> staff directory <hint>`, with
 * empty parts and double spaces collapsed.
 */
export function contactQueries(
  org: string,
  location: string | null | undefined,
  hint: string | null | undefined,
): [string, string] {
  const q = quoteForQuery(org);
  return [collapse(`${q} contact email phone`), collapse(`${q} ${location ?? ""} staff directory ${hint ?? ""}`)];
}

// ---------------------------------------------------------------- official-site scorer (prospectEngine.ts:309-345)

export function nameTokens(name: string): string[] {
  return [
    ...new Set(
      name
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length > 2),
    ),
  ];
}

/**
 * Score of one result for an organisation: `.edu` +10; `.org`/`.gov` +8; `.net` +3; +5 per name token (length > 2)
 * in the host; +3 if the title contains "official"; +2 per name token in the title. `null` when the URL does not
 * parse (each URL is parsed inside its own guard, M1.7).
 */
export function scoreResult(orgName: string, r: { title?: string | null; url: string | null }): number | null {
  if (!r.url) return null;
  let host: string;
  try {
    const p = parseHttpUrl(r.url);
    if (!p.ok || p.url.host.kind !== "domain") return null;
    host = p.url.host.value;
  } catch {
    return null;
  }
  let score = 0;
  if (host.endsWith(".edu")) score += 10;
  else if (host.endsWith(".org") || host.endsWith(".gov")) score += 8;
  else if (host.endsWith(".net")) score += 3;
  const tokens = nameTokens(orgName);
  for (const t of tokens) if (host.includes(t)) score += 5;
  const title = (r.title ?? "").toLowerCase();
  if (title.includes("official")) score += 3;
  for (const t of tokens) if (title.includes(t)) score += 2;
  return score;
}

export const OFFICIAL_SITE_THRESHOLD = 3;

/** Top-scored result whose score is > 3 and whose host is not denylisted, else null. */
export function pickOfficialSite(
  orgName: string,
  results: readonly { title?: string | null; url: string | null }[],
): { url: string; score: number } | null {
  let best: { url: string; score: number } | null = null;
  for (const r of results) {
    const score = scoreResult(orgName, r);
    if (score === null || !r.url) continue;
    const p = parseHttpUrl(r.url);
    if (!p.ok || isDenylistedHost(p.url.host.value)) continue;
    if (best === null || score > best.score) best = { url: p.url.href, score };
  }
  return best && best.score > OFFICIAL_SITE_THRESHOLD ? best : null;
}

// ---------------------------------------------------------------- feed sniff (M1.9, M1.15, ctr-A19)

export interface FeedCandidate {
  href: string;
  rel?: string | null;
  type?: string | null;
}

function pathSegments(url: URL): string[] {
  return url.pathname.toLowerCase().split("/").filter(Boolean);
}

/**
 * Feed sniff on the parser's link list: prefer calendar links (`.ics` path or `webcal:`), then RSS/Atom `<link
 * type="application/(rss|atom)+xml">`, then paths whose last segment is `feed`, `rss`, `rss.xml` or `feed.xml`
 * (`/feedback` never matches). Returns an absolute http(s) URL (`webcal:` stored as `https:`), never fetched.
 */
export function sniffFeed(baseUrl: string, links: readonly FeedCandidate[]): string | null {
  const resolved: { url: URL; c: FeedCandidate }[] = [];
  for (const c of links) {
    try {
      let href = c.href.trim();
      if (/^webcal:/i.test(href)) href = href.replace(/^webcal:/i, "https:");
      const url = new URL(href, baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (url.username || url.password) continue;
      url.hash = "";
      resolved.push({ url, c });
    } catch {}
  }
  const ics = resolved.find(
    ({ url, c }) => url.pathname.toLowerCase().endsWith(".ics") || /^webcal:/i.test(c.href.trim()),
  );
  if (ics) return ics.url.href;
  const typed = resolved.find(({ c }) => /^application\/(rss|atom)\+xml$/i.test((c.type ?? "").trim()));
  if (typed) return typed.url.href;
  const byPath = resolved.find(({ url }) => {
    const last = pathSegments(url).at(-1);
    return last === "feed" || last === "rss" || last === "rss.xml" || last === "feed.xml";
  });
  return byPath ? byPath.url.href : null;
}

/** Links of a markdown document (`[text](url)` and bare http(s) URLs), so feed sniffing works on markdown too. */
export function linksFromMarkdown(md: string): { href: string; text: string }[] {
  const out: { href: string; text: string }[] = [];
  for (const m of md.matchAll(/\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g))
    out.push({ text: m[1] ?? "", href: m[2] ?? "" });
  for (const m of md.matchAll(/(?<![(<])\b(https?:\/\/[^\s)<>\]]+|webcal:\/\/[^\s)<>\]]+)/g)) {
    if (!out.some((o) => o.href === m[1])) out.push({ text: "", href: m[1] ?? "" });
  }
  return out;
}

// ---------------------------------------------------------------- contact links (prospectEngine.ts:556-586; R-SEM-08)

export const CONTACT_PATHS = [
  "/contact",
  "/contact-us",
  "/contactus",
  "/team",
  "/staff",
  "/our-team",
  "/about",
  "/about-us",
  "/athletics",
  "/departments/athletics",
] as const;
export const CONTACT_LINK_PATTERN = /contact|staff|team|directory|about|leadership|people|meet-us|our-team/i;

const pathKey = (u: URL) => u.pathname.toLowerCase().replace(/\/+$/, "") || "/";

/**
 * Exact-origin links whose text or href matches the contact pattern, then the ten path guesses; fragments stripped,
 * de-duplicated by lower-cased path without trailing `/`, the homepage itself excluded, at most `max` URLs.
 */
export function contactPageUrls(
  homepage: string,
  links: readonly { href: string; text?: string | null }[],
  max: number,
): string[] {
  let base: URL;
  try {
    base = new URL(homepage);
  } catch {
    return [];
  }
  const seen = new Set<string>([pathKey(base)]);
  const out: string[] = [];
  const add = (u: URL) => {
    u.hash = "";
    const k = pathKey(u);
    if (seen.has(k) || out.length >= max) return;
    seen.add(k);
    out.push(u.href);
  };
  for (const l of links) {
    if (out.length >= max) break;
    const raw = l.href.trim();
    if (!(CONTACT_LINK_PATTERN.test(l.text ?? "") || CONTACT_LINK_PATTERN.test(raw))) continue;
    let u: URL;
    try {
      u = new URL(raw, base);
    } catch {
      continue;
    }
    if (!sameOrigin(base.href, u.href)) continue;
    add(u);
  }
  for (const p of CONTACT_PATHS) {
    if (out.length >= max) break;
    add(new URL(p, base));
  }
  return out;
}
