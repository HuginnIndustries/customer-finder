// A06 D066 agent/plan — plan computation (A05 §7.1, §7.2, §7.4, §8.1; D052; moved from mcp/plan and mcp/tokens in
// MS22a): what each of the five egress actions would send, to which host, how often — computed locally from the config
// in force and the request, without any network call (T-MCP-13). `discover` (sources mode only) is the CLI's plan
// (`DiscoveryService.plan`, spec-R050 / R279); the other four come from the pure planner builders (domain/planner
// `geocodePlan` … `osmImportPlan`).
// MS21d (spec-R268): `computePlan` also returns the normalised request the egress tool will run and the fingerprint of
// the opt-ins and endpoints in force; the `plan` tool stores both behind a plan token (the host's `AgentPlans`: the
// MCP shell's plan-token store), and the egress tools call `computePlan` again at execution for the drift check
// (`planDrift`).
// Review R1 / R17: the fingerprint also covers everything else that changes what is sent — `network.contact` (the
// User-Agent), `fetch.maxRedirects`, and for contacts_find the exact website URL, the prospect's name and location
// (sent to the search provider and the AI), where the website came from and the business profile (sent to the AI).
import { createHash } from "node:crypto";
import { z } from "zod";
import type { App } from "../app/container.js";
import { contactQueries } from "../domain/heuristics/index.js";
import { type EgressMode, ServiceError } from "../domain/model/index.js";
import { extractUrl } from "../domain/osm/index.js";
import {
  type ActionDestination,
  type ActionPlan,
  type AgentWebsite,
  contactsFindPlan,
  datasetImportPlan,
  type Estimate,
  geocodePlan,
  needsConfirmation,
  osmImportPlan,
  type PlannedWebsite,
  redirectWarning,
} from "../domain/planner/index.js";
import { normaliseWebsite, parseHttpUrl } from "../domain/url/index.js";
import type { ProspectRow } from "../ports/store.js";
import { DatasetsService } from "../services/datasets/index.js";
import type { DiscoveryRequest } from "../services/discovery/index.js";
import { providerHosts } from "../services/discovery/index.js";
import { GeocodeService } from "../services/geocode/index.js";
import { IdSchema, type PlanSchema, ResolvedLocationSchema, typeCoverage } from "./schemas.js";

/** §7.2: how long a plan token stays valid (the egress tool descriptions promise it; the host's store enforces it). */
export const PLAN_TOKEN_TTL_MS = 600_000;
export const PLAN_CHANGED_MESSAGE = "The plan changed — plan again";

const typeIds = z.array(z.string().min(1).max(40)).max(50);

/** The five request shapes of §8.1 (strict: an unknown key, or a key of another action, is a validation error). */
export const PlanRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("geocode"), text: z.string().min(1).max(300) }),
  z.strictObject({
    action: z.literal("discover"),
    location: z.string().min(1).max(300),
    resolved: ResolvedLocationSchema.optional(),
    types: typeIds.optional(),
    radiusKm: z.number().min(0.5).max(100).optional(),
  }),
  z.strictObject({ action: z.literal("contacts_find"), prospectId: IdSchema }),
  z.strictObject({
    action: z.literal("datasets_import"),
    source: z.string().min(1).max(40),
    states: z.array(z.string().min(1).max(40)).min(1).max(60),
  }),
  z.strictObject({ action: z.literal("osm_import"), region: z.string().min(1).max(200) }),
]);
export type PlanInput = z.infer<typeof PlanRequestSchema>;

/**
 * The advertised `inputSchema` of `plan`: ONE flat object (action enum + every action's fields, optional). A
 * top-level `oneOf` is collapsed to "no parameters" by Hermes's schema normaliser and is refused by OpenAI-style
 * function calling (smoke test, BUILD-LOG §Client smoke), so the per-action rules are checked by `toPlanRequest`.
 */
export const PlanInputSchema = z.strictObject({
  action: z
    .enum(["geocode", "discover", "contacts_find", "datasets_import", "osm_import"])
    .describe("The egress tool to plan"),
  text: z.string().min(1).max(300).optional().describe("geocode: the location text to look up"),
  location: z.string().min(1).max(300).optional().describe("discover: the location text"),
  resolved: ResolvedLocationSchema.optional().describe("discover: a location returned by geocode"),
  types: typeIds.optional().describe("discover: organisation type ids (types_list)"),
  radiusKm: z.number().min(0.5).max(100).optional().describe("discover: search radius around the location"),
  prospectId: IdSchema.optional().describe("contacts_find: the prospect id"),
  source: z.string().min(1).max(40).optional().describe("datasets_import: the dataset source id (sources_list)"),
  states: z.array(z.string().min(1).max(40)).min(1).max(60).optional().describe("datasets_import: USPS state codes"),
  region: z.string().min(1).max(200).optional().describe("osm_import: the region path or state name"),
});

