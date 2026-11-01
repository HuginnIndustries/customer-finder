// A05 spec-M51 mcp/plan — the `plan` read tool (§7.1, §7.4, §8.1; D052): what each of the five egress actions would
// send, to which host, how often — computed locally from the config in force and the request, without any network
// call (T-MCP-13). `discover` (sources mode only) is the CLI's plan (`DiscoveryService.plan`, spec-R050 / R279); the
// other four come from the pure planner builders (domain/planner `geocodePlan` … `osmImportPlan`).
// MS21b returns `planToken: null` / `expiresAt: null`: the tokens, the stored request and the drift check arrive in
// MS21d through `McpShell.planTokens` (the TODO hook in shell.ts).
import { z } from "zod";
import type { App } from "../app/container.js";
import { type EgressMode, ServiceError } from "../domain/model/index.js";
import { extractUrl } from "../domain/osm/index.js";
import {
  type ActionDestination,
  type ActionPlan,
  contactsFindPlan,
  datasetImportPlan,
  type Estimate,
  geocodePlan,
  needsConfirmation,
  osmImportPlan,
} from "../domain/planner/index.js";
import { parseHttpUrl } from "../domain/url/index.js";
import { DatasetsService } from "../services/datasets/index.js";
import { providerHosts } from "../services/discovery/index.js";
import { GeocodeService } from "../services/geocode/index.js";
import { IdSchema, type PlanSchema, ResolvedLocationSchema, typeCoverage } from "./schemas.js";
import type { PlanTokenIssuer } from "./shell.js";

const typeIds = z.array(z.string().min(1).max(40)).max(50);

/** The five request shapes of §8.1 (strict: an unknown key is a validation error). */
export const PlanInputSchema = z.discriminatedUnion("action", [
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
export type PlanInput = z.infer<typeof PlanInputSchema>;
export type Plan = z.infer<typeof PlanSchema>;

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

function fromAction(
  action: Plan["action"],
  p: ActionPlan,
  egress: EgressMode,
  tokens: PlanTokenIssuer,
  request: unknown,
): Plan {
  return assemble(action, p.destinations, p.estimate, p.warnings, egress, tokens, request);
}

function assemble(
  action: Plan["action"],
  destinations: readonly ActionDestination[],
  estimate: Estimate,
  warnings: readonly string[],
  egress: EgressMode,
  tokens: PlanTokenIssuer,
  request: unknown,
  coverage?: Plan["coverage"],
): Plan {
  const mode = egressWarning(egress, destinations.length);
  // TODO(MS21d): `tokens.issue` mints the single-use, tool-bound plan token and stores `request` (A05 §7.2)
  const { planToken, expiresAt } = tokens.issue({ action, request });
  const plan: Plan = {
    action,
    planToken,
    expiresAt,
    // a zero-destination plan needs a token but no consent (§7.2)
    needsConsent: destinations.length > 0,
    destinations: destinations.map((d) => ({ ...d, sends: [...d.sends] })),
    estimate: { ...estimate },
    warnings: [...warnings, ...(mode ? [mode] : [])],
  };
  if (coverage) plan.coverage = coverage;
  return plan;
}

/** `plan` (§8.1): computes the Plan of one action against a read-only App. Never sends anything. */
export function computePlan(app: App, input: PlanInput, egress: EgressMode, tokens: PlanTokenIssuer): Plan {
  const cfg = app.settings.current();
  switch (input.action) {
    case "geocode": {
      const text = GeocodeService.validate(input.text);
      const host = hostOf(cfg.location.nominatimEndpoint);
      if (!host) throw new ServiceError("config_error", "location.nominatimEndpoint is not a valid http(s) URL");
      return fromAction("geocode", geocodePlan({ host, text }), egress, tokens, { text });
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
      if (needsConfirmation(d.estimate, cfg.budgets)) {
        warnings.push(
          `The run may make up to ${d.estimate.total} calls (above budgets.confirmAboveCalls = ${cfg.budgets.confirmAboveCalls}); the consent covers them`,
        );
      }
      return assemble(
        "discover",
        d.destinations,
        d.estimate,
        warnings,
        egress,
        tokens,
        request,
        d.coverage.map(typeCoverage),
      );
    }
    case "contacts_find": {
      const p = app.pipeline.getRow(input.prospectId);
      const { searchHost, llmHost } = providerHosts(cfg);
      const plan = contactsFindPlan({
        websiteHost: p.website ? hostOf(p.website) : null,
        contactPages: cfg.budgets.contactPages,
        searchHost,
        llmHost,
        websiteSetByAgent: p.website !== null && p.fieldSources.website === "agent",
      });
      return fromAction("contacts_find", plan, egress, tokens, { prospectId: p.id });
    }
    case "datasets_import": {
      const adapter = app.datasets.adapter(input.source);
      const states = DatasetsService.states(input.states);
      const title = app.sources.get(adapter.id).title;
      return fromAction("datasets_import", datasetImportPlan({ hosts: adapter.hosts, title, states }), egress, tokens, {
        source: adapter.id,
        states,
      });
    }
    case "osm_import": {
      const region = DatasetsService.regionPath(input.region);
      const base = cfg.osm.extract.baseUrl;
      const host = hostOf(base);
      if (!host) throw new ServiceError("config_error", "osm.extract.baseUrl is not a valid http(s) URL");
      return fromAction("osm_import", osmImportPlan({ host, region, url: extractUrl(base, region) }), egress, tokens, {
        region,
      });
    }
  }
}
