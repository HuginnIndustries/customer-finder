// spec-M10 domain/prompts — template engine (`{{slot}}`, single pass, fail closed), BusinessProfile → slots
// derivation, shipped `@2` templates and A01 `suggest_types@1`, user-message builders with untrusted-block escaping,
// prompt registry + changelog ids (spec §Prompt templates, §Prompt suggest_types@1; C04, R-SEM-04, H13; D025).
import { collapseWhitespace, escapeBlockAttr, escapeBlockText, truncateCodePoints } from "../text/index.js";
import { CONTACT_V2, DISCOVERY_AI_KNOWLEDGE_V2, DISCOVERY_V2, OUTREACH_V2, SUGGEST_TYPES_V1 } from "./templates.js";

export { CONTACT_V2, DISCOVERY_AI_KNOWLEDGE_V2, DISCOVERY_V2, OUTREACH_V2, SUGGEST_TYPES_V1 };

// ---------------------------------------------------------------- engine

export class TemplateError extends Error {
  override name = "TemplateError";
}

const SLOT_RE = /\{\{([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)\}\}/g;

/**
 * Renders `{{slot}}` placeholders in one pass: values are never re-expanded; a missing slot throws (fail closed); a
 * template residue `{{` (malformed placeholder) throws. Slot values cannot introduce `{{` either — a `{{` inside a
 * value is neutralised to `{ {` — so no `{{` remains after rendering. A literal `}}` in a template is legal.
 */
export function renderTemplate(template: string, slots: Readonly<Record<string, string>>): string {
  let out = "";
  let last = 0;
  for (const m of template.matchAll(SLOT_RE)) {
    const name = m[1] as string;
    const literal = template.slice(last, m.index);
    if (literal.includes("{{"))
      throw new TemplateError(
        `malformed placeholder near "${literal.slice(literal.indexOf("{{"), literal.indexOf("{{") + 20)}"`,
      );
    out += literal;
    const value = slots[name];
    if (value === undefined) throw new TemplateError(`missing slot {{${name}}}`);
    out += value.replace(/\{\{/g, "{ {");
    last = (m.index ?? 0) + m[0].length;
  }
  const tail = template.slice(last);
  if (tail.includes("{{")) throw new TemplateError("malformed placeholder in template tail");
  out += tail;
  if (out.includes("{{")) throw new TemplateError("unrendered {{ after render");
  return out;
}

// ---------------------------------------------------------------- business profile → slots (AUD:G, D025)

export interface BusinessProfile {
  name: string;
  email: string;
  phone: string;
  kind: string;
  offering: string;
  offeringExamples: readonly string[];
  idealCustomers: string;
  buyerRoles: readonly string[];
  buyerScope: string;
  contactQueryHint: string;
  tone: string;
  region: string;
  outreachMaxWords: number;
}

export const DEFAULT_PROFILE: BusinessProfile = {
  name: "",
  email: "",
  phone: "",
  kind: "",
  offering: "",
  offeringExamples: [],
  idealCustomers: "",
  buyerRoles: [],
  buyerScope: "",
  contactQueryHint: "",
  tone: "friendly but professional",
  region: "",
  outreachMaxWords: 200,
};

export const PROFILE_VALUE_MAX = 200;
export const PROFILE_LIST_MAX = 12;
export const DEFAULT_TONE = "friendly but professional";
export const THIRD_PARTY_EXAMPLES = "online marketplaces, directories, review sites, etc.";
export const DEFAULT_BUYER_ROLES = [
  "Owners, managers and other purchasing decision-makers",
  "Office managers and administrators",
] as const;
export const PROFILE_REQUIRED_MESSAGE = "Describe your business in Settings → Business profile first";

/** Profile value hygiene (spec-R031): trimmed, internal newlines collapsed to spaces, ≤ 200 code points. */
export function cleanValue(v: string | null | undefined): string {
  return truncateCodePoints(collapseWhitespace(v ?? ""), PROFILE_VALUE_MAX).trim();
}

/** Lists: each item cleaned, empty items dropped, ≤ 12 items. */
export function cleanList(v: readonly string[] | null | undefined): string[] {
  return (v ?? [])
    .map(cleanValue)
    .filter((x) => x !== "")
    .slice(0, PROFILE_LIST_MAX);
}

/** True when the profile carries what every LLM use case needs (spec-R030). */
export function profileReady(p: Pick<BusinessProfile, "kind" | "offering">): boolean {
  return cleanValue(p.kind) !== "" && cleanValue(p.offering) !== "";
}

/** `a`; `a and b`; `a, b, and c` (serial comma). */
export function serialList(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] as string;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** `Business info for signature:\n` + present lines + `\n\n`; empty when name, email and phone are all empty. */
export function signatureBlock(p: Pick<BusinessProfile, "name" | "email" | "phone">): string {
  const lines: string[] = [];
  const name = cleanValue(p.name);
  const email = cleanValue(p.email);
  const phone = cleanValue(p.phone);
  if (name) lines.push(`Business: ${name}`);
  if (email) lines.push(`Email: ${email}`);
  if (phone) lines.push(`Phone: ${phone}`);
  return lines.length === 0 ? "" : `Business info for signature:\n${lines.join("\n")}\n\n`;
}

export interface CatalogueTypeRef {
  id: string;
  label: string;
  pluralLabel: string;
  sortOrder: number;
  enabled: boolean;
}

const sorted = <T extends CatalogueTypeRef>(c: readonly T[]) => [...c].sort((a, b) => a.sortOrder - b.sortOrder);

/** Enabled type ids in sort order, `"other"` last, each double-quoted, joined `", "` (spec-R034; T-PRM-13). */
export function quotedTypeList(catalogue: readonly CatalogueTypeRef[]): string {
  const ids = sorted(catalogue)
    .filter((t) => t.enabled && t.id !== "other")
    .map((t) => t.id);
  return [...ids, "other"].map((id) => `"${id}"`).join(", ");
}

/** Plural labels of the selected types (none selected → every enabled type except `other`), joined `", "`. */
export function typesFocusList(catalogue: readonly CatalogueTypeRef[], selected?: readonly string[]): string {
  const enabled = sorted(catalogue).filter((t) => t.enabled);
  const chosen =
    selected && selected.length > 0
      ? enabled.filter((t) => selected.includes(t.id))
      : enabled.filter((t) => t.id !== "other");
  return chosen.map((t) => cleanValue(t.pluralLabel)).join(", ");
}

/** `- <id>: <label> (enabled|disabled)` per type except `other`, sort order (suggest_types@1). */
export function catalogueTypeLines(catalogue: readonly CatalogueTypeRef[]): string {
  return sorted(catalogue)
    .filter((t) => t.id !== "other")
    .map((t) => `- ${t.id}: ${cleanValue(t.label)} (${t.enabled ? "enabled" : "disabled"})`)
    .join("\n");
}

export const SUGGEST_MAX_ITEMS = 8;
export const SUGGEST_OSM_ALLOWED_KEYS =
  "amenity, shop, office, craft, healthcare, club, leisure, tourism, sport, man_made";

/**
 * `deriveSlots(profile, catalogue)` (spec §Prompt templates slot table). `location` is the run's location_query,
 * escaped; `types.focus_list` follows `selected`.
 */
export function deriveSlots(
  profile: BusinessProfile,
  catalogue: readonly CatalogueTypeRef[],
  opts: { location?: string; selected?: readonly string[] } = {},
): Record<string, string> {
  const kind = cleanValue(profile.kind);
  const offering = cleanValue(profile.offering);
  const examples = cleanList(profile.offeringExamples);
  const roles = cleanList(profile.buyerRoles);
  const ideal = cleanValue(profile.idealCustomers);
  const scope = cleanValue(profile.buyerScope);
  const tone = cleanValue(profile.tone) || DEFAULT_TONE;
  const maxWords = Number.isInteger(profile.outreachMaxWords)
    ? Math.min(500, Math.max(50, profile.outreachMaxWords))
    : DEFAULT_PROFILE.outreachMaxWords;
  return {
    "business.kind_phrase": kind,
    "business.offering_phrase": offering,
    "business.offering_short": offering,
    "business.offering_need_phrase": offering,
    "business.offering_examples": examples.length > 0 ? `${examples.join(", ")}, etc.` : offering,
    "business.offering_list": examples.length > 0 ? serialList(examples) : offering,
    "business.third_party_examples": THIRD_PARTY_EXAMPLES,
    "business.customer_noun": ideal || `customers for ${offering}`,
    "business.buyer_scope": scope || `purchases of ${offering}`,
    "business.buyer_roles": (roles.length > 0 ? roles : DEFAULT_BUYER_ROLES).map((r) => `- ${r}`).join("\n"),
    "business.self_noun": cleanValue(profile.name) || "The business",
    "outreach.tone": tone,
    "outreach.max_words": String(maxWords),
    "org_types.quoted_list": quotedTypeList(catalogue),
    "types.focus_list": typesFocusList(catalogue, opts.selected),
    location: escapeBlockText(cleanValue(opts.location)),
    "signature.block": signatureBlock(profile),
    "catalogue.type_lines": catalogueTypeLines(catalogue),
    "suggest.max_items": String(SUGGEST_MAX_ITEMS),
    "osm.allowed_keys": SUGGEST_OSM_ALLOWED_KEYS,
  };
}

// ---------------------------------------------------------------- registry (prompt ids, delta ids; T-PRM-12)

export type PromptId = "discovery@2" | "discovery_ai_knowledge@2" | "contact@2" | "outreach@2" | "suggest_types@1";
export interface PromptEntry {
  id: PromptId;
  template: string;
  /** Delta ids of §Delta registry v1 → v2 that shaped this prompt. */
  deltas: readonly string[];
  /** Number of hunks of the v1 → @2 line diff (diff-visible deltas). */
  diffHunks: number;
}
export const PROMPTS: Readonly<Record<PromptId, PromptEntry>> = {
  "discovery@2": {
    id: "discovery@2",
    template: DISCOVERY_V2,
    deltas: ["D-P1.1", "D-P1.2", "D-P1.3", "D-P1.4", "D-P1.5", "D-P1.6", "D-P1.7", "D-P1.9", "D-P1.10"],
    diffHunks: 6,
  },
  "discovery_ai_knowledge@2": {
    id: "discovery_ai_knowledge@2",
    template: DISCOVERY_AI_KNOWLEDGE_V2,
    deltas: ["D-P1.8"],
    diffHunks: 1,
  },
  "contact@2": {
    id: "contact@2",
    template: CONTACT_V2,
    deltas: ["D-P2.1", "D-P2.2", "D-P2.3", "D-P2.4", "D-P2.5", "D-P2.6", "D-P2.7", "D-P2.8"],
    diffHunks: 5,
  },
  "outreach@2": {
    id: "outreach@2",
    template: OUTREACH_V2,
    deltas: ["D-P3.1", "D-P3.2", "D-P3.3", "D-P3.4", "D-P3.5", "D-P3.6"],
    diffHunks: 2,
  },
  "suggest_types@1": { id: "suggest_types@1", template: SUGGEST_TYPES_V1, deltas: [], diffHunks: 0 },
};

export interface RenderedPrompt {
  promptId: PromptId;
  system: string;
  user: string;
}

// ---------------------------------------------------------------- user messages (untrusted blocks)

export interface PromptSearchResult {
  id: string;
  kind: string;
  provider: string;
  query: string;
  title: string;
  snippet: string;
  url: string | null;
}

/** One `<search_result>` block: attributes escaped with `&quot;`, title ≤ 200 and snippet ≤ 500 code points. */
export function searchResultBlock(r: PromptSearchResult): string {
  return [
    `<search_result id="${escapeBlockAttr(r.id)}" kind="${escapeBlockAttr(r.kind)}" provider="${escapeBlockAttr(r.provider)}" query="${escapeBlockAttr(r.query)}">`,
    `Title: ${escapeBlockText(truncateCodePoints(collapseWhitespace(r.title), 200))}`,
    `Snippet: ${escapeBlockText(truncateCodePoints(collapseWhitespace(r.snippet), 500))}`,
    `URL: ${r.url ? escapeBlockText(r.url) : "(none)"}`,
    "</search_result>",
  ].join("\n");
}

export function discoveryPrompt(
  slots: Readonly<Record<string, string>>,
  results: readonly PromptSearchResult[],
): RenderedPrompt {
  return {
    promptId: "discovery@2",
    system: renderTemplate(DISCOVERY_V2, slots),
    user: `Location: ${slots.location ?? ""}\n\nSearch Results:\n${results.map(searchResultBlock).join("\n")}`,
  };
}

/** AI-knowledge mode: the discovery@2 system prompt + `Location: …\n\nSearch Results:\n` + discovery_ai_knowledge@2. */
export function aiKnowledgePrompt(
  slots: Readonly<Record<string, string>>,
): RenderedPrompt & { userPromptId: PromptId } {
  return {
    promptId: "discovery@2",
    userPromptId: "discovery_ai_knowledge@2",
    system: renderTemplate(DISCOVERY_V2, slots),
    user: `Location: ${slots.location ?? ""}\n\nSearch Results:\n${renderTemplate(DISCOVERY_AI_KNOWLEDGE_V2, slots)}`,
  };
}

export interface PromptPage {
  finalUrl: string;
  text: string;
}
export const CONTACT_CONTEXT_MAX = 60_000;

/**
 * contact@2 user message: escaped header values, then `WEBSITE CONTENT:` + `<page url>` blocks (homepage first, each
 * ≤ `perPageChars`, total ≤ 60 000 code points) or `SEARCH RESULTS:` + `<search_result>` blocks.
 */
export function contactPrompt(
  slots: Readonly<Record<string, string>>,
  org: { name: string; location?: string | null; website?: string | null },
  context: { pages: readonly PromptPage[]; perPageChars?: number } | { results: readonly PromptSearchResult[] },
): RenderedPrompt {
  let header = `Organization: ${escapeBlockText(collapseWhitespace(org.name))}`;
  if (org.location) header += `\nLocation: ${escapeBlockText(collapseWhitespace(org.location))}`;
  if (org.website) header += `\nWebsite: ${escapeBlockText(org.website)}`;
  let body: string;
  if ("pages" in context) {
    const per = context.perPageChars ?? 10_000;
    let budget = CONTACT_CONTEXT_MAX;
    const blocks: string[] = [];
    for (const p of context.pages) {
      if (budget <= 0) break;
      const text = truncateCodePoints(p.text, Math.min(per, budget));
      budget -= Array.from(text).length;
      blocks.push(`<page url="${escapeBlockAttr(p.finalUrl)}">\n${escapeBlockText(text)}\n</page>`);
    }
    body = `WEBSITE CONTENT:\n${blocks.join("\n\n")}`;
  } else {
    body = `SEARCH RESULTS:\n${context.results.map(searchResultBlock).join("\n")}`;
  }
  return { promptId: "contact@2", system: renderTemplate(CONTACT_V2, slots), user: `${header}\n\n${body}` };
}

export interface OutreachProspect {
  name: string;
  type?: string | null;
  description?: string | null;
  eventName?: string | null;
  eventDate?: string | null;
  eventDateText?: string | null;
  contactName?: string | null;
  contactTitle?: string | null;
}

/** outreach@2 user message: `<prospect>` + present lines (escaped) + `</prospect>`; the contact email is not sent. */
export function outreachPrompt(slots: Readonly<Record<string, string>>, p: OutreachProspect): RenderedPrompt {
  const lines: string[] = [];
  const add = (label: string, v: string | null | undefined) => {
    const c = v ? collapseWhitespace(v) : "";
    if (c) lines.push(`${label}: ${escapeBlockText(c)}`);
  };
  add("Organization", p.name);
  add("Type", p.type);
  add("Description", p.description);
  add("Upcoming Event", p.eventName);
  add("Event Date", p.eventDate ?? p.eventDateText);
  add("Contact", p.contactName);
  add("Contact Title", p.contactTitle);
  return {
    promptId: "outreach@2",
    system: renderTemplate(OUTREACH_V2, slots),
    user: `<prospect>\n${lines.join("\n")}\n</prospect>`,
  };
}

/** suggest_types@1 user message: profile values only inside the escaped `<business_profile>` block (spec-R219). The
 * template itself names `business.kind_phrase` / `business.offering_phrase` in the system prompt, so those two
 * profile-derived slots are block-escaped here as well (docs/BUILD-LOG.md MS4). */
export function suggestTypesPrompt(slots: Readonly<Record<string, string>>, profile: BusinessProfile): RenderedPrompt {
  const systemSlots: Record<string, string> = {
    ...slots,
    "business.kind_phrase": escapeBlockText(slots["business.kind_phrase"] ?? ""),
    "business.offering_phrase": escapeBlockText(slots["business.offering_phrase"] ?? ""),
  };
  const lines: string[] = [];
  const add = (label: string, v: string) => {
    if (v) lines.push(`${label}: ${escapeBlockText(v)}`);
  };
  add("Kind", cleanValue(profile.kind));
  add("Offering", cleanValue(profile.offering));
  add("Examples", cleanList(profile.offeringExamples).join(", "));
  add("Ideal customers", cleanValue(profile.idealCustomers));
  add("Buyer roles", cleanList(profile.buyerRoles).join("; "));
  add("Region", cleanValue(profile.region));
  return {
    promptId: "suggest_types@1",
    system: renderTemplate(SUGGEST_TYPES_V1, systemSlots),
    user: `<business_profile>\n${lines.join("\n")}\n</business_profile>`,
  };
}
