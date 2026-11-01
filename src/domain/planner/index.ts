// spec-M07 domain/planner — web-mode query plan (fair round-robin over the catalogue) + cost estimate (spec §Planner,
// spec-R050/R051), the A01 sources-mode plan with per-type coverage (spec §Source planner, spec-R200/R201) and (A05
// §9.5, spec-R279) the plan destinations: each host a run may contact, its spec-R120 egress class, purpose, request
// cap and what it receives. Pure: no network, no clock.
import { COVERAGE_ACTIONS, NO_STRUCTURED_SOURCE, type SourceState, sourceCoverageStatus } from "../catalogue/index.js";
import type { CoverageStatus, RunMode, SearchArea, SourceId } from "../model/index.js";
import { NPI_REGISTRY_HOST, SOURCE_IDS } from "../model/index.js";

export interface CatalogueTemplate {
  template: string;
  sortOrder: number;
  enabled: boolean;
}
export interface CatalogueType {
  id: string;
  label: string;
  pluralLabel: string;
  sortOrder: number;
  enabled: boolean;
  coverageNote?: string | null;
  templates: readonly CatalogueTemplate[];
}
export interface CatalogueMapping {
  orgTypeId: string;
  sourceId: string;
  selector: Record<string, unknown>;
  enabled: boolean;
  sortOrder?: number;
}

export interface Budgets {
  discoveryQueries: number;
  enrichmentLookups: number;
  contactPages: number;
  concurrency: number;
  confirmAboveCalls: number;
  onlineSourceQueries: number;
}
export const DEFAULT_BUDGETS: Budgets = {
  discoveryQueries: 8,
  enrichmentLookups: 10,
  contactPages: 6,
  concurrency: 3,
  confirmAboveCalls: 15,
  onlineSourceQueries: 10,
};

export interface Estimate {
  searchCalls: number;
  onlineSourceCalls: number;
  maxEnrichmentSearches: number;
  maxFetches: number;
  llmCalls: number;
  total: number;
}

export interface PlannedQuery {
  typeId: string;
  template: string;
  text: string;
}

const byOrder = <T extends { sortOrder: number }>(a: T, b: T) => a.sortOrder - b.sortOrder;

/** Types to plan for: selected ∩ enabled, else every enabled type except `other`, in sort order. */
export function planTypes(catalogue: readonly CatalogueType[], selected?: readonly string[]): CatalogueType[] {
  const enabled = catalogue.filter((t) => t.enabled).sort(byOrder);
  if (selected && selected.length > 0) {
    const want = new Set(selected);
    return enabled.filter((t) => want.has(t.id));
  }
  return enabled.filter((t) => t.id !== "other");
}

/** Plural labels of the planned types, joined ", " (the `types.focus_list` slot). */
export function focusList(catalogue: readonly CatalogueType[], selected?: readonly string[]): string {
  return planTypes(catalogue, selected)
    .map((t) => t.pluralLabel)
    .join(", ");
}

export function estimateTotal(e: Omit<Estimate, "total">): Estimate {
  return { ...e, total: e.searchCalls + e.onlineSourceCalls + e.maxEnrichmentSearches + e.maxFetches + e.llmCalls };
}

/**
 * Web mode: round k = 0,1,2…: for each type t (catalogue order) with an enabled template k, push
 * `"<template> in <location_query>"`; stop at `budgets.discoveryQueries` or when every list is exhausted.
 */
export function planWeb(
  catalogue: readonly CatalogueType[],
  selected: readonly string[] | undefined,
  locationQuery: string,
  budgets: Budgets,
): { queries: PlannedQuery[]; estimate: Estimate } {
  const types = planTypes(catalogue, selected);
  const lists = types.map((t) => ({
    typeId: t.id,
    templates: t.templates.filter((x) => x.enabled).sort(byOrder),
  }));
  const queries: PlannedQuery[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.templates.length));
  const cap = budgets.discoveryQueries;
  outer: for (let k = 0; k < longest; k++) {
    for (const l of lists) {
      if (queries.length >= cap) break outer;
      const t = l.templates[k];
      if (t) queries.push({ typeId: l.typeId, template: t.template, text: `${t.template} in ${locationQuery}` });
    }
  }
  const estimate = estimateTotal({
    searchCalls: queries.length,
    onlineSourceCalls: 0,
    maxEnrichmentSearches: budgets.enrichmentLookups,
    maxFetches: budgets.enrichmentLookups,
    llmCalls: 1,
  });
  return { queries, estimate };
}

