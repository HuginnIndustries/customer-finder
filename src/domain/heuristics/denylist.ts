// Third-party denylist `denylist@2` (spec §Web heuristics; bundle §P-HEUR; M1.16, LG1; T-DOM-05).
// Part of spec-M09, built at MS2 because T-DOM-05 is in the MS2 exit gate (docs/BUILD-LOG.md MS2).

/** v1 list (`prospectEngine.ts:292-298`) + the `x.com`, `linkedin.com` delta. A data constant (spec-NG7). */
export const DENYLIST_V2: readonly string[] = [
  "spiritshop.com",
  "customink.com",
  "bsnsports.com",
  "varsitybrands.com",
  "facebook.com",
  "twitter.com",
  "instagram.com",
  "tiktok.com",
  "youtube.com",
  "yelp.com",
  "yellowpages.com",
  "mapquest.com",
  "tripadvisor.com",
  "niche.com",
  "greatschools.org",
  "usnews.com",
  "wikipedia.org",
  "maxpreps.com",
  "hudl.com",
  "teamsnap.com",
  "x.com",
  "linkedin.com",
];
export const DENYLIST_VERSION = "denylist@2";

/** Host equal to, or a dot-suffix of, an entry (never a substring match: `notfacebook.com` is allowed). */
export function isDenylistedHost(host: string, list: readonly string[] = DENYLIST_V2): boolean {
  let h = host.toLowerCase();
  if (h.endsWith(".")) h = h.slice(0, -1);
  return list.some((d) => h === d || h.endsWith(`.${d}`));
}
