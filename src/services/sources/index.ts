// spec-M47 services/sources (A01) — source registry, enablement and opt-ins (spec-R199, R226, R246), search area
// (spec-R202), coverage (spec-R201, R215), `LocalRecordSource` queries, the sources-mode run body of SM6 (query local
// then online sources → classify by mapping → merge → order and cap → persist; spec-R203…R206, R209…R211), the records
// browser and promotion (spec-R208), and the licence / attribution statements shown with records and prospects
// (spec-R241, R242, R252, R255, R256). The discovery service (spec-M23) owns the run row, the operation and the
// enrichment; this module owns everything source-specific. Layer S2.
import {
  deriveSearchArea,
  matchSelector,
  NO_STRUCTURED_SOURCE,
  type SourceState,
} from "../../domain/catalogue/index.js";
import type {
  CreatedVia,
  NormalisedRecord,
  OperationStep,
  RegistrySourceId,
  ResolvedLocation,
  SearchArea,
  SourceId,
  SourceOutcome,
  SourceSkipReason,
} from "../../domain/model/index.js";
import { ServiceError, SOURCE_IDS } from "../../domain/model/index.js";
import { type Budgets, planSources, type SourcePlan, type TypeCoverage } from "../../domain/planner/index.js";
import { groupByMergeKeys } from "../../domain/records/index.js";
import type { Clock } from "../../ports/clock.js";
import type { Logger } from "../../ports/logger.js";
import type { ProspectSource, SourceSelector } from "../../ports/sources.js";
import type { ImportRunRow, SourceRow, Store, StoredRecord, UnitOfWork } from "../../ports/store.js";
import type { CatalogueService } from "../catalogue/index.js";
import type { Config, SettingsService } from "../settings/index.js";
import { LocalRecordSource, MATCHED_BY_CITY } from "./local-source.js";
import { type GroupMember, insertGroup, precedenceOf, SOURCE_SHORT_TITLES } from "./persist.js";

export { LOCAL_MAX_RECORDS, LocalRecordSource, MATCHED_BY_CITY } from "./local-source.js";
export * from "./persist.js";

// ---------------------------------------------------------------- statements (spec-R242, R252, R255, R256)

export const OPT_IN_REQUIRED_MESSAGE = "opt-in required";
export const UNVERIFIED_BADGE = "Unverified (2009 import)";
export const OSM_CREDIT = "© OpenStreetMap contributors";
export const OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright";
export const OSM_VOLUNTEER_NOTE = "Mapped by volunteers; may be incomplete or outdated";
export const OSM_ADD_PLACE = "Missing a place? Add it on openstreetmap.org";
export const OSM_ADD_PLACE_URL = "https://www.openstreetmap.org/";
export const OSM_SMALL_BUSINESS_NOTE =
  "OSM lists only a fraction of small businesses in small US towns (one study: 18.6%)";
export const IRS_CHURCH_CAVEAT =
  "Churches are not required to apply for IRS recognition, so many are missing from this list";
export const IRS_ADDRESS_CAVEAT = "IRS addresses are filing (often headquarters) addresses";
export const IRS_CAVEATS = [IRS_CHURCH_CAVEAT, IRS_ADDRESS_CAVEAT] as const;
/** Business-category types (spec-R255 small-business note when served by OSM). */
export const BUSINESS_CATEGORY_TYPES: ReadonlySet<string> = new Set([
  "business",
  "trades",
  "professional_services",
  "retail",
  "food_drink",
  "salon_beauty",
  "auto_services",
  "fitness",
  "studio",
  "real_estate",
  "lodging",
  "manufacturing",
  "coworking",
]);

const OSM_SOURCES: ReadonlySet<string> = new Set(["osm_extract", "osm_overpass"]);

/** Texts of online-source skips (spec-R228, R229, R231; MS20). */
export const SKIP_MESSAGES: Partial<Record<SourceSkipReason, string>> = {
  needs_opt_in: "needs opt-in",
  needs_area: "needs a resolved location",
  busy: "Overpass has no free slot within 60 s — skipped; try later or use the offline extract",
  area_too_large: "Use the offline extract for large areas",
  budget: "daily request cap reached (skipped_budget)",
};

/**
 * The public-Overpass disclosure shown before the opt-in (spec-R226): the operators' rules, the shared per-application
 * fair share and the self-host / paid note.
 */