/** AI-knowledge mode: one LLM call, no search, no enrichment. */
export function planAiKnowledge(): { estimate: Estimate } {
  return {
    estimate: estimateTotal({
      searchCalls: 0,
      onlineSourceCalls: 0,
      maxEnrichmentSearches: 0,
      maxFetches: 0,
      llmCalls: 1,
    }),
  };
}

/** True when the estimate needs `confirm: true` (spec-R052). */
export function needsConfirmation(estimate: Estimate, budgets: Budgets): boolean {
  return estimate.total > budgets.confirmAboveCalls;
}

// ---------------------------------------------------------------- sources mode (A01)

export interface TypeCoverage {
  typeId: string;
  label: string;
  coverageNote: string | null;
  sources: { sourceId: SourceId; status: Exclude<CoverageStatus, "no_mapping"> }[];
  /** `no_mapping` when the type has no structured mapping at all. */
  status: "ready" | "not_ready" | "no_mapping";
  message?: string; // "no structured source"
  actions: string[]; // spec-R201 actions when nothing is ready
  /** Coverage messages added by the sources service (spec-R215, R242, R255). */
  notes?: string[];
}

export interface SourcePlan {
  mode: "sources" | null;
  coverage: TypeCoverage[];
  local: { sourceId: SourceId; selectors: { typeId: string; selector: Record<string, unknown> }[] }[];
  online: {
    overpass: { selectors: { typeId: string; selector: Record<string, unknown> }[] } | null;
    npi: { tiles: { typeIds: string[]; taxonomyDescription: string }[] } | null;
  };
  estimate: Estimate;
}

const ONLINE = new Set<SourceId>(["osm_overpass", "npi_registry"]);
/** NPI pages per tile at most (skip 0…1000, spec-R246). */
export const NPI_MAX_PAGES_PER_TILE = 6;

function isSourceId(s: string): s is SourceId {
  return (SOURCE_IDS as readonly string[]).includes(s);
}

/**
 * Sources-mode plan: per selected type, the status of every mapped source (spec-R201) — types without a mapping are
 * listed with "no structured source" — plus the local queries and the online queries of the ready sources and the
 * estimate (local queries are free; online calls capped by `budgets.onlineSourceQueries`). `mode` is `null` when no
 * selected type has a ready source (spec-R200).
 */
