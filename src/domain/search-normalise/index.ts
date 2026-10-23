// spec-M08 domain/search-normalise — provider JSON → SearchResult[] / drift / error-envelope classification
// (spec §Search provider protocol; protocols P3.1 mapping verbatim; sem-5.10; M2.9; T-SRCH-04..07).
import { z } from "zod";
import type { SearchOutcome, SearchProviderId, SearchResult, SearchResultKind } from "../model/index.js";

export interface NormaliseContext {
  query: string;
  retrievedAt: string; // ISO-8601 UTC ms Z (from the Clock port)
  /** Cap on normalised results per query, counted across all sections (`search.maxNormalisedResultsPerQuery`). */
  cap: number;
  /** First result number for this call (`R<n>` ids are per run, in emission order). Default 1. */
  idStart?: number;
}

const optStr = z.string().optional().nullable();
const strOrNum = z.union([z.string(), z.number()]).optional().nullable();

const OrganicItem = z.looseObject({ title: optStr, snippet: optStr, link: optStr });
const SerperPlace = z.looseObject({
  title: optStr,
  category: optStr,
  address: optStr,
  phoneNumber: strOrNum,
  website: optStr,
});
const SerperNews = z.looseObject({ title: optStr, snippet: optStr, link: optStr, date: optStr });
const SerpapiPlace = z.looseObject({
  title: optStr,
  type: optStr,
  address: optStr,
  phone: strOrNum,
  website: optStr,
  links: z.looseObject({ website: optStr }).optional().nullable(),
});
const SerpapiEvent = z.looseObject({
  title: optStr,
  link: optStr,
  description: optStr,
  date: z.looseObject({ when: optStr }).optional().nullable(),
  address: z.array(z.string()).optional().nullable(),
});

interface Section {
  /** Path in the body: one key, or `local_results.places`. */
  path: readonly string[];
  item: z.ZodType;
  kind: SearchResultKind;
  sourceTag: string;
  map: (it: Record<string, unknown>) => {
    title?: string | null;
    snippet: string;
    url?: string | null;
    extra?: SearchResult["extra"];
  };
}

const s = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const join = (parts: unknown[]): string =>
  parts
    .map(s)
    .filter((x) => x !== "")
    .join(" | ");
const extraOf = (e: Record<string, string | undefined>): SearchResult["extra"] | undefined => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(e)) if (v) out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
};

const SECTIONS: Record<SearchProviderId, readonly Section[]> = {
  serpapi: [
    {
      path: ["organic_results"],
      item: OrganicItem,
      kind: "organic",
      sourceTag: "serpapi",
      map: (it) => ({ title: it.title as string, snippet: s(it.snippet), url: it.link as string }),
    },
    {
      path: ["local_results", "places"],
      item: SerpapiPlace,
      kind: "local",
      sourceTag: "serpapi_local",
      map: (it) => {
        const links = it.links as { website?: string | null } | null | undefined;
        return {
          title: it.title as string,
          snippet: join([it.type, it.address, it.phone]),
          url: (it.website as string | null | undefined) || links?.website || null,
          extra: extraOf({ category: s(it.type), address: s(it.address), phone: s(it.phone) }),
        };
      },
    },
    {
      path: ["events_results"],
      item: SerpapiEvent,
      kind: "events",
      sourceTag: "serpapi_events",
      map: (it) => {
        const date = it.date as { when?: string | null } | null | undefined;
        const addr = (it.address as string[] | null | undefined)?.join(", ");
        return {
          title: it.title as string,
          snippet: join([date?.when, addr, it.description]),
          url: it.link as string,
          extra: extraOf({ date: s(date?.when), address: addr }),
        };
      },
    },
  ],
  serper: [
    {
      path: ["organic"],
      item: OrganicItem,
      kind: "organic",
      sourceTag: "serper",
      map: (it) => ({ title: it.title as string, snippet: s(it.snippet), url: it.link as string }),
    },
    {
      path: ["places"],
      item: SerperPlace,
      kind: "local",
      sourceTag: "serper_local",
      map: (it) => ({
        title: it.title as string,
        snippet: join([it.category, it.address, it.phoneNumber]),
        url: it.website as string,
        extra: extraOf({ category: s(it.category), address: s(it.address), phone: s(it.phoneNumber) }),
      }),
    },
    {
      path: ["news"],
      item: SerperNews,
      kind: "news",
      sourceTag: "serper_news",
      map: (it) => ({
        title: it.title as string,
        snippet: join([it.date, it.snippet]),
        url: it.link as string,
        extra: extraOf({ date: s(it.date) }),
      }),
    },
  ],
  google_cse: [
    {
      path: ["items"],
      item: OrganicItem,
      kind: "organic",
      sourceTag: "google_custom",
      map: (it) => ({ title: it.title as string, snippet: s(it.snippet), url: it.link as string }),
    },
  ],
};

