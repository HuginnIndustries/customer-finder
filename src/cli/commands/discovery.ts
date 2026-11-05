// spec-M33 cli/commands — explicit location resolve (spec-R041, R044: disclosure + attribution), plan (no network),
// discover (confirmation above the threshold, spec-R052 / R189; SIGINT cancels), run history and usage.
import { type ResolvedLocation, type RunMode, ServiceError } from "../../domain/model/index.js";
import type { DiscoveryRequest } from "../../services/discovery/index.js";
import { geocodeDisclosure, toResolvedLocation } from "../../services/geocode/index.js";
import { aggregateUsage, type UsageGroupBy } from "../../services/usage/index.js";
import { numOpt } from "../args.js";
import { EXIT, exitCodeOfReport, reportText, table, UsageError } from "../output.js";
import type { Command, Ctx, OptionSpec } from "../run.js";

export const LOCATION_OPTIONS: OptionSpec = {
  location: { type: "string" },
  resolve: { type: "boolean" },
  type: { type: "string", multiple: true },
  "radius-km": { type: "string" },
};

const MODES: Readonly<Record<string, RunMode>> = { sources: "sources", web: "web", "ai-knowledge": "ai_knowledge" };

/**
 * Resolve location (spec-R041): discloses the endpoint first (T-LOC-09), runs the `geocode` operation and takes the
 * first candidate (printed with the OSM attribution). A geocoder failure keeps the free text usable (T-LOC-05).
 */
export async function resolveLocation(ctx: Ctx, text: string): Promise<ResolvedLocation | null> {
  const endpoint = ctx.app.settings.current().location.nominatimEndpoint;
  ctx.io.err(`${geocodeDisclosure(endpoint)}\n`);
  const start = ctx.app.resolve(text);
  const r = await ctx.op(start);
  if (r.report.status === "cancelled") throw new ServiceError("cancelled", "Cancelled");
  const first = r.value?.candidates[0];
  if (r.report.status !== "succeeded" || !first) {
    ctx.io.err(`${r.report.error?.message ?? r.report.steps[0]?.message ?? "No match"} — using "${text}" as typed\n`);
    return null;
  }
  const resolved = toResolvedLocation(first);
  ctx.io.err(
    `Resolved: ${resolved.short_name} (${resolved.display_name}) — ${r.value?.attribution.text} ${r.value?.attribution.url}\n`,
  );
  return resolved;
}

export async function locationRequest(
  ctx: Ctx,
): Promise<Pick<DiscoveryRequest, "location" | "resolved" | "types" | "radiusKm">> {
  const location = ctx.str("location");
  if (location === undefined) throw new UsageError("--location is required");
  const resolved = ctx.bool("resolve") ? await resolveLocation(ctx, location) : null;
  const req: Pick<DiscoveryRequest, "location" | "resolved" | "types" | "radiusKm"> = {
    location,
    resolved,
    types: ctx.strs("type"),
  };
  const radius = numOpt(ctx.str("radius-km"), "--radius-km");
  if (radius !== undefined) req.radiusKm = radius;
  return req;
}

function modeOf(ctx: Ctx): RunMode | null {
  const m = ctx.str("mode");
  if (ctx.bool("ai-knowledge")) {
    if (m !== undefined && m !== "ai-knowledge") throw new UsageError("--ai-knowledge conflicts with --mode");
    return "ai_knowledge";
  }
  if (m === undefined) return null;
  const mode = MODES[m];
  if (!mode) throw new UsageError("--mode must be sources, web or ai-knowledge");
  return mode;
}

const DISCOVERY_OPTIONS: OptionSpec = {
  ...LOCATION_OPTIONS,
  mode: { type: "string" },
  "ai-knowledge": { type: "boolean" },
};

function planText(p: ReturnType<Ctx["app"]["discovery"]["plan"]>): string {
  const lines = [`mode: ${p.mode ?? "none (no ready source)"}`, `location: ${p.locationQuery}`];
  for (const q of p.queries) lines.push(`  query: ${q.text}`);
  if (p.sources) {
    for (const l of p.sources.local) lines.push(`  local: ${JSON.stringify(l)}`);
    lines.push(`  online: ${JSON.stringify(p.sources.online)}`);
  }
  const e = p.estimate;
  lines.push(
    `estimate: ${e.total} calls (search ${e.searchCalls}, online sources ${e.onlineSourceCalls}, enrichment searches ≤ ${e.maxEnrichmentSearches}, fetches ≤ ${e.maxFetches}, AI ${e.llmCalls})`,
  );
  for (const c of p.coverage)
    lines.push(`  coverage ${c.typeId}: ${c.status}${c.actions?.length ? ` — ${c.actions.join("; ")}` : ""}`);
  // A05 spec-R279: every host the run may contact and what it receives
  lines.push(p.destinations.length === 0 ? "destinations: none" : "destinations:");
  for (const d of p.destinations) {
    lines.push(
      `  ${d.host} (class ${d.egressClass}), ≤ ${d.maxRequests} request${d.maxRequests === 1 ? "" : "s"}: ${d.purpose}`,
    );
    lines.push(`    sends: ${d.sends.join("; ")}`);
  }
  if (p.disclosure) lines.push(p.disclosure);
  return `${lines.join("\n")}\n`;
}

