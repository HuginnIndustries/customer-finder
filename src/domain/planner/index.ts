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
      sends: ["plain GET requests (nothing of yours)"],
    });
  }
  return out;
}