export const OVERPASS_DISCLOSURE =
  "The public Overpass server (overpass-api.de) is run by volunteers. Its rules: usage is counted per application, " +
  "about 50 requests per day is a fair share, commercial use belongs on a self-hosted or paid Overpass server, and no " +
  "reliability is promised. This app's cap is per install, but the fair share is shared by every install of " +
  "customer-finder. Setting a contact (network.contact) lets the operators reach you.";
/**
 * What enabling the NPI Registry sends (spec-R246, R257), shown with the opt-in before the acknowledgement (MS15).
 */
export const NPI_DISCLOSURE =
  "The NPI Registry is an online CMS service (npiregistry.cms.hhs.gov). Enabling it sends the area's city and state " +
  "and the type's taxonomy description (for example \"Dentist\") to CMS with each query, together with this app's " +
  "identifying User-Agent (including network.contact when set). Only organisation records (NPI-2) are kept; " +
  "individual practitioners are never stored.";
export const isOsmSource = (id: string): boolean => OSM_SOURCES.has(id);

export interface SourceStatement {
  sourceId: string;
  title: string;
  publisher: string;
  licence: string;
  vintage: string | null;
  /** "Source: <title> (<publisher>), <vintage>. <licence>" (spec-R241). */
  text: string;
}

/** Badge of one OSM record: `OSM <type> <id>` → openstreetmap.org (spec-R252). */
export function osmBadge(r: Pick<NormalisedRecord, "sourceId" | "sourceKey">): { label: string; url: string } | null {
  if (!isOsmSource(r.sourceId)) return null;
  const m = /^(node|way|relation)\/(\d+)$/.exec(r.sourceKey);
  if (!m) return null;
  return { label: `OSM ${m[1]} ${m[2]}`, url: `https://www.openstreetmap.org/${m[1]}/${m[2]}` };
}

/** Per-record labels: GNIS-only OSM rows and records without coordinates (spec-R203, R206, R255). */
export function recordBadges(r: Pick<NormalisedRecord, "verifyFlag" | "lat" | "lon">): string[] {
  const out: string[] = [];
  if (r.verifyFlag) out.push(UNVERIFIED_BADGE);
  if (r.lat === undefined || r.lon === undefined) out.push(MATCHED_BY_CITY);
  return out;
}

// ---------------------------------------------------------------- service

export interface SourceView extends SourceRow {
  /** Effective state: opt-in sources follow their settings opt-in (spec-R226, R246). */
  optedIn: boolean;
  /** The disclosure shown with an opt-in (`PUT /sources/overpass`, spec-R226; MS20). */
  disclosure?: string;
  /** Newest succeeded import per scope (`{"state":"KS"}` → vintage). */
  scopes: { scope: Record<string, unknown>; vintage: string | null; importRunId: number; finishedAt: string | null }[];
  attribution: { text: string; url: string | null } | null;
  /** Re-classification queued or running ("classification pending", spec-R214). */
  classificationPending: boolean;
}

export interface AreaRequest {
  location: string;
  resolved?: ResolvedLocation | null;
  radiusKm?: number | null;
}

export interface BrowseFilter {
  q?: string;
  typeIds?: string[];
  sourceIds?: SourceId[];
  area?: AreaRequest;
  limit?: number;
  afterId?: number;
}

export interface RecordView extends StoredRecord {
  types: string[];
  badges: string[];
  osm: { label: string; url: string } | null;
  statement: SourceStatement;
  linkedProspectId: number | null;
}

export interface SourcesRunInput {
  plan: SourcePlan;
  area: SearchArea;
  types: string[];
  runId: number;
  operationId: string;
  signal: AbortSignal;
  progress?: (phase: string, data?: Record<string, unknown>) => void;
  /** Runs inside the persist transaction after the prospects (the caller finalises its run row there). */
  onCommit?: (tx: UnitOfWork, counts: SourcesRunOutcome["counts"]) => void;
  /** Called right after the persist transaction committed (review A02 F2: the run is final only then). */
  onCommitted?: () => void;
  /** Called when the persist transaction threw (rolled back, `onCommit`'s writes included). */
  onRolledBack?: () => void;
}

export interface SourcesRunOutcome {
  status: "succeeded" | "empty" | "failed" | "cancelled";
  counts: { suggested: number; inserted: number; duplicate: number; skippedTrashed: number; moreAvailable: number };
  prospectIds: number[];
  steps: OperationStep[];
  warnings: string[];
  errorKind?: string;
  errorMessage?: string;
  /** prospect id → record labels (unverified / matched by city) of its records. */
  badges: Record<number, string[]>;
}