/** Checks the flat `plan` arguments against their action's shape (a validation tool error otherwise). */
export function toPlanRequest(a: z.output<typeof PlanInputSchema>): PlanInput {
  const present = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined));
  const r = PlanRequestSchema.safeParse(present);
  if (!r.success) {
    throw new ServiceError("validation", `Invalid arguments for plan action ${a.action}`, {
      fields: r.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
    });
  }
  return r.data;
}
export type Plan = z.infer<typeof PlanSchema>;

/** The normalised request an egress tool runs (stored behind the plan token, §7.1 rule 2). */
export type PlannedRequest =
  | { action: "geocode"; text: string }
  | { action: "discover"; request: DiscoveryRequest & { mode: "sources" } }
  | { action: "contacts_find"; prospectId: number }
  | { action: "datasets_import"; source: string; states: string[] }
  | { action: "osm_import"; region: string };

/** One computed plan: the Plan (token still null), the request it covers and the opt-in / endpoint fingerprint. */
export interface PlanComputation {
  plan: Plan;
  request: PlannedRequest;
  fingerprint: string;
}

export type PlanAction = Plan["action"];

/** What a token binds (§7.2): the planned request, the plan the agent saw and the config fingerprint behind it. */
export interface PlanRecord {
  action: PlanAction;
  /** The `plan` arguments (normalised): recomputed at execution for the drift check. */
  input: PlanInput;
  /** The request the egress tool runs. */
  request: PlannedRequest;
  /** The plan as `plan` returned it (without the token). */
  plan: Plan;
  /** The opt-ins and endpoints in force at plan time (`planFingerprint`). */
  fingerprint: string;
  /**
   * §7.3 second consent round: a follow-up token for the confirmed re-run of a dataset / OSM import whose download is
   * above `datasets.maxDownloadBytes`. Its consent message is `followUp.message`; the run passes `confirm: true`.
   */
  followUp?: { message: string };
}

export interface PlanTokenEntry extends PlanRecord {
  token: string;
  /** Host-clock ms. */
  expiresAt: number;
  /** Mint order (eviction of the oldest). */
  seq: number;
}

/**
 * The host's plan handles (§7.2; the MCP shell's `PlanTokenStore`): single use, bound to their tool. `peek` / `take`
 * of an unknown, used, expired or foreign handle throw `not_found` "plan again".
 */
export interface AgentPlans {
  /** Mints a handle for `rec` (bound to `rec.action`). */
  issue(rec: PlanRecord): { planToken: string; expiresAt: string };
  /** The live entry of `token` for `tool`, without consuming it. */
  peek(token: string, tool: PlanAction): PlanTokenEntry;
  /** Single use: removes and returns the entry when execution starts. */
  take(token: string, tool: PlanAction): PlanTokenEntry;
  /**
   * PR #2 review P2-7: puts a taken entry back when its operation was refused at start before anything was sent (no
   * AI provider, a busy per-kind lock, …) — the handle stays valid until its own expiry. serve: the call's plan is
   * then reported unused (`planSpent: false`, D073), so the MCP process restores its token too.
   */
  restore(entry: PlanTokenEntry): void;
  /** Drops a handle (declined consent, a drifted plan). Idempotent. */
  discard(token: string): void;
}

/** The egress mode as the plan reports it (§7.3). */
export function egressWarning(mode: EgressMode, destinations: number): string | null {
  if (destinations === 0) return null;
  switch (mode) {
    case "off":
      return "Egress is off for this MCP server (--egress off): the egress tools are not available; run the action from the CLI or the web app, or restart the server with --egress ask";
    case "allow":
      return "This MCP server was started with --egress allow: the operator pre-approved egress, so the plan token is the confirmation";
    case "ask":
      return "Running this plan needs the user's consent: the client will ask them before anything is sent";
  }
}

function hostOf(url: string): string | null {
  const r = parseHttpUrl(url);
  return r.ok ? new URL(r.url.href).host : null;
}

/**
 * §7.2 drift check input: every opt-in and configured endpoint that decides where an egress action may send data
 * (provider choices, endpoints, the Overpass / NPI opt-ins and the registry's enabled / opted-in flags), plus (review
 * R17) `network.contact` — every User-Agent but the fetch gate's carries it — and `fetch.maxRedirects`. `subject` is the
 * action-specific part (contacts_find: `contactsSubject`). A JSON object: `planDrift` names the section that changed.
 */
