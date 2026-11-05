// spec-M23 services/discovery — plan and run discovery (SM4): web mode (search → discovery@2 → decode v2 →
// enrichment → one persistence transaction) and the disclosed AI-knowledge mode (spec-R050…R066); (A01, MS18) the
// sources mode (SM6, spec-R199…R211): the default whenever a source is ready (spec-R200), source queries, merge and
// persistence delegated to spec-M47, then the bounded official-site / feed enrichment of spec-R207 — no LLM call. A
// request without a mode and with no ready source is refused with `needs_coverage` (spec-R200, review F09). Layer S3.
import { type DiscoveredProspect, decodeDiscovery, outcomeMessage, sourcedHost } from "../../domain/decode/index.js";
import { firstWinsDuplicates, resolveProspectKey } from "../../domain/dedupe/index.js";
import { isDenylistedHost, officialSiteQuery, pickOfficialSite, sniffFeed } from "../../domain/heuristics/index.js";
import type {
  OperationReport,
  OperationStep,
  ResolvedLocation,
  RunMode,
  RunStatus,
  SearchArea,
  SearchOutcome,
  SearchResult,
} from "../../domain/model/index.js";
import { LLM_PROVIDER_HOSTS, SEARCH_PROVIDER_ORIGINS, ServiceError } from "../../domain/model/index.js";
import {
  type Estimate,
  needsConfirmation,
  type PlanDestination,
  type PlannedQuery,
  planAiKnowledge,
  planDestinations,
  planWeb,
  type SourcePlan,
  type TypeCoverage,
} from "../../domain/planner/index.js";
import { aiKnowledgePrompt, deriveSlots, discoveryPrompt } from "../../domain/prompts/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { redactAndTruncate } from "../../domain/redact/index.js";
import { collapseWhitespace } from "../../domain/text/index.js";
import { parseHttpUrl } from "../../domain/url/index.js";
import type { Clock } from "../../ports/clock.js";
import type { PageFetcher } from "../../ports/fetch.js";
import type { HtmlExtractor } from "../../ports/html.js";
import type { LlmClient } from "../../ports/llm.js";
import type { Logger } from "../../ports/logger.js";
import type { SearchProvider } from "../../ports/search.js";
import type { SearchRunRow, Store } from "../../ports/store.js";
import type { UsageLedger } from "../../ports/usage.js";
import type { CatalogueService } from "../catalogue/index.js";
import {
  LOCK_DISCOVERY,
  mapLimit,
  type OperationContext,
  type OperationManager,
  type OperationResult,
} from "../operations/index.js";
import { RunFinaliser } from "../operations/run-finaliser.js";
import { PUBLIC_OVERPASS_HOST } from "../settings/config.js";
import { type Config, type SettingsService, searchFailureMessage } from "../settings/index.js";
import type { SourcesService } from "../sources/index.js";
import { summarise, type UsageSummary } from "../usage/index.js";

export const LOCATION_REQUIRED_MESSAGE = "Enter a location";
export const WEB_MODE_NEEDS_SEARCH = "Web mode needs a search provider — configure one in Settings → Search";
export const NEEDS_COVERAGE_MESSAGE = "No source is ready for the selected types in this area";
export const NO_PROSPECTS_MESSAGE = "No prospects found";
export const AI_KNOWLEDGE_BADGE = "AI suggestion — not from a search result";
export const AI_KNOWLEDGE_DISCLOSURE =
  "AI knowledge mode: the AI suggests organisations from its own training data, not from a search result or a " +
  "dataset. Names and details may be outdated or wrong, no website is taken from the AI, and every row is marked " +
  `"${AI_KNOWLEDGE_BADGE}".`;
export const HOMEPAGE_BUDGET_MS = 2_000;

export interface DiscoveryRequest {
  location: string;
  resolved?: ResolvedLocation | null;
  types?: string[];
  mode?: RunMode | null;
  radiusKm?: number | null;
  confirm?: boolean;
}

export interface DiscoveryPlan {
  mode: RunMode | null;
  locationQuery: string;
  types: string[];
  queries: PlannedQuery[];
  estimate: Estimate;
  needsConfirmation: boolean;
  disclosure: string | null;
  coverage: TypeCoverage[];
  /** Sources mode: the local and online source queries (spec §Source planner); null in the other modes. */
  sources: Pick<SourcePlan, "local" | "online"> | null;
  /** A05 spec-R279: every host the run may contact, its egress class, purpose, request cap and what it receives. */
  destinations: PlanDestination[];
}

export type RunStart =
  | { kind: "started"; operationId: string; done: Promise<OperationResult<DiscoveryValue>> }
  | { kind: "needs_confirmation"; plan: DiscoveryPlan };

export interface DiscoveryValue {
  runId: number;
  prospectIds: number[];
  /** Sources mode: record labels per new prospect ("Unverified (2009 import)", "Matched by city — no map position"). */
  badges?: Record<number, string[]>;
}