export interface SourcesDeps {
  store: Store;
  clock: Clock;
  settings: SettingsService;
  catalogue: CatalogueService;
  /** Online sources (Overpass, NPI): real adapters from MS20; fakes in tests. */
  online?: Partial<Record<"osm_overpass" | "npi_registry", ProspectSource>>;
  /** Yield point of local queries (tests make it slow to cancel mid-run). */
  localPace?: (signal: AbortSignal) => Promise<void>;
  logger?: Logger;
}

const isSourceId = (s: string): s is SourceId => (SOURCE_IDS as readonly string[]).includes(s);

export class SourcesService {
  constructor(protected readonly deps: SourcesDeps) {}

  // ---------------------------------------------------------------- registry (spec-R199)

  /** Whether an opt-in source's disclosure was acknowledged in settings (spec-R226, R246). */
  optedIn(id: string, cfg: Config = this.deps.settings.current()): boolean {
    if (id === "osm_overpass") {
      const o = cfg.osm.overpass;
      return o.mode === "custom" ? o.endpoint !== null : o.mode === "public" && o.policyAcknowledgedAt !== null;
    }
    if (id === "npi_registry") return cfg.npi.enabled && cfg.npi.acknowledgedAt !== null;
    return true;
  }

  list(): SourceView[] {
    const cfg = this.deps.settings.current();
    const pending = this.deps.catalogue.pendingSources();
    return this.deps.store.repos.sources.list().map((s) => this.#view(s, cfg, pending));
  }

  get(id: string): SourceView {
    const s = this.deps.store.repos.sources.get(id);
    if (!s) throw new ServiceError("not_found", `Unknown source ${id}`);
    return this.#view(s, this.deps.settings.current(), this.deps.catalogue.pendingSources());
  }

  #view(s: SourceRow, cfg: Config, pending: ReadonlySet<string>): SourceView {
    const optedIn = !s.optIn || this.optedIn(s.id, cfg);
    return {
      ...s,
      enabled: s.enabled && optedIn,
      optedIn,
      scopes: this.#scopes(s.id),
      attribution: s.attributionText ? { text: s.attributionText, url: s.attributionUrl } : null,
      classificationPending: pending.has(s.id),
      // the opt-in disclosure travels with the source so the UI shows it before the acknowledgement (MS15)
      ...(s.id === "osm_overpass" ? { disclosure: OVERPASS_DISCLOSURE } : {}),
      ...(s.id === "npi_registry" ? { disclosure: NPI_DISCLOSURE } : {}),
    };
  }