export function planSources(input: {
  catalogue: readonly CatalogueType[];
  mappings: readonly CatalogueMapping[];
  sources: readonly SourceState[];
  area: SearchArea;
  selected?: readonly string[];
  budgets: Budgets;
  searchConfigured: boolean;
}): SourcePlan {
  const { catalogue, mappings, area, budgets } = input;
  const states = new Map(input.sources.map((s) => [s.id, s]));
  const types = planTypes(catalogue, input.selected);
  const coverage: TypeCoverage[] = [];
  const local = new Map<SourceId, { typeId: string; selector: Record<string, unknown> }[]>();
  const overpass: { typeId: string; selector: Record<string, unknown> }[] = [];
  const npiTiles = new Map<string, string[]>();
  let anyReady = false;

  for (const t of types) {
    const ms = mappings
      .filter((m) => m.orgTypeId === t.id && m.enabled && isSourceId(m.sourceId))
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    const statusBySource = new Map<SourceId, Exclude<CoverageStatus, "no_mapping">>();
    for (const m of ms) {
      const sid = m.sourceId as SourceId;
      const st = states.get(sid);
      const status = st ? sourceCoverageStatus(st, area) : "disabled";
      statusBySource.set(sid, status);
      if (status !== "ready") continue;
      if (sid === "osm_overpass") overpass.push({ typeId: t.id, selector: m.selector });
      else if (sid === "npi_registry") {
        const d = String(m.selector.taxonomy_description ?? "");
        const ids = npiTiles.get(d) ?? [];
        if (!ids.includes(t.id)) ids.push(t.id);
        npiTiles.set(d, ids);
      } else {
        const list = local.get(sid) ?? [];
        list.push({ typeId: t.id, selector: m.selector });
        local.set(sid, list);
      }
    }
    const sources = [...statusBySource.entries()].map(([sourceId, status]) => ({ sourceId, status }));
    const ready = sources.some((s) => s.status === "ready");
    if (ready) anyReady = true;
    const tc: TypeCoverage = {
      typeId: t.id,
      label: t.label,
      coverageNote: t.coverageNote ?? null,
      sources,
      status: ms.length === 0 ? "no_mapping" : ready ? "ready" : "not_ready",
      actions: ready ? [] : [...COVERAGE_ACTIONS],
    };
    if (ms.length === 0) tc.message = NO_STRUCTURED_SOURCE;
    coverage.push(tc);
  }

  const overpassCalls = overpass.length > 0 ? 1 : 0;
  const npiCalls = npiTiles.size * NPI_MAX_PAGES_PER_TILE;
  const onlineSourceCalls = Math.min(budgets.onlineSourceQueries, overpassCalls + npiCalls);
  const estimate = estimateTotal({
    searchCalls: 0,
    onlineSourceCalls,
    maxEnrichmentSearches: input.searchConfigured ? budgets.enrichmentLookups : 0,
    maxFetches: budgets.enrichmentLookups,
    llmCalls: 0,
  });
  return {
    mode: anyReady ? "sources" : null,
    coverage,
    local: [...local.entries()].map(([sourceId, selectors]) => ({ sourceId, selectors })),
    online: {
      overpass: overpass.length > 0 ? { selectors: overpass } : null,
      npi:
        npiTiles.size > 0
          ? {
              tiles: [...npiTiles.entries()].map(([taxonomyDescription, typeIds]) => ({
                typeIds,
                taxonomyDescription,
              })),
            }
          : null,
    },
    estimate,
  };
}

/** True when a source is queried online during a run (never served from local records, spec-R232). */
export function isOnlineSource(id: SourceId): boolean {
  return ONLINE.has(id);
}

// ---------------------------------------------------------------- destinations (A05 §9.5, spec-R279)

/** One host a run may contact (A05 §8.1 `Plan.destinations`). */
export interface PlanDestination {
  host: string;
  /** spec-R120: 1 untrusted fetch (fetch gate), 2 configured endpoint, 3 fixed provider host. */
  egressClass: 1 | 2 | 3;
  purpose: string;
  /** Upper bound of requests to this host in one run. */
  maxRequests: number;
  /** What the host receives. */
  sends: string[];
}

/** The class-1 destination: prospect websites, whose hosts are known only at run time. */
export const PROSPECT_WEBSITES_HOST = "prospect websites (hosts known at run time)";
/**
 * What the prospect websites receive (review R1). Verified: the enrichment fetches only the websites of prospects the
 * run itself inserts, taken from their source records (OSM extract, datasets, Overpass, NPI — CSV lists have no
 * catalogue mappings, so they are never a discovery source) or from the search provider's results; no field an MCP
 * client can edit reaches these URLs.
 */
export const PROSPECT_WEBSITES_SENDS =
  "plain GET requests to the homepages of the prospects this run creates — addresses found during the run (their " +
  "source records or the search provider's results); no data of yours";
/** Overpass per run: one `/api/status` preflight + one query with at most 3 attempts (spec-R229, R230). */
export const OVERPASS_MAX_ATTEMPTS = 3;

export interface DestinationInput {
  mode: RunMode | null;
  estimate: Estimate;
  budgets: Pick<Budgets, "onlineSourceQueries">;
  /** Sources mode: the opted-in Overpass endpoint host when the plan queries it, else null. */
  overpassHost?: string | null;
  /** Sources mode: NPI tiles the plan queries (0 = NPI not queried). */
  npiTiles?: number;
  /** The configured search provider's fixed host, or null. */
  searchHost: string | null;
  /** The configured LLM provider's host (`llm.baseUrl` host for openai_compatible), or null. */
  llmHost: string | null;
  /** `fetch.maxRedirects` (review R1: the plan states the redirect rule of the prospect-website fetches). */
  maxRedirects?: number;
}