const ZERO_ESTIMATE: Estimate = {
  searchCalls: 0,
  onlineSourceCalls: 0,
  maxEnrichmentSearches: 0,
  maxFetches: 0,
  llmCalls: 0,
  total: 0,
};

interface Candidate {
  item: DiscoveredProspect;
  location: string;
  website: string | null;
  calendarFeedUrl: string | null;
  sourceIds: string[];
  /** Sources mode: the persisted prospect the enrichment updates. */
  prospectId?: number;
}

export interface DiscoveryDeps {
  store: Store;
  clock: Clock;
  ops: OperationManager;
  usage: UsageLedger;
  settings: SettingsService;
  catalogue: CatalogueService;
  fetcher: PageFetcher;
  extractor: HtmlExtractor;
  redactor: Redactor;
  /** Sources mode (MS18); without it the service behaves as before (no ready source). */
  sources?: SourcesService;
  logger?: Logger;
}

/** Host (with a non-default port) of a configured URL, or null when it does not parse. */
function hostOfUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  const r = parseHttpUrl(u);
  return r.ok ? new URL(r.url.href).host : null;
}

/** spec-R279: the configured search and LLM provider hosts (null when not configured) — also the MCP `plan` (A05 §7.4). */
export function providerHosts(cfg: Config): { searchHost: string | null; llmHost: string | null } {
  const searchHost = cfg.search.provider === "none" ? null : hostOfUrl(SEARCH_PROVIDER_ORIGINS[cfg.search.provider]);
  const llm = cfg.llm.provider;
  const llmHost =
    llm === null ? null : llm === "openai_compatible" ? hostOfUrl(cfg.llm.baseUrl) : LLM_PROVIDER_HOSTS[llm];
  return { searchHost, llmHost };
}

/** spec-R279: the plan's destinations from the config in force (the same data the MCP consent message shows). */
export function destinationsOf(plan: Omit<DiscoveryPlan, "destinations">, cfg: Config): PlanDestination[] {
  const op = cfg.osm.overpass;
  const overpassHost =
    plan.sources?.online.overpass == null
      ? null
      : op.mode === "public"
        ? PUBLIC_OVERPASS_HOST
        : op.mode === "custom"
          ? hostOfUrl(op.endpoint)
          : null;
  const { searchHost, llmHost } = providerHosts(cfg);
  return planDestinations({
    mode: plan.mode,
    estimate: plan.estimate,
    budgets: cfg.budgets,
    overpassHost,
    npiTiles: plan.sources?.online.npi?.tiles.length ?? 0,
    searchHost,
    llmHost,
    maxRedirects: cfg.fetch.maxRedirects,
  });
}

/** The text a run puts into queries and the area label: a resolved candidate's short name, else the typed text. */
export function locationQueryOf(req: Pick<DiscoveryRequest, "location" | "resolved">): string {
  const short = req.resolved?.short_name?.trim();
  return short ? short : collapseWhitespace(req.location ?? "");
}

export class DiscoveryService {
  constructor(protected readonly deps: DiscoveryDeps) {}

  /** spec-R050: the plan and estimate, without any network call; A05 spec-R279: with its destinations. */
  plan(req: DiscoveryRequest): DiscoveryPlan {
    const plan = this.#plan(req);
    return { ...plan, destinations: destinationsOf(plan, this.deps.settings.current()) };
  }