  #scopes(sourceId: string): SourceView["scopes"] {
    if (sourceId === "web_search" || sourceId === "ai_knowledge" || sourceId === "csv_import") return [];
    const seen = new Set<string>();
    const out: SourceView["scopes"] = [];
    for (const r of this.deps.store.repos.importRuns.list({ sourceId, limit: 500 })) {
      if (r.status !== "succeeded" || r.kind === "online_query") continue;
      const key = JSON.stringify(r.scope);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ scope: r.scope, vintage: r.vintage, importRunId: r.id, finishedAt: r.finishedAt });
    }
    return out;
  }

  /**
   * `PATCH /sources/:id {enabled}`: built-in sources can be disabled; an opt-in source is enabled only after its
   * disclosure was acknowledged (`PUT /sources/overpass` / `/sources/npi`) — else 409 "opt-in required".
   */
  setEnabled(id: string, enabled: boolean): SourceView {
    const s = this.deps.store.repos.sources.get(id);
    if (!s) throw new ServiceError("not_found", `Unknown source ${id}`);
    if (enabled && s.optIn && !this.optedIn(id)) throw new ServiceError("conflict", OPT_IN_REQUIRED_MESSAGE);
    this.deps.store.repos.sources.setEnabled(id, enabled);
    return this.get(id);
  }

  /** `PUT /sources/overpass` (spec-R226): `public` needs `acknowledgePolicy: true`; the source follows the mode. */
  configureOverpass(input: {
    mode: "off" | "public" | "custom";
    endpoint?: string | null;
    acknowledgePolicy?: boolean;
  }): SourceView {
    const at = this.deps.clock.nowIso();
    if (input.mode === "public" && input.acknowledgePolicy !== true) {
      throw new ServiceError("validation", "Acknowledge the public Overpass usage policy first", {
        fields: [{ path: "acknowledgePolicy", message: "Acknowledge the public Overpass usage policy first" }],
      });
    }
    this.deps.settings.update((c) => {
      c.osm.overpass.mode = input.mode;
      if (input.mode === "public") {
        c.osm.overpass.endpoint = "https://overpass-api.de/api/interpreter";
        c.osm.overpass.policyAcknowledgedAt = c.osm.overpass.policyAcknowledgedAt ?? at;
      } else if (input.mode === "custom") c.osm.overpass.endpoint = input.endpoint ?? null;
    });
    this.deps.store.repos.sources.setEnabled("osm_overpass", input.mode !== "off");
    return { ...this.get("osm_overpass"), disclosure: OVERPASS_DISCLOSURE };
  }

  /** `PUT /sources/npi` (spec-R246): enabling needs `acknowledge: true` (what is sent to CMS). */
  configureNpi(input: { enabled: boolean; acknowledge?: boolean }): SourceView {
    if (input.enabled && input.acknowledge !== true && !this.optedIn("npi_registry")) {
      throw new ServiceError("validation", "Acknowledge what is sent to CMS first", {
        fields: [{ path: "acknowledge", message: "Acknowledge what is sent to CMS first" }],
      });
    }
    const at = this.deps.clock.nowIso();
    this.deps.settings.update((c) => {
      c.npi.enabled = input.enabled;
      if (input.enabled) c.npi.acknowledgedAt = c.npi.acknowledgedAt ?? at;
    });
    this.deps.store.repos.sources.setEnabled("npi_registry", input.enabled);
    return this.get("npi_registry");
  }

  // ---------------------------------------------------------------- area, coverage, plan (spec-R201, R202)

  area(req: AreaRequest, cfg: Config = this.deps.settings.current()): SearchArea {
    return deriveSearchArea({
      location: req.location,
      resolved: req.resolved ?? null,
      radiusKm: req.radiusKm ?? cfg.sources.radiusKm,
    });
  }

  /** Source states for the planner: effective enablement, opt-in and whether local data exists for the area. */
  states(area: SearchArea, cfg: Config = this.deps.settings.current()): SourceState[] {
    const out: SourceState[] = [];
    for (const s of this.deps.store.repos.sources.list()) {
      if (!isSourceId(s.id)) continue;
      const optedIn = !s.optIn || this.optedIn(s.id, cfg);
      const online = s.id === "osm_overpass" || s.id === "npi_registry";
      out.push({
        id: s.id,
        enabled: s.enabled && optedIn,
        optIn: s.optIn,
        hasData: online ? true : this.#hasData(s.id, area),
      });
    }
    return out;
  }

  /**
   * "Imported for this area" (spec-R201 `not_imported`): a dataset has current records for the area's state; the OSM
   * extract has records inside the area's bbox (or its state); a user list has any record. The area requirement
   * itself (`needs_area`) is the planner's.
   */
  #hasData(id: SourceId, area: SearchArea): boolean {
    const repo = this.deps.store.repos.records;
    if (id === "csv_import") return repo.hasRecords(id);
    if (id === "osm_extract") {
      if (area.bbox)
        return repo.hasRecords(id, {
          label: area.label,
          bbox: area.bbox,
          ...(area.state ? { state: area.state } : {}),
        });
      return area.state ? repo.hasRecords(id, { label: area.label, state: area.state }) : false;
    }
    return area.state ? repo.hasRecords(id, { label: area.label, state: area.state }) : false;
  }

  plan(
    req: AreaRequest & { types?: readonly string[] },
    cfg: Config = this.deps.settings.current(),
  ): {
    plan: SourcePlan;
    area: SearchArea;
  } {
    const area = this.area(req, cfg);
    const budgets: Budgets = { ...cfg.budgets };
    const plan = planSources({
      catalogue: this.deps.catalogue.plannerCatalogue(),
      mappings: this.deps.store.repos.catalogue.listMappings(),
      sources: this.states(area, cfg),
      area,
      ...(req.types && req.types.length > 0 ? { selected: req.types } : {}),
      budgets,
      searchConfigured: cfg.search.provider !== "none",
    });
    return { plan: { ...plan, coverage: plan.coverage.map((c) => this.#annotate(c)) }, area };
  }

  /** `POST /coverage`: the same coverage as the plan for the same input (review F14). */
  coverage(req: AreaRequest & { types?: readonly string[] }): TypeCoverage[] {
    return this.plan(req).plan.coverage;
  }

  /** Coverage messages (spec-R242, R255) added to a type's coverage row. */
  #annotate(c: TypeCoverage): TypeCoverage {
    const notes: string[] = [];
    if (c.coverageNote) notes.push(c.coverageNote);
    if (c.status === "no_mapping") notes.push(NO_STRUCTURED_SOURCE);
    const srcs = new Set(c.sources.map((s) => s.sourceId));
    if (c.typeId === "church" && srcs.has("irs_bmf")) notes.push(...IRS_CAVEATS);
    if (BUSINESS_CATEGORY_TYPES.has(c.typeId) && (srcs.has("osm_extract") || srcs.has("osm_overpass"))) {
      notes.push(OSM_SMALL_BUSINESS_NOTE, OSM_ADD_PLACE);
    }
    return { ...c, notes };
  }

  // ---------------------------------------------------------------- sources-mode run body (SM6)

  /** Local sources served from SQLite (never `osm_overpass` / `npi_registry`, review F08). */
  localSource(id: SourceId, cfg: Config = this.deps.settings.current()): LocalRecordSource {
    return new LocalRecordSource(id, this.deps.store, {
      filters: () => ({ includeUnverified: cfg.sources.includeUnverified, excludeChains: cfg.sources.excludeChains }),
      ...(this.deps.localPace ? { pace: this.deps.localPace } : {}),
    });
  }

  /**
   * querying_local → querying_online → merging → persisting (spec §Source planner; SM6). Every source outcome becomes a
   * step; an online failure is a warning while any source succeeded; all failed → `failed`; no match → `empty`.
   * Persistence is one transaction (prospects + record links + dataset contacts); the run row is the caller's.
   */
  async run(input: SourcesRunInput, cfg: Config = this.deps.settings.current()): Promise<SourcesRunOutcome> {
    const { plan, area, signal } = input;
    const steps: OperationStep[] = [];
    const warnings: string[] = [];
    const out: SourcesRunOutcome = {
      status: "succeeded",
      counts: { suggested: 0, inserted: 0, duplicate: 0, skippedTrashed: 0, moreAvailable: 0 },
      prospectIds: [],
      steps,
      warnings,
      badges: {},
    };
    const cancelled = (): SourcesRunOutcome => ({
      ...out,
      status: "cancelled",
      errorKind: "cancelled",
      errorMessage: "Cancelled",
    });
    // record id → { record, matched selected types }
    const hits = new Map<number, { record: StoredRecord; typeIds: Set<string> }>();
    let succeeded = 0;
    let failed = 0;
    const note = (sourceId: string, o: SourceOutcome, n: number) => {
      if (o.kind === "ok") {
        succeeded++;
        steps.push({ step: `source ${sourceId}`, outcome: n > 0 ? "ok" : "empty", message: `${n} records` });
        for (const w of o.warnings) {
          warnings.push(`${sourceId}: ${w}`);
          steps.push({ step: `source ${sourceId}`, outcome: "warning", message: w });
        }
      } else if (o.kind === "skipped") {
        const why = SKIP_MESSAGES[o.reason];
        steps.push({ step: `source ${sourceId}`, outcome: "skipped", message: why ?? o.reason });
        // a skip the user can act on is also a warning (MS20: busy, large area, daily cap)
        if (why && o.reason !== "needs_opt_in" && o.reason !== "needs_area") warnings.push(`${sourceId}: ${why}`);
      } else {
        failed++;
        const msg = `${SOURCE_SHORT_TITLES[sourceId as SourceId] ?? sourceId}: ${o.message}`;
        steps.push({ step: `source ${sourceId}`, outcome: "error", message: msg });
        warnings.push(msg);
      }
    };
    const add = (record: StoredRecord, typeIds: readonly string[]) => {
      const h = hits.get(record.id);
      if (h) for (const t of typeIds) h.typeIds.add(t);
      else hits.set(record.id, { record, typeIds: new Set(typeIds) });
    };

    // querying_local: one snapshot of committed rows per source (spec-R258: discovery reads only committed rows)
    input.progress?.("querying_local");
    for (const l of plan.local) {
      if (signal.aborted) return cancelled();
      const res = await this.localSource(l.sourceId, cfg).queryStored(area, l.selectors, signal);
      if (signal.aborted) return cancelled();
      for (const m of res.matches.values()) add(m.record, m.typeIds);
      note(l.sourceId, res.outcome, res.matches.size);
    }

    // querying_online: Overpass first, then NPI; one request in flight per source
    input.progress?.("querying_online");
    const online: { id: "osm_overpass" | "npi_registry"; selectors: SourceSelector[] }[] = [];
    if (plan.online.overpass) online.push({ id: "osm_overpass", selectors: plan.online.overpass.selectors });
    if (plan.online.npi) {
      online.push({
        id: "npi_registry",
        selectors: plan.online.npi.tiles.flatMap((t) =>
          t.typeIds.map((typeId) => ({ typeId, selector: { taxonomy_description: t.taxonomyDescription } })),
        ),
      });
    }
    // one shared per-run budget of online calls (spec-R146; every Overpass query / NPI page takes one, review F16)
    const budget = { remaining: this.deps.settings.current().budgets.onlineSourceQueries };
    for (const o of online) {
      if (signal.aborted) return cancelled();
      const src = this.deps.online?.[o.id];
      if (!src) {
        note(o.id, { kind: "error", message: "not available in this build", retryable: false }, 0);
        continue;
      }
      let res: SourceOutcome;
      try {
        res = await src.query(area, o.selectors, signal, {
          operationId: input.operationId,
          operationKind: "discover",
          budget,
        });
      } catch (e) {
        res = { kind: "error", message: (e as Error).message, retryable: false };
      }
      if (signal.aborted) return cancelled();
      let n = 0;
      if (res.kind === "ok") {
        // online adapters persist their query runs (spec-R232); the run links the stored rows by key
        const types = [...new Set(o.selectors.map((s) => s.typeId))];
        let missing = 0;
        for (const r of res.records) {
          const stored = this.deps.store.repos.records.findByKey(r.sourceId, r.sourceKey);
          if (!stored) {
            missing++;
            continue;
          }
          const ofTypes = this.deps.store.repos.records.typesOf(stored.id).map((t) => t.orgTypeId);
          let matched = types.filter((t) => ofTypes.includes(t));
          // an online record classified by nothing yet: the selectors of this query it matches (MS20), else all
          if (matched.length === 0) {
            matched = [
              ...new Set(
                o.selectors
                  .filter((s) => matchSelector(o.id, s.selector, stored.codes ?? {}, stored.name))
                  .map((s) => s.typeId),
              ),
            ];
          }
          add(stored, matched.length > 0 ? matched : types);
          n++;
        }
        if (missing > 0) res = { ...res, warnings: [...res.warnings, `${missing} records were not stored`] };
      }
      note(o.id, res, n);
    }

    if (succeeded === 0 && failed > 0) {
      return { ...out, status: "failed", errorKind: "source_error", errorMessage: "Every source failed" };
    }
    if (hits.size === 0) {
      const typeLabels = plan.coverage.map((c) => c.label).join(", ");
      const msg = `No matching records in ${area.label} for ${typeLabels} — see coverage`;
      steps.push({ step: "merge", outcome: "empty", message: msg });
      return { ...out, status: "empty", errorMessage: msg };
    }

    // merging: classify (first selected type in catalogue order), group by record keys, order and cap (spec-R204/5)
    input.progress?.("merging");
    const order = plan.coverage.map((c) => c.typeId);
    const sourcesRows = this.deps.store.repos.sources.list();
    const precedence = precedenceOf(sourcesRows);
    const items = [...hits.values()].map((h) => ({
      recordId: h.record.id,
      record: h.record as NormalisedRecord,
      typeIds: h.typeIds,
    }));
    const groups = groupByMergeKeys(items).map((g) => {
      const typeIds = new Set(g.flatMap((m) => [...m.typeIds]));
      const type = order.find((t) => typeIds.has(t)) ?? "other";
      const best = [...g].sort(
        (a, b) =>
          (precedence.get(a.record.sourceId) ?? 50) - (precedence.get(b.record.sourceId) ?? 50) ||
          a.recordId - b.recordId,
      )[0] as (typeof g)[number];
      const hasWebsite = g.some((m) => !!m.record.website);
      const hasPhone = g.some((m) => !!m.record.phone);
      return { members: g as GroupMember[], type, name: best.record.name, rank: hasWebsite ? 0 : hasPhone ? 1 : 2 };
    });
    out.counts.suggested = groups.length;
    const byType = new Map<string, typeof groups>();
    for (const g of groups) byType.set(g.type, [...(byType.get(g.type) ?? []), g]);
    for (const list of byType.values()) list.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
    const ordered: typeof groups = [];
    const queues = order.filter((t) => byType.has(t)).map((t) => byType.get(t) as typeof groups);
    const other = byType.get("other");
    if (other && !order.includes("other")) queues.push(other);
    for (let i = 0; queues.some((q) => q.length > i); i++) {
      for (const q of queues) {
        const g = q[i];
        if (g) ordered.push(g);
      }
    }

    // persisting: one transaction
    if (signal.aborted) return cancelled();
    input.progress?.("persisting");
    const cap = cfg.sources.maxProspectsPerRun;
    const at = this.deps.clock.nowIso();
    try {
      this.deps.store.transaction((tx) => {
        let attempted = 0;
        for (const g of ordered) {
          if (out.counts.inserted >= cap) break;
          attempted++;
          const linked = tx.prospects.linkedProspects(g.members.map((m) => m.recordId))[0];
          if (linked) {
            const p = tx.prospects.get(linked.prospectId, { includeTrashed: true });
            if (p?.deletedAt) out.counts.skippedTrashed++;
            else out.counts.duplicate++;
            continue;
          }
          const r = insertGroup(tx, g.members, g.type, precedence, at, { searchRunId: input.runId });
          if (r.kind === "inserted") {
            out.counts.inserted++;
            out.prospectIds.push(r.prospectId);
            const b = [...new Set(g.members.flatMap((m) => recordBadges(m.record)))];
            if (b.length > 0) out.badges[r.prospectId] = b;
          } else if (r.trashed) out.counts.skippedTrashed++;
          else out.counts.duplicate++;
        }
        out.counts.moreAvailable = ordered.length - attempted;
        input.onCommit?.(tx, out.counts);
      }, signal);
      input.onCommitted?.();
    } catch (e) {
      input.onRolledBack?.();
      out.counts.inserted = 0;
      out.prospectIds = [];
      out.badges = {};
      if (signal.aborted) return cancelled();
      return {
        ...out,
        status: "failed",
        errorKind: "internal",
        errorMessage: `Saving the prospects failed: ${(e as Error).message}`,
      };
    }
    steps.push({
      step: "persist",
      outcome: "ok",
      message: `${out.counts.inserted} new, ${out.counts.duplicate} already in the pipeline${
        out.counts.moreAvailable > 0 ? `, ${out.counts.moreAvailable} more available in the records browser` : ""
      }`,
    });
    return out;
  }

  // ---------------------------------------------------------------- records browser and promotion (spec-R208)

  /** FTS5 query (diacritics folded by the tokenizer), type / source / area filters; vintage and publisher per row. */
  browse(f: BrowseFilter = {}): RecordView[] {
    const q = ftsQuery(f.q);
    const rows = this.deps.store.repos.records.query({
      ...(q ? { q } : {}),
      ...(f.typeIds && f.typeIds.length > 0 ? { typeIds: f.typeIds } : {}),
      ...(f.sourceIds && f.sourceIds.length > 0 ? { sourceIds: f.sourceIds } : {}),
      ...(f.area ? { area: this.area(f.area) } : {}),
      limit: Math.min(Math.max(f.limit ?? 100, 1), 1000),
      ...(f.afterId !== undefined ? { afterId: f.afterId } : {}),
    });
    const links = new Map(
      this.deps.store.repos.prospects.linkedProspects(rows.map((r) => r.id)).map((l) => [l.recordId, l.prospectId]),
    );
    return rows.map((r) => this.#recordView(r, links.get(r.id) ?? null));
  }

  record(id: number): RecordView {
    const r = this.deps.store.repos.records.get(id);
    if (!r) throw new ServiceError("not_found", `Unknown record ${id}`);
    const link = this.deps.store.repos.prospects.linkedProspects([id])[0];
    return this.#recordView(r, link?.prospectId ?? null);
  }

  #recordView(r: StoredRecord, linkedProspectId: number | null): RecordView {
    return {
      ...r,
      types: this.deps.store.repos.records.typesOf(r.id).map((t) => t.orgTypeId),
      badges: recordBadges(r),
      osm: osmBadge(r),
      statement: this.statement(r.sourceId, this.deps.store.repos.importRuns.get(r.importRunId)),
      linkedProspectId,
    };
  }

  /**
   * "Add to pipeline" (spec-R208): the record becomes a prospect under the merge rules of spec-R204; a record already
   * behind a prospect, or a dedupe key that exists, → `409 duplicate {existingId}`. PR #2 review P2-8: `createdVia`
   * names the shell (`app` by default; the MCP `records_promote` passes `agent`); the field sources stay the record's
   * own (they carry the licence).
   */
  promote(recordId: number, opts: { type?: string; createdVia?: CreatedVia } = {}): { prospectId: number } {
    const r = this.deps.store.repos.records.get(recordId);
    if (!r) throw new ServiceError("not_found", `Unknown record ${recordId}`);
    const known = new Set(this.deps.catalogue.list().map((t) => t.id));
    if (opts.type !== undefined && !known.has(opts.type)) {
      throw new ServiceError("validation", `Unknown type ${opts.type}`, {
        fields: [{ path: "type", message: "Unknown type" }],
      });
    }
    const order = this.deps.catalogue.list().map((t) => t.id);
    const types = this.deps.store.repos.records.typesOf(recordId).map((t) => t.orgTypeId);
    const type = opts.type ?? order.find((t) => types.includes(t)) ?? "other";
    const at = this.deps.clock.nowIso();
    return this.deps.store.transaction((tx) => {
      const linked = tx.prospects.linkedProspects([recordId])[0];
      if (linked) throw duplicate(linked.prospectId);
      const res = insertGroup(tx, [{ recordId, record: r }], type, precedenceOf(tx.sources.list()), at, {
        ...(opts.createdVia === "agent" ? { createdVia: "agent" as const } : {}),
      });
      if (res.kind === "duplicate") throw duplicate(res.prospectId);
      return { prospectId: res.prospectId };
    });
  }

  // ---------------------------------------------------------------- licence and attribution (spec-R241, R256)

  /** "Source: <title> (<publisher>), <vintage>. <licence>" for one record's source and import run. */
  statement(sourceId: string, run: ImportRunRow | null): SourceStatement {
    const s = this.deps.store.repos.sources.get(sourceId);
    const title = s?.title ?? sourceId;
    const publisher = s?.publisher ?? "";
    const licence = s?.licence ?? "";
    const vintage = run?.vintage ?? null;
    const text = `Source: ${title} (${publisher})${vintage ? `, ${vintage}` : ""}. ${licence}`;
    return { sourceId, title, publisher, licence, vintage, text };
  }

  /**
   * Everything shown with one prospect's records: statements per record, OSM credit and badges when OSM rows are
   * present (spec-R252), IRS caveats for church-type BMF-backed prospects (spec-R242), unverified badges.
   */
  prospectAttribution(prospectId: number): {
    statements: SourceStatement[];
    osmCredit: { text: string; url: string; note: string } | null;
    badges: { label: string; url: string }[];
    caveats: string[];
    labels: string[];
  } {
    const p = this.deps.store.repos.prospects.get(prospectId, { includeTrashed: true });
    if (!p) throw new ServiceError("not_found", `Unknown prospect ${prospectId}`);
    const statements: SourceStatement[] = [];
    const badges: { label: string; url: string }[] = [];
    const labels = new Set<string>();
    let osm = false;
    let irs = false;
    for (const l of this.deps.store.repos.prospects.recordsOf(prospectId)) {
      const r = this.deps.store.repos.records.get(l.recordId);
      if (!r) continue;
      statements.push(this.statement(r.sourceId, this.deps.store.repos.importRuns.get(r.importRunId)));
      const b = osmBadge(r);
      if (b) {
        osm = true;
        badges.push(b);
      }
      if (r.sourceId === "irs_bmf") irs = true;
      if (r.verifyFlag) labels.add(UNVERIFIED_BADGE);
    }
    return {
      statements,
      osmCredit: osm ? { text: OSM_CREDIT, url: OSM_COPYRIGHT_URL, note: OSM_VOLUNTEER_NOTE } : null,
      badges,
      caveats: irs && p.type === "church" ? [...IRS_CAVEATS] : [],
      labels: [...labels],
    };
  }

  /** The OSM credit of a results / pipeline view: present only when a listed prospect is backed by an OSM record. */
  osmCreditForProspects(prospectIds: readonly number[]): { text: string; url: string; note: string } | null {
    const srcs = prospectIds.flatMap((id) => this.deps.store.repos.prospects.recordsOf(id).map((l) => l.sourceId));
    return this.osmCreditFor(srcs);
  }

  /** The OSM credit for a view's rows: present only when at least one row is OSM-derived (spec-R252). */
  osmCreditFor(sourceIds: Iterable<string>): { text: string; url: string; note: string } | null {
    for (const s of sourceIds)
      if (isOsmSource(s)) return { text: OSM_CREDIT, url: OSM_COPYRIGHT_URL, note: OSM_VOLUNTEER_NOTE };
    return null;
  }
}

function duplicate(existingId: number): ServiceError {
  return new ServiceError("duplicate", "Already in the pipeline", { details: { existingId } });
}

/** User text → an FTS5 query: every word quoted (no operators), prefix-matched, all words required. */
export function ftsQuery(q: string | undefined): string | null {
  const words = (q ?? "")
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0)
    .slice(0, 12);
  if (words.length === 0) return null;
  return words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" ");
}

/** Registry ids the sources mode can query (not web / AI). */
export function isQueryableSource(id: RegistrySourceId | string): id is SourceId {
  return isSourceId(id);
}