const USER_AGENT_CONTACT = "a User-Agent with your network.contact";

/**
 * The destinations of a discovery plan (spec-R279): sources mode → the opted-in Overpass host, the NPI Registry, the
 * search provider for the official-site lookups and the prospect websites; web mode → the search provider, the LLM
 * provider and the prospect websites; AI-knowledge mode → the LLM provider. Hosts without a planned request are left
 * out, so a sources-mode plan over imported records only with no enrichment has none.
 */
export function planDestinations(i: DestinationInput): PlanDestination[] {
  const out: PlanDestination[] = [];
  const e = i.estimate;
  const budget = Math.max(0, i.budgets.onlineSourceQueries);
  if (i.mode === null) return out;
  if (i.mode === "sources") {
    if (i.overpassHost) {
      out.push({
        host: i.overpassHost,
        egressClass: 2,
        purpose: "OpenStreetMap features of the selected types in the area (Overpass, opted in)",
        maxRequests: 1 + Math.min(budget, OVERPASS_MAX_ATTEMPTS),
        sends: [
          "the search area (bounding box or OSM area id)",
          "the OSM tags of the selected types",
          USER_AGENT_CONTACT,
        ],
      });
    }
    const tiles = i.npiTiles ?? 0;
    if (tiles > 0) {
      out.push({
        host: NPI_REGISTRY_HOST,
        egressClass: 3,
        purpose: "Healthcare providers of the selected types (NPI Registry, opted in)",
        maxRequests: Math.min(budget, tiles * NPI_MAX_PAGES_PER_TILE),
        sends: ["the area's city and state", "the taxonomy description of each selected type", USER_AGENT_CONTACT],
      });
    }
    if (i.searchHost && e.maxEnrichmentSearches > 0) {
      out.push({
        host: i.searchHost,
        egressClass: 3,
        purpose: "Official-site lookups for new prospects without a usable website",
        maxRequests: e.maxEnrichmentSearches,
        sends: ["the organisation name and location of each looked-up prospect"],
      });
    }
  } else {
    if (i.mode === "web" && i.searchHost && e.searchCalls + e.maxEnrichmentSearches > 0) {
      out.push({
        host: i.searchHost,
        egressClass: 3,
        purpose: "Web search for the selected types, then official-site lookups",
        maxRequests: e.searchCalls + e.maxEnrichmentSearches,
        sends: [
          "search queries built from your type templates and the location",
          "the organisation name and location of each looked-up prospect",
        ],
      });
    }
    if (i.llmHost && e.llmCalls > 0) {
      out.push({
        host: i.llmHost,
        egressClass: 2,
        purpose:
          i.mode === "web"
            ? "Reads the search results and lists the organisations (discovery@2)"
            : "Suggests organisations from the AI's own knowledge (AI-knowledge mode)",
        maxRequests: e.llmCalls,
        sends:
          i.mode === "web"
            ? [
                "search result titles, snippets and URLs",
                "the location and the selected types",
                "your business profile",
              ]
            : ["the location and the selected types", "your business profile"],
      });
    }
  }
  if (e.maxFetches > 0) {
    out.push({
      host: PROSPECT_WEBSITES_HOST,
      egressClass: 1,
      purpose: "Homepages of new prospects: official site check and calendar feed (through the fetch gate)",
      maxRequests: e.maxFetches,
      sends: [PROSPECT_WEBSITES_SENDS, ...(i.maxRedirects ? [redirectWarning(i.maxRedirects, null)] : [])],
    });
  }
  return out;
}

// ---------------------------------------------------------------- A05 §7.4: the other egress actions (spec-R279)

/**
 * A destination of a non-discovery action (A05 §7.4). `maxRequests` is `null` when the request count is decided by
 * what the host publishes at run time (a dataset's file list and paged REST answers): the plan names the host and
 * what it receives, but no number it could not keep.
 */
export interface ActionDestination extends Omit<PlanDestination, "maxRequests"> {
  maxRequests: number | null;
}