  #plan(req: DiscoveryRequest): Omit<DiscoveryPlan, "destinations"> {
    const locationQuery = locationQueryOf(req);
    if (collapseWhitespace(req.location ?? "") === "" && !req.resolved) {
      throw new ServiceError("validation", LOCATION_REQUIRED_MESSAGE, {
        fields: [{ path: "location", message: LOCATION_REQUIRED_MESSAGE }],
      });
    }
    const cfg = this.deps.settings.current();
    const types = [...new Set(req.types ?? [])];
    const known = new Set(this.deps.catalogue.list().map((t) => t.id));
    const unknown = types.filter((t) => !known.has(t));
    if (unknown.length > 0) {
      throw new ServiceError("validation", `Unknown type ${unknown.join(", ")}`, {
        fields: [{ path: "types", message: "Unknown type" }],
      });
    }
    const mode = req.mode ?? this.defaultMode(req, cfg);
    const base = { locationQuery, types, coverage: this.coverage(req, cfg), sources: null };
    if (mode === "web") {
      const p = planWeb(this.deps.catalogue.plannerCatalogue(), types, locationQuery, cfg.budgets);
      return {
        ...base,
        mode,
        queries: p.queries,
        estimate: p.estimate,
        needsConfirmation: needsConfirmation(p.estimate, cfg.budgets),
        disclosure: null,
      };
    }
    if (mode === "ai_knowledge") {
      const p = planAiKnowledge();
      return {
        ...base,
        mode,
        queries: [],
        estimate: p.estimate,
        needsConfirmation: needsConfirmation(p.estimate, cfg.budgets),
        disclosure: AI_KNOWLEDGE_DISCLOSURE,
      };
    }
    return this.planOther(mode, req, base, cfg);
  }

  #sourcePlan(req: DiscoveryRequest, cfg: Config) {
    if (!this.deps.sources) return null;
    return this.deps.sources.plan(
      {
        location: req.location,
        resolved: req.resolved ?? null,
        ...(req.radiusKm !== undefined ? { radiusKm: req.radiusKm } : {}),
        ...(req.types ? { types: req.types } : {}),
      },
      cfg,
    );
  }

  /** spec-R053 / R200: `sources` whenever a source is ready; otherwise no mode — never web or AI implicitly. */
  protected defaultMode(req: DiscoveryRequest, cfg: Config): RunMode | null {
    return this.#sourcePlan(req, cfg)?.plan.mode ?? null;
  }

  /** Per-type coverage (spec-R201): shown with every plan. */
  protected coverage(req: DiscoveryRequest, cfg: Config): TypeCoverage[] {
    return this.#sourcePlan(req, cfg)?.plan.coverage ?? [];
  }

  /** Sources mode and `mode: null`. */
  protected planOther(
    mode: RunMode | null,
    req: DiscoveryRequest,
    base: Pick<DiscoveryPlan, "locationQuery" | "types" | "coverage">,
    cfg: Config,
  ): Omit<DiscoveryPlan, "destinations"> {
    if (mode === "sources") {
      const sp = this.#sourcePlan(req, cfg);
      if (!sp || sp.plan.mode === null)
        throw new ServiceError("needs_coverage", NEEDS_COVERAGE_MESSAGE, { details: { coverage: base.coverage } });
      return {
        ...base,
        mode: "sources",
        queries: [],
        estimate: sp.plan.estimate,
        needsConfirmation: needsConfirmation(sp.plan.estimate, cfg.budgets),
        disclosure: null,
        sources: { local: sp.plan.local, online: sp.plan.online },
      };
    }
    return {
      ...base,
      mode: null,
      queries: [],
      estimate: ZERO_ESTIMATE,
      needsConfirmation: false,
      disclosure: null,
      sources: null,
    };
  }

  /**
   * Starts a run (spec-R052…R054): the plan is recomputed here (a client plan is never trusted); a plan above the
   * threshold without `confirm` → `needs_confirmation` with nothing spent; configuration problems are refused before
   * any call (spec-R030, R112); one discovery at a time (spec-R065, 409).
   */
  async run(req: DiscoveryRequest): Promise<RunStart> {
    const plan = this.plan(req);
    if (plan.mode === null) {
      throw new ServiceError("needs_coverage", NEEDS_COVERAGE_MESSAGE, { details: { coverage: plan.coverage } });
    }
    const cfg = this.deps.settings.current();
    if (plan.mode === "web" || plan.mode === "ai_knowledge") return this.#startLlmRun(req, plan, cfg);
    return this.startOther(req, plan, cfg);
  }

  /** Sources-mode runs (SM6): no LLM, no profile needed; the search provider only for the enrichment. */
  protected async startOther(req: DiscoveryRequest, plan: DiscoveryPlan, cfg: Config): Promise<RunStart> {
    const sources = this.deps.sources;
    const sp = this.#sourcePlan(req, cfg);
    if (plan.mode !== "sources" || !sources || !sp || sp.plan.mode === null) {
      throw new ServiceError("needs_coverage", NEEDS_COVERAGE_MESSAGE, { details: { coverage: plan.coverage } });
    }
    if (plan.needsConfirmation && req.confirm !== true) return { kind: "needs_confirmation", plan };
    const s = await this.deps.settings.search();
    const search = s.ok ? { provider: s.provider, id: s.id } : null;
    const { operationId, done } = this.deps.ops.start(
      "discover",
      (ctx) => this.#runSources(ctx, req, plan, sp.plan, sp.area, cfg, sources, search),
      { locks: [LOCK_DISCOVERY] },
    );
    return { kind: "started", operationId, done };
  }

  async #runSources(
    ctx: OperationContext,
    req: DiscoveryRequest,
    plan: DiscoveryPlan,
    sourcePlan: SourcePlan,
    area: SearchArea,
    cfg: Config,
    sources: SourcesService,
    search: { provider: SearchProvider; id: string } | null,
  ): Promise<OperationResult<DiscoveryValue>> {
    const { store, clock } = this.deps;
    const queried = [
      ...sourcePlan.local.map((l) => l.sourceId),
      ...(sourcePlan.online.overpass ? ["osm_overpass"] : []),
      ...(sourcePlan.online.npi ? ["npi_registry"] : []),
    ];
    const counts = {
      planned: 0,
      suggested: 0,
      inserted: 0,
      duplicate: 0,
      rejected: 0,
      skippedTrashed: 0,
      moreAvailable: 0,
    };
    const runId = store.repos.runs.start({
      operationId: ctx.id,
      locationInput: collapseWhitespace(req.location ?? "") || plan.locationQuery,
      locationQuery: plan.locationQuery,
      locationResolved: req.resolved ? { ...req.resolved } : null,
      types: plan.types,
      mode: "sources",
      sources: queried,
      searchProvider: null,
      llmProvider: null,
      llmModel: null,
      promptVersion: null,
      planned: 0,
    });
    const run = new RunFinaliser();
    const finalise = (status: Exclude<RunStatus, "running">, f: { errorKind?: string; errorMessage?: string } = {}) =>
      run.now(() => store.repos.runs.finish(runId, status, { ...counts, ...f }, clock.nowIso()));
    const onAbort = () =>
      ctx.signal.reason === "timeout"
        ? finalise("failed", { errorKind: "timeout", errorMessage: "Timed out" })
        : finalise("cancelled", { errorKind: "cancelled", errorMessage: "Cancelled" });
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const steps: OperationStep[] = [];
    const warnings: string[] = [];
    const report = (status: OperationReport["status"], error?: OperationReport["error"]): OperationReport => {
      const r: OperationReport = { status, counts: { ...counts, runId }, steps, warnings };
      if (error) r.error = error;
      return r;
    };
    ctx.progress("planned", { mode: "sources", sources: queried });
    try {
      const out = await sources.run(
        {
          plan: sourcePlan,
          area,
          types: plan.types,
          runId,
          operationId: ctx.id,
          signal: ctx.signal,
          progress: (phase, data) => ctx.progress(phase, data),
          onCommit: (tx, c) => {
            Object.assign(counts, c);
            run.inTransaction(() => tx.runs.finish(runId, "succeeded", { ...counts }, clock.nowIso()));
          },
          onCommitted: () => run.committed(),
          onRolledBack: () => run.rolledBack(),
        },
        cfg,
      );
      steps.push(...out.steps);
      warnings.push(...out.warnings);
      if (out.status !== "succeeded") {
        Object.assign(counts, { ...out.counts, inserted: 0 });
        const msg = redactAndTruncate(this.deps.redactor, out.errorMessage ?? out.status);
        if (out.status === "cancelled") {
          finalise("cancelled", { errorKind: "cancelled", errorMessage: "Cancelled" });
          return {
            report: report("cancelled", { kind: "cancelled", message: "Cancelled" }),
            value: { runId, prospectIds: [] },
          };
        }
        if (out.status === "empty") {
          finalise("empty", { errorMessage: msg });
          const r = report("empty");
          r.steps.push({ step: "discover", outcome: "empty", message: msg });
          return { report: r, value: { runId, prospectIds: [] } };
        }
        finalise("failed", { errorKind: out.errorKind ?? "provider_error", errorMessage: msg });
        return {
          report: report("failed", { kind: "provider_error", message: msg }),
          value: { runId, prospectIds: [] },
        };
      }

      // ---------------------------------------------------------------- enriching (spec-R207; after the commit)
      const fresh = out.prospectIds
        .map((id) => store.repos.prospects.get(id))
        .filter((p): p is NonNullable<typeof p> => p !== null)
        .filter((p) => p.website !== null || search !== null)
        .map(
          (p): Candidate => ({
            item: { name: p.name } as DiscoveredProspect,
            location: p.location ?? "",
            website: p.website,
            calendarFeedUrl: null,
            sourceIds: [],
            prospectId: p.id,
          }),
        );
      if (fresh.length > 0 && !ctx.signal.aborted) {
        const searched = await this.#enrich(
          ctx,
          search?.provider ?? null,
          search?.id ?? null,
          fresh,
          plan.locationQuery,
          cfg,
          runId,
          steps,
          warnings,
        );
        // every write checks the signal (spec-R141, review A02 F4): a late adapter answer after a cancel is dropped;
        // the patches are applied in one transaction fenced by the signal
        if (!ctx.signal.aborted) {
          try {
            store.transaction((tx) => {
              if (searched && search) tx.runs.setSearchProvider(runId, search.id);
              const at = clock.nowIso();
              for (const c of fresh) {
                const p = c.prospectId !== undefined ? tx.prospects.get(c.prospectId) : null;
                if (!p) continue;
                const patch: Parameters<typeof tx.prospects.update>[1] = {};
                if (p.website === null && c.website) {
                  patch.website = c.website;
                  patch.fieldSources = { ...p.fieldSources, website: "web_search" };
                }
                if (p.calendarFeedUrl === null && c.calendarFeedUrl) patch.calendarFeedUrl = c.calendarFeedUrl;
                if (Object.keys(patch).length > 0) tx.prospects.update(p.id, patch, at);
              }
            }, ctx.signal);
          } catch (e) {
            if (!ctx.signal.aborted) throw e;
          }
        }
        if (ctx.signal.aborted) steps.push({ step: "enrich", outcome: "cancelled", message: "Enrichment cancelled" });
      }
      const r = report("succeeded");
      const value: DiscoveryValue = { runId, prospectIds: out.prospectIds, badges: out.badges };
      return { report: r, value };
    } catch (e) {
      if (ctx.signal.aborted && !run.done) {
        finalise("cancelled", { errorKind: "cancelled", errorMessage: "Cancelled" });
        return {
          report: report("cancelled", { kind: "cancelled", message: "Cancelled" }),
          value: { runId, prospectIds: [] },
        };
      }
      throw e;
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      if (!run.done) finalise("failed", { errorKind: "internal", errorMessage: "Run ended unexpectedly" });
    }
  }

  /** spec-R066: runs left `running` at startup become `failed` / `interrupted`. */
  recoverInterrupted(): number {
    return this.deps.store.repos.runs.failRunning(this.deps.clock.nowIso());
  }

  /** Run history with spend (spec-R054). */
  history(limit = 50, before?: { startedAt: string; id: number }): (SearchRunRow & { spend: UsageSummary })[] {
    return this.deps.store.repos.runs
      .list(Math.min(Math.max(limit, 1), 500), before)
      .map((r) => ({ ...r, spend: summarise(this.deps.store.repos.usage.forOperation(r.operationId)) }));
  }

  async #startLlmRun(req: DiscoveryRequest, plan: DiscoveryPlan, cfg: Config): Promise<RunStart> {
    this.deps.settings.requireProfile();
    let search: SearchProvider | null = null;
    let searchId: string | null = null;
    if (plan.mode === "web") {
      const s = await this.deps.settings.search();
      if (!s.ok) throw new ServiceError("config_error", s.reason === "missing_cx" ? s.message : WEB_MODE_NEEDS_SEARCH);
      search = s.provider;
      searchId = s.id;
    }
    const llm = await this.deps.settings.llm();
    if (!llm.ok) throw new ServiceError("config_error", llm.message);
    if (plan.needsConfirmation && req.confirm !== true) return { kind: "needs_confirmation", plan };
    const { operationId, done } = this.deps.ops.start(
      "discover",
      (ctx) => this.#runLlm(ctx, req, plan, cfg, { search, searchId, client: llm.client, provider: llm.provider }),
      { locks: [LOCK_DISCOVERY] },
    );
    return { kind: "started", operationId, done };
  }

  async #runLlm(
    ctx: OperationContext,
    req: DiscoveryRequest,
    plan: DiscoveryPlan,
    cfg: Config,
    p: {
      search: SearchProvider | null;
      searchId: string | null;
      client: LlmClient;
      provider: string;
    },
  ): Promise<OperationResult<DiscoveryValue>> {
    const { store, clock } = this.deps;
    const mode = plan.mode as "web" | "ai_knowledge";
    const steps: OperationStep[] = [];
    const warnings: string[] = [];
    const counts = {
      planned: plan.queries.length,
      suggested: 0,
      inserted: 0,
      duplicate: 0,
      rejected: 0,
      skippedTrashed: 0,
    };
    const runId = store.repos.runs.start({
      operationId: ctx.id,
      locationInput: collapseWhitespace(req.location ?? "") || plan.locationQuery,
      locationQuery: plan.locationQuery,
      locationResolved: req.resolved ? { ...req.resolved } : null,
      types: plan.types,
      mode,
      sources: [],
      searchProvider: mode === "web" ? p.searchId : null,
      llmProvider: p.provider,
      llmModel: cfg.llm.model,
      promptVersion: mode === "web" ? "discovery@2" : "discovery_ai_knowledge@2",
      planned: counts.planned,
    });
    // Finalised exactly once, in every outcome (spec-R054); an abort finalises at once so a hung adapter cannot leave
    // the row `running` — later writes are fenced by the aborted signal.
    const run = new RunFinaliser();
    const finalise = (status: Exclude<RunStatus, "running">, f: { errorKind?: string; errorMessage?: string } = {}) =>
      run.now(() => store.repos.runs.finish(runId, status, { ...counts, ...f }, clock.nowIso()));
    const onAbort = () =>
      ctx.signal.reason === "timeout"
        ? finalise("failed", { errorKind: "timeout", errorMessage: "Timed out" })
        : finalise("cancelled", { errorKind: "cancelled", errorMessage: "Cancelled" });
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const report = (
      status: OperationReport["status"],
      error?: OperationReport["error"],
    ): OperationResult<DiscoveryValue> => {
      const r: OperationReport = { status, counts: { ...counts, runId }, steps, warnings };
      if (error) r.error = error;
      return { report: r, value: { runId, prospectIds: [] } };
    };
    const fail = (kind: NonNullable<OperationReport["error"]>["kind"], message: string, step: string) => {
      const msg = redactAndTruncate(this.deps.redactor, message);
      steps.push({ step, outcome: kind === "cancelled" ? "cancelled" : "error", message: msg });
      if (kind === "cancelled") finalise("cancelled", { errorKind: "cancelled", errorMessage: "Cancelled" });
      else finalise("failed", { errorKind: kind, errorMessage: msg });
      return report(kind === "cancelled" ? "cancelled" : "failed", { kind, message: msg });
    };
    ctx.progress("planned", { queries: plan.queries.length, mode });

    try {
      // ---------------------------------------------------------------- searching (web)
      let results: SearchResult[] = [];
      if (mode === "web" && p.search) {
        const searched = await this.#search(ctx, p.search, p.searchId as string, plan.queries, cfg, runId);
        results = searched.results;
        for (const f of searched.failures) {
          steps.push({ step: `search: ${f.query}`, outcome: "error", message: f.message });
          warnings.push(f.message);
        }
        if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "search");
        if (searched.failures.length === plan.queries.length && plan.queries.length > 0) {
          warnings.length = 0;
          return fail("provider_error", searched.failures[0]?.message ?? "Web search failed", "search");
        }
        if (results.length === 0) {
          const msg = `Web search returned no results for ${plan.locationQuery}`;
          steps.push({ step: "search", outcome: "empty", message: msg });
          finalise("empty");
          return report("empty");
        }
        steps.push({
          step: "search",
          outcome: "ok",
          message: `${results.length} results from ${plan.queries.length} queries`,
        });
      }

      // ---------------------------------------------------------------- extracting
      ctx.progress("extracting");
      const slots = deriveSlots(cfg.business, this.deps.catalogue.promptCatalogue(), {
        location: plan.locationQuery,
        selected: plan.types,
      });
      const prompt =
        mode === "web"
          ? discoveryPrompt(
              slots,
              results.map((r) => ({
                id: r.id,
                kind: r.kind,
                provider: r.provider,
                query: r.query,
                title: r.title,
                snippet: r.snippet,
                url: r.url,
              })),
            )
          : aiKnowledgePrompt(slots);
      this.deps.logger?.verbose("discovery.prompt", { system: prompt.system, user: prompt.user });
      const started = clock.now().getTime();
      const base = {
        promptId: prompt.promptId,
        system: prompt.system,
        user: prompt.user,
        signal: ctx.signal,
        timeoutMs: cfg.llm.timeoutMs,
        maxOutputTokens: cfg.llm.maxOutputTokens,
      };
      const call = await p.client.complete(
        cfg.llm.temperature === null ? base : { ...base, temperature: cfg.llm.temperature },
      );
      const decoded = decodeDiscovery(call, {
        provider: p.provider,
        aborted: ctx.signal.aborted,
        typeIds: this.deps.catalogue.offeredTypeIds(),
        sourcedHosts: new Set(
          results.map((r) => (r.url ? sourcedHost(r.url) : null)).filter((h): h is string => h !== null),
        ),
        resultIds: new Set(results.map((r) => r.id)),
        mode,
      });
      this.deps.settings.recordLlmUsage(
        ctx.id,
        "discover",
        p.provider,
        call,
        decoded.kind === "ok" || decoded.kind === "empty",
        started,
        ctx.signal.aborted,
        { searchRunId: runId },
      );
      if (decoded.kind === "cancelled" || ctx.signal.aborted) return fail("cancelled", "Cancelled", "extract");
      if (decoded.kind !== "ok" && decoded.kind !== "empty") {
        const kind =
          decoded.kind === "config_error"
            ? "config_error"
            : decoded.kind === "provider_error"
              ? "provider_error"
              : "unparseable";
        return fail(kind, outcomeMessage(decoded), "extract");
      }
      if (decoded.kind === "empty") {
        steps.push({ step: "extract", outcome: "empty", message: NO_PROSPECTS_MESSAGE });
        finalise("empty");
        return report("empty");
      }
      counts.suggested = decoded.items.length;
      counts.rejected = decoded.rejected;
      steps.push({
        step: "extract",
        outcome: decoded.rejected > 0 ? "warning" : "ok",
        message: `${decoded.items.length} suggested, ${decoded.rejected} skipped (invalid)`,
      });
      if (decoded.rejected > 0) warnings.push(`${decoded.rejected} AI item(s) skipped as invalid`);

      // ---------------------------------------------------------------- dedupe within the run (first wins, sources merged)
      // Same key semantics as the store (D045: website keys name-gated); the first item wins, later duplicates only
      // add their source ids.
      const all: Candidate[] = decoded.items.map((item) => ({
        item,
        location: item.location ?? plan.locationQuery,
        website: mode === "web" ? item.website : null,
        calendarFeedUrl: null,
        sourceIds: mode === "web" ? item.source_ids : [],
      }));
      const dupOf = firstWinsDuplicates(
        all.map((c) => ({ website: c.website, name: c.item.name, location: c.location })),
      );
      const unique: Candidate[] = [];
      all.forEach((c, i) => {
        const j = dupOf[i] as number;
        if (j < 0) unique.push(c);
        else {
          const prev = all[j] as Candidate;
          prev.sourceIds = [...new Set([...prev.sourceIds, ...c.sourceIds])];
        }
      });
      const fresh: Candidate[] = [];
      for (const c of unique) {
        const { existing: hit } = resolveProspectKey(
          { website: c.website, name: c.item.name, location: c.location },
          (k) => store.repos.prospects.findByDedupeKey(k),
        );
        if (hit === null) fresh.push(c);
        else if (hit.deletedAt === null) counts.duplicate++;
        else counts.skippedTrashed++;
      }

      // ---------------------------------------------------------------- enriching (web only, spec-R061)
      if (mode === "web" && p.search && fresh.length > 0) {
        await this.#enrich(ctx, p.search, p.searchId, fresh, plan.locationQuery, cfg, runId, steps, warnings);
        if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "enrich");
      }

      // ---------------------------------------------------------------- persisting (one transaction, spec-R063)
      ctx.progress("persisting");
      const now = clock.nowIso();
      const resultById = new Map(results.map((r) => [r.id, r]));
      const prospectIds: number[] = [];
      try {
        store.transaction((tx) => {
          const out = { inserted: 0, duplicate: 0, skippedTrashed: 0 };
          for (const c of fresh) {
            const resolved = resolveProspectKey({ website: c.website, name: c.item.name, location: c.location }, (k) =>
              tx.prospects.findByDedupeKey(k),
            );
            if (resolved.existing) {
              if (resolved.existing.deletedAt) out.skippedTrashed++;
              else out.duplicate++;
              continue;
            }
            const dedupeKey = resolved.key;
            const id = tx.prospects.insertIfNew(
              {
                name: c.item.name,
                type: c.item.type,
                location: c.location,
                description: c.item.description,
                eventName: c.item.event_name,
                eventDate: c.item.event_date,
                eventDateText: c.item.event_date_text,
                website: c.website,
                calendarFeedUrl: c.calendarFeedUrl,
                mainEmail: null,
                mainPhone: null,
                address: null,
                provenance: mode === "web" ? "web_search" : "ai_knowledge",
                fieldSources: {},
                searchRunId: runId,
                dedupeKey,
              },
              now,
            );
            if (id === null) {
              const hit = tx.prospects.findByDedupeKey(dedupeKey);
              if (hit?.deletedAt) out.skippedTrashed++;
              else out.duplicate++;
              continue;
            }
            out.inserted++;
            prospectIds.push(id);
            const sources = c.sourceIds
              .map((sid) => resultById.get(sid))
              .filter((r): r is SearchResult => r !== undefined && r.url !== null)
              .map((r) => ({
                url: r.url as string,
                title: r.title || null,
                snippet: r.snippet || null,
                kind: r.kind,
                provider: r.provider,
                retrievedAt: r.retrievedAt,
              }));
            if (sources.length > 0) tx.prospects.addSources(id, runId, sources);
          }
          counts.inserted = out.inserted;
          counts.duplicate += out.duplicate;
          counts.skippedTrashed += out.skippedTrashed;
          run.inTransaction(() => tx.runs.finish(runId, "succeeded", { ...counts }, clock.nowIso()));
          return out;
        }, ctx.signal);
        run.committed();
      } catch (e) {
        run.rolledBack();
        counts.inserted = 0;
        prospectIds.length = 0;
        if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "persist");
        const msg = e instanceof Error ? e.message : String(e);
        return fail("internal", `Saving the prospects failed: ${msg}`, "persist");
      }
      const skipped = counts.duplicate + counts.skippedTrashed;
      steps.push({
        step: "persist",
        outcome: "ok",
        message: `${counts.inserted} saved, ${skipped} skipped${counts.rejected > 0 ? `, ${counts.rejected} invalid` : ""}`,
      });
      const r = report("succeeded");
      r.value = { runId, prospectIds };
      return r;
    } catch (e) {
      if (ctx.signal.aborted) return fail("cancelled", "Cancelled", "discover");
      throw e;
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      if (!run.done && !ctx.signal.aborted)
        finalise("failed", { errorKind: "internal", errorMessage: "Run ended unexpectedly" });
    }
  }

  /** Searches with concurrency ≤ budgets.concurrency; results numbered R1..Rn in plan order (spec-R055, R058). */
  async #search(
    ctx: OperationContext,
    provider: SearchProvider,
    providerId: string,
    queries: readonly PlannedQuery[],
    cfg: Config,
    runId: number,
  ): Promise<{ results: SearchResult[]; failures: { query: string; message: string }[] }> {
    let done = 0;
    const outcomes = await mapLimit(
      queries,
      cfg.budgets.concurrency,
      async (q) => {
        const started = this.deps.clock.now().getTime();
        const out: SearchOutcome = await provider.search({
          query: q.text,
          num: cfg.search.resultsPerQuery,
          maxResults: cfg.search.maxNormalisedResultsPerQuery,
          idStart: 1,
          signal: ctx.signal,
        });
        this.deps.settings.noteSearchOutcome(providerId, out);
        this.deps.usage.record({
          operationId: ctx.id,
          operationKind: "discover",
          service: "search",
          provider: providerId,
          outcome: out.kind === "ok" || out.kind === "empty" ? "ok" : out.kind === "cancelled" ? "cancelled" : "error",
          searchRunId: runId,
          durationMs: this.deps.clock.now().getTime() - started,
        });
        ctx.progress("searched", { i: ++done, n: queries.length });
        return out;
      },
      ctx.signal,
    );
    const results: SearchResult[] = [];
    const failures: { query: string; message: string }[] = [];
    outcomes.forEach((out, i) => {
      const query = queries[i]?.text ?? "";
      if (!out || out.kind === "cancelled") return;
      if (out.kind === "ok") results.push(...out.results);
      else if (out.kind !== "empty")
        failures.push({ query, message: searchFailureMessage(out, providerId, this.deps.redactor) });
    });
    results.forEach((r, i) => {
      r.id = `R${i + 1}`;
    });
    return { results, failures };
  }

  /**
   * Enrichment (spec-R061): new candidates in LLM order up to `budgets.enrichmentLookups` — official-site query when
   * the website is null or denylisted (accept score > 3, host not denylisted), then the homepage through the fetch
   * gate for the feed sniff (the feed is stored, never fetched). Candidates beyond the budget are recorded as
   * `skipped_budget`. Per-prospect failures become warnings.
   */
  async #enrich(
    ctx: OperationContext,
    provider: SearchProvider | null,
    providerId: string | null,
    fresh: Candidate[],
    locationQuery: string,
    cfg: Config,
    runId: number,
    steps: OperationStep[],
    warnings: string[],
  ): Promise<boolean> {
    const budget = cfg.budgets.enrichmentLookups;
    const inBudget = fresh.slice(0, budget);
    let searched = false;
    for (const c of fresh.slice(budget)) {
      const needsSearch = !c.website || isDenylistedHost(sourcedHost(c.website) ?? "");
      if (needsSearch && (!provider || !providerId)) continue;
      this.deps.usage.record({
        operationId: ctx.id,
        operationKind: "enrich",
        service: needsSearch ? "search" : "fetch",
        provider: needsSearch ? (providerId as string) : (sourcedHost(c.website as string) ?? "unknown"),
        outcome: "skipped_budget",
        searchRunId: runId,
      });
    }
    let done = 0;
    await mapLimit(
      inBudget,
      cfg.budgets.concurrency,
      async (c) => {
        try {
          const host = c.website ? sourcedHost(c.website) : null;
          if ((!c.website || (host && isDenylistedHost(host))) && provider && providerId) {
            searched = true;
            const out = await provider.search({
              query: officialSiteQuery(c.item.name, locationQuery),
              num: 5,
              maxResults: cfg.search.maxNormalisedResultsPerQuery,
              idStart: 1,
              signal: ctx.signal,
            });
            this.deps.settings.noteSearchOutcome(providerId, out);
            this.deps.usage.record({
              operationId: ctx.id,
              operationKind: "enrich",
              service: "search",
              provider: providerId,
              outcome:
                out.kind === "ok" || out.kind === "empty" ? "ok" : out.kind === "cancelled" ? "cancelled" : "error",
              searchRunId: runId,
            });
            if (out.kind === "ok") {
              const best = pickOfficialSite(c.item.name, out.results);
              if (best) c.website = best.url;
            } else if (out.kind !== "empty" && out.kind !== "cancelled") {
              const msg = `${c.item.name}: ${searchFailureMessage(out, providerId, this.deps.redactor)}`;
              steps.push({ step: "enrich", outcome: "warning", message: msg });
              warnings.push(msg);
            }
          }
          if (ctx.signal.aborted) return;
          const site = c.website ? parseHttpUrl(c.website) : null;
          if (site?.ok && !isDenylistedHost(site.url.host.value)) {
            const page = await this.deps.fetcher.fetch(
              site.url.href,
              {
                maxBytes: cfg.fetch.maxBytes,
                maxRedirects: cfg.fetch.maxRedirects,
                connectTimeoutMs: cfg.fetch.connectTimeoutMs,
                totalTimeoutMs: cfg.fetch.totalTimeoutMs,
              },
              ctx.signal,
              { operationId: ctx.id, operationKind: "enrich", searchRunId: runId },
            );
            if (page.kind === "ok") {
              const ex = await this.deps.extractor.extract(
                page.body,
                {
                  maxInputChars: cfg.fetch.maxBytes,
                  maxChars: cfg.fetch.perPageTextChars,
                  budgetMs: HOMEPAGE_BUDGET_MS,
                },
                ctx.signal,
              );
              if (ex.kind === "ok") c.calendarFeedUrl = sniffFeed(page.finalUrl, ex.page.links);
              else if (ex.error !== "cancelled") {
                const msg = `${c.item.name}: homepage skipped (${ex.error})`;
                steps.push({ step: "enrich", outcome: "warning", message: msg });
                warnings.push(msg);
              }
            } else if (!(page.kind === "error" && page.error === "cancelled")) {
              const why = page.kind === "blocked" ? `blocked: ${page.reason}` : `${page.error}: ${page.message}`;
              const msg = `${c.item.name}: homepage not read (${redactAndTruncate(this.deps.redactor, why, 200)})`;
              steps.push({ step: "enrich", outcome: "warning", message: msg });
              warnings.push(msg);
            }
          }
        } finally {
          ctx.progress("enriching", { i: ++done, n: inBudget.length });
        }
      },
      ctx.signal,
    );
    return searched;
  }
}