export function planFingerprint(app: App, subject: Record<string, unknown> | null = null): string {
  const c = app.settings.current();
  return JSON.stringify({
    llm: [c.llm.provider, c.llm.baseUrl],
    search: [c.search.provider, c.search.googleCx],
    nominatim: c.location.nominatimEndpoint,
    osmExtract: c.osm.extract.baseUrl,
    overpass: [c.osm.overpass.mode, c.osm.overpass.endpoint, c.osm.overpass.policyAcknowledgedAt !== null],
    npi: [c.npi.enabled, c.npi.acknowledgedAt !== null],
    sources: app.sources
      .list()
      .map((s) => [s.id, s.enabled, s.optedIn])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    contact: c.network.contact,
    redirects: c.fetch.maxRedirects,
    subject,
  });
}

/** Review R1 / R4: an MCP client chose the website — it set the field, or it created the prospect row. */
export function agentWebsite(p: ProspectRow): AgentWebsite {
  if (p.website === null) return null;
  if (p.fieldSources.website === "agent") return "field";
  return p.createdVia === "agent" ? "row" : null;
}

/** The stored website exactly as the contact search fetches it (`normaliseWebsite`, spec-R072). */
export function plannedWebsite(website: string | null): PlannedWebsite {
  if (website === null) return null;
  const r = normaliseWebsite(website);
  if (!r.ok) return "invalid";
  const u = new URL(r.url.href);
  return { href: r.url.href, host: u.host, hasQuery: u.search !== "" };
}

/**
 * Review R1: what a contacts_find run sends besides the config — the exact website URL, the name and location (in the
 * search queries and the AI prompt), where the website came from, and the business profile (a digest: the AI receives
 * it). Any change between plan and run is drift.
 */
function contactsSubject(app: App, p: ProspectRow, website: PlannedWebsite): Record<string, unknown> {
  const profile = createHash("sha256").update(JSON.stringify(app.settings.current().business)).digest("hex");
  return {
    website: website === null ? null : website === "invalid" ? "invalid" : website.href,
    name: p.name,
    location: p.location,
    agent: agentWebsite(p),
    profile,
  };
}

function assemble(
  action: Plan["action"],
  destinations: readonly ActionDestination[],
  estimate: Estimate,
  warnings: readonly string[],
  egress: EgressMode,
  coverage?: Plan["coverage"],
): Plan {
  const mode = egressWarning(egress, destinations.length);
  const plan: Plan = {
    action,
    // the `plan` tool fills these in from the token store (tokens.ts)
    planToken: null,
    expiresAt: null,
    // a zero-destination plan needs a token but no consent (§7.2)
    needsConsent: destinations.length > 0,
    destinations: destinations.map((d) => ({ ...d, sends: [...d.sends] })),
    estimate: { ...estimate },
    warnings: [...warnings, ...(mode ? [mode] : [])],
  };
  if (coverage) plan.coverage = coverage;
  return plan;
}

function fromAction(action: Plan["action"], p: ActionPlan, egress: EgressMode): Plan {
  return assemble(action, p.destinations, p.estimate, p.warnings, egress);
}

/**
 * `plan` (§8.1): computes the Plan of one action against an App (read-only for `plan`, the write slot's App for the
 * egress tools' drift check). Never sends anything.
 */