export const discoveryCommands: Command[] = [
  {
    path: ["locate"],
    usage: '"<text>"',
    positionals: [1, 1],
    access: "write",
    async run(ctx) {
      const text = ctx.args[0] as string;
      const endpoint = ctx.app.settings.current().location.nominatimEndpoint;
      const disclosure = geocodeDisclosure(endpoint);
      if (!ctx.json) ctx.io.err(`${disclosure}\n`);
      const start = ctx.app.resolve(text);
      const r = await ctx.op(start);
      if (ctx.json) {
        ctx.io.out(
          `${JSON.stringify({ operationId: start.operationId, disclosure, report: r.report, value: r.value ?? null }, null, 2)}\n`,
        );
        return exitCodeOfReport(r.report);
      }
      ctx.io.out(reportText(r.report));
      for (const c of r.value?.candidates ?? []) ctx.io.out(`  ${c.shortName} — ${c.display_name}\n`);
      if (r.value) ctx.io.out(`${r.value.attribution.text} (${r.value.attribution.url})\n`);
      return exitCodeOfReport(r.report);
    },
  },
  {
    path: ["plan"],
    usage: '--location "<text>" [--resolve] [--type <id> …] [--mode sources|web|ai-knowledge] [--radius-km N]',
    options: DISCOVERY_OPTIONS,
    access: (o) => (o.resolve === true ? "write" : "read"),
    async run(ctx) {
      const req: DiscoveryRequest = { ...(await locationRequest(ctx)), mode: modeOf(ctx) };
      const plan = ctx.app.discovery.plan(req);
      ctx.print(plan, () => planText(plan));
      return 0;
    },
  },
  {
    path: ["discover"],
    usage:
      '--location "<text>" [--resolve] [--type <id> …] [--mode sources|web|ai-knowledge] [--radius-km N] [--yes] [--json]',
    options: DISCOVERY_OPTIONS,
    access: "write",
    async run(ctx) {
      const req: DiscoveryRequest = { ...(await locationRequest(ctx)), mode: modeOf(ctx) };
      const plan = ctx.app.discovery.plan(req);
      if (plan.disclosure && !ctx.json) ctx.io.err(`${plan.disclosure}\n`);
      if (plan.needsConfirmation) {
        await ctx.confirm(
          `This run may make up to ${plan.estimate.total} calls (above budgets.confirmAboveCalls = ${ctx.app.settings.current().budgets.confirmAboveCalls})`,
        );
        req.confirm = true;
      }
      const start = await ctx.app.discovery.run(req);
      if (start.kind === "needs_confirmation")
        throw new UsageError("The plan needs confirmation — use --yes to confirm");
      const r = await ctx.op(start);
      return ctx.finish(start.operationId, r, (v) =>
        v ? `run ${v.runId}: ${v.prospectIds.length} new prospect(s)\n` : "",
      );
    },
  },
  {
    path: ["runs"],
    usage: "[--json]",
    access: "read",
    async run(ctx) {
      const runs = ctx.app.discovery.history(50);
      ctx.print(runs, () =>
        table(
          runs.map((r) => ({ ...r, calls: r.spend.requests })),
          ["id", "mode", "status", "locationQuery", "startedAt", "calls"],
        ),
      );
      return 0;
    },
  },
  {
    path: ["usage"],
    usage: "[--since <date>] [--group-by service|provider|operation_kind|day]",
    options: { since: { type: "string" }, "group-by": { type: "string" } },
    access: "read",
    async run(ctx) {
      const now = ctx.app.clock.now();
      const sinceRaw = ctx.str("since");
      const since = sinceRaw ? new Date(sinceRaw) : new Date(now.getTime() - 30 * 86_400_000);
      if (Number.isNaN(since.getTime())) throw new UsageError("--since must be a date (YYYY-MM-DD)");
      const groupBy = (ctx.str("group-by") ?? "provider") as UsageGroupBy;
      if (!["service", "provider", "operation_kind", "day"].includes(groupBy))
        throw new UsageError("--group-by must be service, provider, operation_kind or day");
      const rows = aggregateUsage(ctx.app.store, {
        since: since.toISOString(),
        until: new Date(now.getTime() + 1).toISOString(),
        groupBy,
      });
      ctx.print(rows, () =>
        table(rows, ["key", "requests", "ok", "error", "skipped", "bytes", "inputTokens", "outputTokens"]),
      );
      return EXIT.ok;
    },
  },
];