function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const m = (err as { message?: unknown }).message;
    if (typeof m === "string") return m;
  }
  try {
    return JSON.stringify(err).slice(0, 500);
  } catch {
    return "error";
  }
}

/**
 * Classifies one provider response. Non-2xx → `provider_error` (401/403 not retryable; 429/5xx retryable; 3xx is a
 * refused redirect). A 2xx body with a top-level `error` key → `provider_error` (verify at runtime, mech-OQ2). A known
 * section with the wrong type, or an item lacking both title and url (or with mistyped fields), is shape drift:
 * `shape_drift` when nothing usable remains, else a drift count beside the results. Unknown keys are ignored.
 */
export function normaliseSearchResponse(
  provider: SearchProviderId,
  status: number,
  body: unknown,
  ctx: NormaliseContext,
): SearchOutcome {
  if (status < 200 || status >= 300) {
    const msg =
      body && typeof body === "object" && "error" in body
        ? errorMessage((body as { error: unknown }).error)
        : status >= 300 && status < 400
          ? "redirect refused"
          : `HTTP ${status}`;
    return { kind: "provider_error", provider, status, message: msg, retryable: status === 429 || status >= 500 };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { kind: "shape_drift", provider, detail: "response body is not a JSON object" };
  }
  const root = body as Record<string, unknown>;
  if ("error" in root && root.error !== undefined && root.error !== null) {
    return { kind: "provider_error", provider, status, message: errorMessage(root.error), retryable: false };
  }
  const results: SearchResult[] = [];
  let drift = 0;
  const details: string[] = [];
  let id = ctx.idStart ?? 1;
  for (const sec of SECTIONS[provider]) {
    let node: unknown = root;
    let present = true;
    for (let i = 0; i < sec.path.length; i++) {
      const key = sec.path[i] as string;
      if (node === null || typeof node !== "object" || Array.isArray(node)) {
        drift++;
        details.push(`${sec.path.slice(0, i).join(".")} is not an object`);
        present = false;
        break;
      }
      const next = (node as Record<string, unknown>)[key];
      if (next === undefined || next === null) {
        present = false;
        break;
      }
      node = next;
    }
    if (!present) continue;
    if (!Array.isArray(node)) {
      drift++;
      details.push(`${sec.path.join(".")} is not an array`);
      continue;
    }
    let rank = 0;
    for (const raw of node) {
      const parsed = sec.item.safeParse(raw);
      if (!parsed.success) {
        drift++;
        details.push(`${sec.path.join(".")} item has mistyped fields`);
        continue;
      }
      const m = sec.map(parsed.data as Record<string, unknown>);
      const title = (m.title ?? "").trim();
      const url = m.url && m.url.trim() !== "" ? m.url.trim() : null;
      if (title === "" && url === null) {
        drift++;
        details.push(`${sec.path.join(".")} item lacks title and url`);
        continue;
      }
      rank++;
      if (results.length >= ctx.cap) continue; // counted across all sections (sem-5.10)
      const r: SearchResult = {
        id: `R${id++}`,
        title,
        snippet: m.snippet,
        url,
        kind: sec.kind,
        provider,
        sourceTag: sec.sourceTag,
        query: ctx.query,
        rank,
        retrievedAt: ctx.retrievedAt,
      };
      if (m.extra) r.extra = m.extra;
      results.push(r);
    }
  }
  if (results.length > 0) return drift > 0 ? { kind: "ok", results, driftCount: drift } : { kind: "ok", results };
  if (drift > 0) return { kind: "shape_drift", provider, detail: [...new Set(details)].join("; ") };
  return { kind: "empty" };
}