export function computePlan(app: App, input: PlanInput, egress: EgressMode): PlanComputation {
  const cfg = app.settings.current();
  const fingerprint = planFingerprint(app);
  switch (input.action) {
    case "geocode": {
      const text = GeocodeService.validate(input.text);
      const host = hostOf(cfg.location.nominatimEndpoint);
      if (!host) throw new ServiceError("config_error", "location.nominatimEndpoint is not a valid http(s) URL");
      return {
        plan: fromAction("geocode", geocodePlan({ host, text }), egress),
        request: { action: "geocode", text },
        fingerprint,
      };
    }
    case "discover": {
      // sources mode only (§7.4): web and AI-knowledge discovery are not exposed through MCP (D056)
      const request = {
        location: input.location,
        resolved: input.resolved ?? null,
        ...(input.types ? { types: input.types } : {}),
        ...(input.radiusKm !== undefined ? { radiusKm: input.radiusKm } : {}),
        mode: "sources" as const,
      };
      const d = app.discovery.plan(request);
      const warnings: string[] = [];
      // review R1: the prospect websites are found during the run; their fetches follow redirects (re-gated)
      if (d.destinations.some((x) => x.egressClass === 1) && cfg.fetch.maxRedirects > 0) {
        warnings.push(redirectWarning(cfg.fetch.maxRedirects, null));
      }
      if (needsConfirmation(d.estimate, cfg.budgets)) {
        warnings.push(
          `The run may make up to ${d.estimate.total} calls (above budgets.confirmAboveCalls = ${cfg.budgets.confirmAboveCalls}); the consent covers them`,
        );
      }
      return {
        plan: assemble("discover", d.destinations, d.estimate, warnings, egress, d.coverage.map(typeCoverage)),
        request: { action: "discover", request },
        fingerprint,
      };
    }
    case "contacts_find": {
      const p = app.pipeline.getRow(input.prospectId);
      const { searchHost, llmHost } = providerHosts(cfg);
      const website = plannedWebsite(p.website);
      const plan = contactsFindPlan({
        website,
        contactPages: cfg.budgets.contactPages,
        maxRedirects: cfg.fetch.maxRedirects,
        searchHost,
        searchQueries: contactQueries(p.name, p.location ?? "", cfg.business.contactQueryHint),
        llmHost,
        websiteByAgent: agentWebsite(p),
      });
      return {
        plan: fromAction("contacts_find", plan, egress),
        request: { action: "contacts_find", prospectId: p.id },
        fingerprint: planFingerprint(app, contactsSubject(app, p, website)),
      };
    }
    case "datasets_import": {
      const adapter = app.datasets.adapter(input.source);
      const states = DatasetsService.states(input.states);
      const title = app.sources.get(adapter.id).title;
      return {
        plan: fromAction("datasets_import", datasetImportPlan({ hosts: adapter.hosts, title, states }), egress),
        request: { action: "datasets_import", source: adapter.id, states },
        fingerprint,
      };
    }
    case "osm_import": {
      const region = DatasetsService.regionPath(input.region);
      const base = cfg.osm.extract.baseUrl;
      const host = hostOf(base);
      if (!host) throw new ServiceError("config_error", "osm.extract.baseUrl is not a valid http(s) URL");
      return {
        plan: fromAction("osm_import", osmImportPlan({ host, region, url: extractUrl(base, region) }), egress),
        request: { action: "osm_import", region },
        fingerprint,
      };
    }
  }
}

/**
 * §7.2 drift check: why the recomputed plan `now` is not covered by the consented plan `was` (null = covered). A new
 * host, a larger (or no longer bounded) request cap on a host, a larger estimate field or a changed opt-in / endpoint
 * fingerprint is drift; fewer or smaller destinations are not.
 */
export function planDrift(
  was: { plan: Plan; fingerprint: string },
  now: { plan: Plan; fingerprint: string },
): string | null {
  const before = new Map(was.plan.destinations.map((d) => [d.host, d] as const));
  for (const d of now.plan.destinations) {
    const old = before.get(d.host);
    if (!old) return `a new destination: ${d.host}`;
    const cap = old.maxRequests;
    if (cap !== null && (d.maxRequests === null || d.maxRequests > cap)) return `more requests to ${d.host}`;
    // review R1: what a host receives is part of the consent (a same-host URL swap is drift)
    const sent = new Set(old.sends ?? []);
    const added = (d.sends ?? []).find((x) => !sent.has(x));
    if (added !== undefined) return `${d.host} would receive something else: ${added}`;
  }
  for (const [k, v] of Object.entries(now.plan.estimate) as [keyof Plan["estimate"], number][]) {
    if (v > was.plan.estimate[k]) return `the estimate grew (${k})`;
  }
  if (was.fingerprint !== now.fingerprint) return fingerprintDrift(was.fingerprint, now.fingerprint);
  return null;
}

/** Fingerprint sections (`planFingerprint`) and what their change means to the human who consented. */
const SECTION_DRIFT: Readonly<Record<string, string>> = {
  contact: "network.contact changed (it is sent in the User-Agent)",
  redirects: "fetch.maxRedirects changed",
};
const SUBJECT_DRIFT: Readonly<Record<string, string>> = {
  website: "the prospect's website changed",
  name: "the prospect's name changed (it is sent)",
  location: "the prospect's location changed (it is sent)",
  agent: "where the prospect's website came from changed",
  profile: "the business profile changed (it is sent to the AI provider)",
};
const ENDPOINT_DRIFT = "a source opt-in or a configured endpoint changed";

function parseObject(s: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(s);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Names the first fingerprint section that differs (review R17); an unreadable fingerprint is an endpoint change. */
function fingerprintDrift(was: string, now: string): string {
  const a = parseObject(was);
  const b = parseObject(now);
  if (!a || !b) return ENDPOINT_DRIFT;
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (same(a[k], b[k])) continue;
    if (k === "subject") {
      const sa = (a[k] ?? {}) as Record<string, unknown>;
      const sb = (b[k] ?? {}) as Record<string, unknown>;
      for (const f of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
        if (!same(sa[f], sb[f])) return SUBJECT_DRIFT[f] ?? "what the run sends changed";
      }
      return "what the run sends changed";
    }
    return SECTION_DRIFT[k] ?? ENDPOINT_DRIFT;
  }
  return ENDPOINT_DRIFT;
}
