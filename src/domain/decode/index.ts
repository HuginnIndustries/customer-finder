// spec-M11 domain/decode — decoder v2, per-item validators, LlmOutcome classifier; A01: suggest_types decoder
// (spec §Decoder v2, §LLM outcomes, §Prompt suggest_types@1 output contract; C02, M1.6, R-SEM-04, port-H8).
import { z } from "zod";
import { type OsmSelector, SUGGEST_OSM_KEYS } from "../catalogue/index.js";
import type {
  ContactProvenance,
  LlmCallResult,
  LlmConfigCause,
  LlmOutcome,
  LlmRaw,
  UnparseableReason,
} from "../model/index.js";
import { TYPE_ID_RE } from "../model/index.js";
import {
  codePointLength,
  collapseWhitespace,
  normaliseEmail,
  phoneAlphanumerics,
  phoneDigits,
  truncateCodePoints,
} from "../text/index.js";
import { parseHttpUrl } from "../url/index.js";

// ---------------------------------------------------------------- step 1–2: extract + parse

/**
 * Trim; if a fenced block appears anywhere take the first one's content; else the span from the first `{` or `[` to
 * the matching last `}` or `]`. Returns null when no JSON-looking span exists.
 */
export function extractJsonText(text: string): string | null {
  const t = text.trim();
  if (t === "") return null;
  const fence = /```[a-zA-Z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/.exec(t);
  if (fence) return (fence[1] as string).trim();
  const iObj = t.indexOf("{");
  const iArr = t.indexOf("[");
  if (iObj < 0 && iArr < 0) return null;
  const startsObj = iObj >= 0 && (iArr < 0 || iObj < iArr);
  const start = startsObj ? iObj : iArr;
  const end = t.lastIndexOf(startsObj ? "}" : "]");
  if (end <= start) return null;
  return t.slice(start, end + 1);
}

type Parsed = { ok: true; value: unknown } | { ok: false };
export function parseJsonLoose(text: string): Parsed {
  const span = extractJsonText(text);
  if (span === null) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(span) };
  } catch {
    return { ok: false };
  }
}

// ---------------------------------------------------------------- step 5: outcome classification

export const CONFIG_CAUSE_TEXT: Readonly<Record<LlmConfigCause, string>> = {
  no_provider: "no AI provider is configured",
  missing_api_key: "missing API key",
  unknown_model: "the model is not known for this provider",
  invalid_base_url: "the base URL is not a valid http(s) URL",
  unsupported_provider:
    "this provider cannot be used directly in this build (its SDK refuses the app's redirect-safe connection); use it through OpenRouter or an OpenAI-compatible endpoint",
};

/** Pre-decode classification of a call result (§LLM outcomes rows 1–3 and the unexpected stops). */
function preClassify(call: LlmCallResult, provider: string, aborted: boolean): LlmOutcome<never> | LlmRaw {
  if (call.kind === "config_error") {
    const o: LlmOutcome<never> = { kind: "config_error", cause: call.cause };
    if (call.provider !== undefined) o.provider = call.provider;
    return o;
  }
  const raw = call.raw;
  if (aborted || raw.stopReason === "aborted") return { kind: "cancelled" };
  if (raw.stopReason === "error") {
    const o: LlmOutcome<never> = { kind: "provider_error", provider, message: raw.errorMessage ?? "request failed" };
    if (raw.status !== undefined) o.status = raw.status;
    return o;
  }
  if (raw.stopReason === "toolUse" || raw.stopReason === "pending" || raw.stopReason === "deferred") {
    return { kind: "provider_error", provider, message: `unexpected_stop:${raw.stopReason}` };
  }
  return raw;
}

export interface ItemResult<T> {
  ok: T | null;
}

/**
 * Generic decoder: pre-classification, JSON extraction, root schema (via `root`), items validated one by one (via
 * `item`; `null` = invalid, counted), then §LLM outcomes: zero items → `empty`; all invalid → `all_items_invalid`.
 */
export function decodeWith<T>(
  call: LlmCallResult,
  opts: {
    provider: string;
    aborted?: boolean;
    root: (v: unknown) => unknown[] | null;
    item: (v: unknown) => T | null;
  },
): LlmOutcome<T> {
  const pre = preClassify(call, opts.provider, opts.aborted ?? false);
  if (!("stopReason" in pre)) return pre;
  const raw = pre;
  const truncated = raw.stopReason === "length";
  const fail = (reason: UnparseableReason): LlmOutcome<T> => ({
    kind: "unparseable",
    reason: truncated ? "truncated" : reason,
  });
  if (raw.text.trim() === "") return fail("empty");
  const parsed = parseJsonLoose(raw.text);
  if (!parsed.ok) return fail("json");
  const items = opts.root(parsed.value);
  if (items === null) return fail("root");
  if (items.length === 0) return { kind: "empty", rejected: 0 };
  const ok: T[] = [];
  let rejected = 0;
  for (const it of items) {
    const v = opts.item(it);
    if (v === null) rejected++;
    else ok.push(v);
  }
  if (ok.length === 0) return { kind: "unparseable", reason: "all_items_invalid" };
  return { kind: "ok", items: ok, rejected };
}

/** User-visible text of an outcome (spec §LLM outcomes); `noun` = "prospects" | "contacts" | "new types". */
export function outcomeMessage(
  o: LlmOutcome<unknown>,
  noun: "prospects" | "contacts" | "new types" = "prospects",
): string {
  switch (o.kind) {
    case "config_error":
      // T-SET-08: "AI provider not ready: missing API key for <provider>" — identical in Test Connection and features.
      return o.cause === "missing_api_key" && o.provider
        ? `AI provider not ready: missing API key for ${o.provider}`
        : `AI provider not ready: ${CONFIG_CAUSE_TEXT[o.cause]}`;
    case "provider_error":
      return `AI provider error (${o.provider}): ${o.message}`;
    case "cancelled":
      return "Cancelled";
    case "unparseable":
      if (o.reason === "truncated") return "The AI response was cut off — raise the output-token limit in Settings";
      if (o.reason === "empty") return "The AI returned an empty response";
      if (o.reason === "all_items_invalid") return "The AI response contained no valid items";
      return "The AI response could not be read";
    case "empty":
      return noun === "new types" ? "No new types suggested" : `No ${noun} found`;
    case "ok":
      return `${o.items.length} saved, ${o.rejected} skipped (invalid)`;
  }
}

// ---------------------------------------------------------------- shared field helpers

const str = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
};

/** Host value of an http(s) URL (lower-case, trailing dot removed) for sourced-host comparison. */
export function sourcedHost(url: string): string | null {
  const r = parseHttpUrl(url);
  return r.ok ? r.url.host.value : null;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
export function isRealIsoDate(s: string): boolean {
  const m = ISO_DATE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

// ---------------------------------------------------------------- discovery@2

export interface DiscoveredProspect {
  name: string;
  type: string;
  location: string | null;
  description: string | null;
  event_name: string | null;
  event_date: string | null;
  event_date_text: string | null;
  website: string | null;
  source_ids: string[];
}

export interface DiscoveryDecodeContext {
  provider: string;
  aborted?: boolean;
  /** Ids offered to the model (enabled types + `other`); any other value maps to `other` (spec-R034). */
  typeIds: ReadonlySet<string>;
  /** Hosts of this run's search-result URLs (R-SEM-04). */
  sourcedHosts: ReadonlySet<string>;
  /** `R1..Rn` of this run. */
  resultIds: ReadonlySet<string>;
  mode: "web" | "ai_knowledge";
}

export function discoveryRoot(v: unknown): unknown[] | null {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object" && Array.isArray((v as { prospects?: unknown }).prospects)) {
    return (v as { prospects: unknown[] }).prospects;
  }
  return null;
}

export function validateProspectItem(v: unknown, ctx: DiscoveryDecodeContext): DiscoveredProspect | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const name = str(o.name);
  if (!name) return null;
  const rawType = str(o.type);
  const type = rawType && ctx.typeIds.has(rawType) ? rawType : "other";
  let eventDate = str(o.event_date);
  let eventDateText = str(o.event_date_text);
  if (eventDate && !isRealIsoDate(eventDate)) {
    eventDateText = eventDateText ?? eventDate;
    eventDate = null;
  }
  let website: string | null = null;
  const w = str(o.website);
  if (w && ctx.mode === "web") {
    const r = parseHttpUrl(w);
    if (r.ok && ctx.sourcedHosts.has(r.url.host.value)) website = r.url.href;
  }
  const ids =
    ctx.mode === "web" && Array.isArray(o.source_ids)
      ? [
          ...new Set(
            o.source_ids
              .filter((x): x is string => typeof x === "string" && ctx.resultIds.has(x.trim()))
              .map((x) => x.trim()),
          ),
        ]
      : [];
  return {
    name,
    type,
    location: str(o.location),
    description: str(o.description),
    event_name: str(o.event_name),
    event_date: eventDate,
    event_date_text: eventDateText,
    website,
    source_ids: ids,
  };
}

export function decodeDiscovery(call: LlmCallResult, ctx: DiscoveryDecodeContext): LlmOutcome<DiscoveredProspect> {
  return decodeWith(call, {
    provider: ctx.provider,
    aborted: ctx.aborted ?? false,
    root: discoveryRoot,
    item: (it) => validateProspectItem(it, ctx),
  });
}

// ---------------------------------------------------------------- contact@2

export interface DecodedContact {
  name: string;
  title: string | null;
  email: string | null;
  phone: string | null;
  source_url: string | null;
  provenance: ContactProvenance;
  verified: 0 | 1;
}
export interface DecodedGeneral {
  email: string | null;
  phone: string | null;
  address: string | null;
}

export interface ContactDecodeContext {
  provider: string;
  aborted?: boolean;
  provenance: "website" | "search";
  /** URLs of the supplied pages / results; `source_url` is kept only when it equals one of them. */
  suppliedUrls: ReadonlySet<string>;
  /** The supplied content (page texts / result snippets) used for the verbatim check. */
  content: string;
}

/** Digit strings of phone-like tokens in a text (for the verbatim phone check). */
export function phoneTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\+?\d[\d\s().\-\u2010-\u2015]{5,}\d/g)) {
    const d = phoneDigits(m[0]);
    if (d.length >= 7) {
      out.add(d);
      if (d.length === 11 && d.startsWith("1")) out.add(d.slice(1));
    }
  }
  return out;
}

/** The longest letters-and-digits form of a phone whose letters are looked up (no phone number is longer). */
const PHONE_LETTERS_MAX = 40;

/**
 * PR #3 final review R3-1 (the A05 R5 / Q2-1 rule — a vanity number's letters are part of it): whether a phone that
 * carries letters (`1-620-555-FLOW`, an extension, a label) occurs in `content` with those letters — its letters and
 * digits in order, case-folded, separated by formatting only (no letter or digit in between) and not inside a longer
 * word or number; a leading `1` (the country code) may be absent there, as in the digit rule. A phone without letters
 * passes (the digit rule alone decides). Without it, the digits `1620555` of `1-620-555-GROW` verify it against a page
 * that shows `1-620-555-FLOW`.
 */
function phoneLettersOccur(phone: string, content: string): boolean {
  const alnum = phoneAlphanumerics(phone);
  if (!/\p{L}/u.test(alnum)) return true;
  if (alnum.length > PHONE_LETTERS_MAX) return false;
  const sep = "[^\\p{L}\\p{N}]*";
  // only letters and digits: nothing in them is a regular-expression metacharacter
  const [first, ...rest] = [...alnum];
  const body = first === "1" ? `(?:1${sep})?${rest.join(sep)}` : [first, ...rest].join(sep);
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu").test(content);
}

/**
 * `verified` iff the lower-cased email or the phone digits (≥ 7) occur verbatim in the supplied content — a phone with
 * letters only when its letters occur there too (PR #3 final review R3-1, {@link phoneLettersOccur}).
 */
export function isVerified(
  c: { email: string | null; phone: string | null },
  content: string,
  tokens = phoneTokens(content),
): boolean {
  if (c.email && content.toLowerCase().includes(c.email.toLowerCase())) return true;
  if (c.phone) {
    let d = phoneDigits(c.phone);
    if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
    if (d.length >= 7 && tokens.has(d) && phoneLettersOccur(c.phone, content)) return true;
  }
  return false;
}

export function decodeContacts(
  call: LlmCallResult,
  ctx: ContactDecodeContext,
): LlmOutcome<DecodedContact> & { general?: DecodedGeneral | null } {
  let general: DecodedGeneral | null = null;
  const tokens = phoneTokens(ctx.content);
  const out = decodeWith<DecodedContact>(call, {
    provider: ctx.provider,
    aborted: ctx.aborted ?? false,
    root: (v) => {
      if (Array.isArray(v)) return v;
      if (v && typeof v === "object" && Array.isArray((v as { contacts?: unknown }).contacts)) {
        const g = (v as { general?: unknown }).general;
        if (g && typeof g === "object" && !Array.isArray(g)) {
          const go = g as Record<string, unknown>;
          general = { email: normaliseEmail(str(go.email)), phone: str(go.phone), address: str(go.address) };
        }
        return (v as { contacts: unknown[] }).contacts;
      }
      return null;
    },
    item: (it) => {
      if (!it || typeof it !== "object" || Array.isArray(it)) return null;
      const o = it as Record<string, unknown>;
      const name = str(o.name);
      if (!name) return null;
      const email = normaliseEmail(str(o.email));
      const phone = str(o.phone);
      const src = str(o.source_url);
      return {
        name: collapseWhitespace(name),
        title: str(o.title),
        email,
        phone,
        source_url: src && ctx.suppliedUrls.has(src) ? src : null,
        provenance: ctx.provenance,
        verified: isVerified({ email, phone }, ctx.content, tokens) ? 1 : 0,
      };
    },
  });
  return { ...out, general };
}

// ---------------------------------------------------------------- outreach@2

export interface DecodedDraft {
  subject: string;
  body: string;
}

/** `{subject, body}` both non-empty; anything else is `unparseable` — no fallback subject, no draft (D-P3.5). */
export function decodeOutreach(
  call: LlmCallResult,
  opts: { provider: string; aborted?: boolean },
): LlmOutcome<DecodedDraft> {
  return decodeWith<DecodedDraft>(call, {
    provider: opts.provider,
    aborted: opts.aborted ?? false,
    root: (v) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) return null;
      const o = v as Record<string, unknown>;
      const subject = str(o.subject);
      const body = typeof o.body === "string" && o.body.trim() !== "" ? o.body.trim() : null;
      return subject && body ? [{ subject, body }] : null;
    },
    item: (it) => it as DecodedDraft,
  });
}

// ---------------------------------------------------------------- suggest_types@1 (A01)

export type Suggestion =
  | { action: "enable_existing"; type_id: string; rationale: string | null; web_queries: string[] }
  | {
      action: "new_type";
      type_id: string;
      label: string;
      plural_label: string;
      rationale: string | null;
      web_queries: string[];
      osm_tags: OsmSelector[];
    };

export interface SuggestStats {
  rejectedItems: number;
  droppedQueries: number;
  droppedTags: number;
  overLimit: number;
  duplicates: number;
}

const OSM_TAG_RE = /^([a-z_:]+)=([a-z0-9_;:-]+)$/;
const labelSchema = z.string().trim().min(1).max(60);

function cleanQueries(v: unknown, stats: SuggestStats): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const q of v) {
    const t = typeof q === "string" ? q.trim() : "";
    const ok = t !== "" && codePointLength(t) <= 200 && !t.includes("{{") && !/[\r\n\u2028\u2029]/.test(t);
    if (!ok || out.length >= 4) {
      stats.droppedQueries++;
      continue;
    }
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

function cleanTags(v: unknown, stats: SuggestStats): OsmSelector[] {
  if (!Array.isArray(v)) return [];
  const out: OsmSelector[] = [];
  for (const t of v) {
    const m = typeof t === "string" ? OSM_TAG_RE.exec(t.trim()) : null;
    const key = m?.[1];
    const value = m?.[2];
    if (!m || !key || !value || !(SUGGEST_OSM_KEYS as readonly string[]).includes(key) || out.length >= 4) {
      stats.droppedTags++;
      continue;
    }
    if (!out.some((s) => s.key === key && s.values[0] === value)) out.push({ key, values: [value] });
  }
  return out;
}

/**
 * Decoder `suggest_types` (spec §Prompt suggest_types@1): root `{suggestions}` or a bare array; items one by one;
 * existing id → `enable_existing`; new id → `new_type` (label 1–60, plural default label + "s", rationale ≤ 300);
 * queries 1–200 code points without `{{` or line breaks, de-duplicated, ≤ 4; OSM tags `key=value` with an allow-listed
 * key, ≤ 4, converted to selectors; unknown fields (incl. dataset codes) ignored; duplicates by id merged (first
 * wins); at most 8 items.
 */
export function decodeSuggestTypes(
  call: LlmCallResult,
  ctx: { provider: string; aborted?: boolean; existingTypeIds: ReadonlySet<string> },
): LlmOutcome<Suggestion> & { stats?: SuggestStats } {
  const stats: SuggestStats = { rejectedItems: 0, droppedQueries: 0, droppedTags: 0, overLimit: 0, duplicates: 0 };
  const seen = new Set<string>();
  let kept = 0;
  const out = decodeWith<Suggestion | "skip">(call, {
    provider: ctx.provider,
    aborted: ctx.aborted ?? false,
    root: (v) => {
      if (Array.isArray(v)) return v;
      if (v && typeof v === "object" && Array.isArray((v as { suggestions?: unknown }).suggestions)) {
        return (v as { suggestions: unknown[] }).suggestions;
      }
      return null;
    },
    item: (it) => {
      if (!it || typeof it !== "object" || Array.isArray(it)) return null;
      const o = it as Record<string, unknown>;
      const id = typeof o.type_id === "string" ? o.type_id.trim() : "";
      if (!TYPE_ID_RE.test(id)) return null;
      if (seen.has(id)) {
        stats.duplicates++;
        return "skip";
      }
      seen.add(id);
      if (kept >= 8) {
        stats.overLimit++;
        return "skip";
      }
      const rationaleRaw = str(o.rationale);
      const rationale = rationaleRaw ? truncateCodePoints(collapseWhitespace(rationaleRaw), 300) : null;
      const web_queries = cleanQueries(o.web_queries, stats);
      if (ctx.existingTypeIds.has(id)) {
        kept++;
        return { action: "enable_existing", type_id: id, rationale, web_queries };
      }
      const label = labelSchema.safeParse(o.label);
      if (!label.success) return null;
      const plural = labelSchema.safeParse(o.plural_label);
      const pluralLabel = plural.success ? plural.data : truncateCodePoints(`${label.data}s`, 60);
      kept++;
      return {
        action: "new_type",
        type_id: id,
        label: label.data,
        plural_label: pluralLabel,
        rationale,
        web_queries,
        osm_tags: cleanTags(o.osm_tags, stats),
      };
    },
  });
  if (out.kind === "ok") {
    const items = out.items.filter((x): x is Suggestion => x !== "skip");
    stats.rejectedItems = out.rejected;
    if (items.length === 0) return { kind: "empty", rejected: out.rejected, stats };
    return { kind: "ok", items, rejected: out.rejected, stats };
  }
  if (out.kind === "unparseable" && out.reason === "all_items_invalid") return { ...out, stats };
  return out as LlmOutcome<Suggestion>;
}