/** What `plan` reports for an action besides discovery: its destinations, the budgeted-call estimate and warnings. */
export interface ActionPlan {
  destinations: ActionDestination[];
  /**
   * The spec-R050 budget categories. Geocoder lookups and dataset / OSM downloads are not budgeted calls, so those
   * plans carry a zero estimate and count their requests in `destinations[].maxRequests`.
   */
  estimate: Estimate;
  warnings: string[];
}

export const ZERO_ESTIMATE: Estimate = Object.freeze({
  searchCalls: 0,
  onlineSourceCalls: 0,
  maxEnrichmentSearches: 0,
  maxFetches: 0,
  llmCalls: 0,
  total: 0,
});

/** Contact finding falls back to two web searches when the website gives no usable page (spec-R073). */
export const CONTACT_SEARCH_QUERIES = 2;

/** Resolve location (spec-R041): one Nominatim request carrying the typed text (class 2, configured endpoint). */
export function geocodePlan(i: { host: string; text: string }): ActionPlan {
  return {
    destinations: [
      {
        host: i.host,
        egressClass: 2,
        purpose: "Looks up the location (OpenStreetMap Nominatim)",
        maxRequests: 1,
        sends: [`the location text ${JSON.stringify(i.text)}`, USER_AGENT_CONTACT],
      },
    ],
    estimate: ZERO_ESTIMATE,
    warnings: [],
  };
}

/** Where a prospect's website came from, when an MCP client may have chosen it (A05 §7.4, §11 T3; review R4). */
export type AgentWebsite = "field" | "row" | null;

/** The stored website as the contact search fetches it (`normaliseWebsite`), or why there is none to fetch. */
export type PlannedWebsite = { href: string; host: string; hasQuery: boolean } | "invalid" | null;

/** The same-site page rule of the contact search (`contactPageUrls`, spec-R072), as the consent states it. */
export function contactPagesRule(n: number): string {
  return (
    `then up to ${n} same-site page${n === 1 ? "" : "s"} (same scheme, host and port as the homepage after ` +
    "redirects): its links whose text or address mentions contact, staff, team, directory, about, leadership or " +
    "people, else guessed paths such as /contact, /team and /about"
  );
}

/** The redirect rule of the fetch gate (spec §FetchGate), as plans state it (review R1). */
export function redirectWarning(maxRedirects: number, host: string | null): string {
  return (
    `Redirects are followed (at most ${maxRedirects} per page, each hop re-checked by the fetch gate: public ` +
    `addresses only) and may lead to other public hosts${host ? ` than ${host}` : ""}`
  );
}

/**
 * Find contacts (spec-R072…R074): the prospect's own website through the fetch gate (the exact stored URL, then up to
 * `budgets.contactPages` same-site pages, class 1), the search provider when the website gives no usable page or
 * there is none (class 3; the two exact queries), and one LLM call (class 2). Unconfigured providers are left out (the
 * run is refused before any call, spec-R030 / R112) and named in a warning. Review R1: the website destination shows
 * the exact URL (scheme, host, path and query) and the same-site page rule; warnings name the redirect rule, a query
 * string and a website an MCP client chose. A stored website that is not a valid http(s) address stops the run before
 * anything is sent, so such a plan has no destination.
 */
