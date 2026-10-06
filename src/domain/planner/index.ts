// spec-M07 domain/planner — web-mode query plan (fair round-robin over the catalogue) + cost estimate (spec §Planner,
// spec-R050/R051) and the A01 sources-mode plan with per-type coverage (spec §Source planner, spec-R200/R201).
// Pure: no network, no clock.
import { COVERAGE_ACTIONS, NO_STRUCTURED_SOURCE, type SourceState, sourceCoverageStatus } from "../catalogue/index.js";
import type { CoverageStatus, SearchArea, SourceId } from "../model/index.js";
import { SOURCE_IDS } from "../model/index.js";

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