export function contactsFindPlan(i: {
  website: PlannedWebsite;
  contactPages: number;
  /** `fetch.maxRedirects`: hops followed per page. */
  maxRedirects: number;
  searchHost: string | null;
  /** The two fallback search queries exactly as the run builds them (`contactQueries`). */
  searchQueries: readonly [string, string];
  llmHost: string | null;
  /** `field`: `field_sources.website = agent`; `row`: the prospect is `created_via = agent` (incl. an MCP CSV import). */
  websiteByAgent: AgentWebsite;
}): ActionPlan {
  const destinations: ActionDestination[] = [];
  const warnings: string[] = [];
  if (i.website === "invalid") {
    warnings.push(
      "The prospect's stored website is not a valid http(s) address: the run stops before anything is sent " +
        "(correct it with prospects_update first)",
    );
    return { destinations, estimate: ZERO_ESTIMATE, warnings };
  }
  const site = i.website;
  const extra = Math.max(0, i.contactPages);
  const pages = site ? 1 + extra : 0;
  if (site) {
    destinations.push({
      host: site.host,
      egressClass: 1,
      purpose: "The prospect's own website: the homepage and same-site contact pages (through the fetch gate)",
      maxRequests: pages,
      sends: [
        `GET ${site.href}`,
        ...(extra > 0 ? [contactPagesRule(extra)] : []),
        "no cookies or credentials; the User-Agent names only customer-finder",
      ],
    });
    if (i.maxRedirects > 0) warnings.push(redirectWarning(i.maxRedirects, site.host));
    if (site.hasQuery) {
      warnings.push(
        `The website address carries a query string: it is sent to ${site.host} exactly as stored — make sure it ` +
          "holds nothing private",
      );
    }
  }
  if (i.searchHost) {
    destinations.push({
      host: i.searchHost,
      egressClass: 3,
      purpose: site
        ? "Web search fallback when the website gives no usable page"
        : "Web search for the prospect's contacts (it has no website)",
      maxRequests: CONTACT_SEARCH_QUERIES,
      sends: [
        `the search queries ${JSON.stringify(i.searchQueries[0])} and ${JSON.stringify(i.searchQueries[1])} ` +
          "(the organisation name, its location and your contact-query hint)",
      ],
    });
  } else {
    warnings.push(
      site
        ? "No search provider is configured: when the website gives no usable page the run ends with no data source"
        : "The prospect has no website and no search provider is configured: the run will be refused (no data source)",
    );
  }
  if (i.llmHost) {
    destinations.push({
      host: i.llmHost,
      egressClass: 2,
      purpose: "Extracts the contacts from the fetched pages or search results (contact@2)",
      maxRequests: 1,
      sends: [
        "page-text excerpts or search result titles, snippets and URLs",
        "the organisation name, location and website",
        "your business profile",
      ],
    });
  } else {
    warnings.push("No AI provider is configured: the run will be refused before anything is sent");
  }
  if (site && i.websiteByAgent === "field") {
    warnings.push(
      "The prospect's website was set by an MCP client (field_sources.website = agent): check the exact address " +
        "above before you consent",
    );
  } else if (site && i.websiteByAgent === "row") {
    warnings.push(
      "This prospect was created by an MCP client (created_via = agent: prospects_create or an MCP-run CSV import), " +
        "so an agent chose its website: check the exact address above before you consent",
    );
  }
  const searchCalls = i.searchHost ? CONTACT_SEARCH_QUERIES : 0;
  const llmCalls = i.llmHost ? 1 : 0;
  return {
    destinations,
    estimate: {
      searchCalls,
      onlineSourceCalls: 0,
      maxEnrichmentSearches: 0,
      maxFetches: pages,
      llmCalls,
      total: searchCalls + pages + llmCalls,
    },
    warnings,
  };
}

/** Dataset import (spec-R234…R236): `HEAD` + `GET` of the source's published files on its fixed hosts (class 3). */
export function datasetImportPlan(i: {
  hosts: readonly string[];
  title: string;
  states: readonly string[];
}): ActionPlan {
  return {
    destinations: i.hosts.map((host) => ({
      host,
      egressClass: 3 as const,
      purpose: `Downloads the published files of ${i.title} (filtered to ${i.states.join(", ")} after download)`,
      maxRequests: null,
      sends: ["HEAD and GET requests for the published files (the file list decides the count)", USER_AGENT_CONTACT],
    })),
    estimate: ZERO_ESTIMATE,
    warnings: [
      "The download size is checked with HEAD at run time; above datasets.maxDownloadBytes a second consent is needed",
    ],
  };
}

/** OSM extract import (spec-R220…R224): `HEAD` + `GET` of one region extract on `osm.extract.baseUrl` (class 2). */
export function osmImportPlan(i: { host: string; region: string; url: string }): ActionPlan {
  return {
    destinations: [
      {
        host: i.host,
        egressClass: 2,
        purpose: `Downloads the OpenStreetMap extract of ${i.region}`,
        maxRequests: 2,
        sends: [`HEAD and GET of ${i.url}`, USER_AGENT_CONTACT],
      },
    ],
    estimate: ZERO_ESTIMATE,
    warnings: [
      "The download size is checked with HEAD at run time; above datasets.maxDownloadBytes a second consent is needed",
    ],
  };
}
