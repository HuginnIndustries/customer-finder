// A06 D066 agent/egress-tools — the five egress tools of A05 §8.3 (MS21d; spec-R269 consent, spec-R270 egress tools,
// on the spec-R268 plan tokens and the spec-R271 operation handles; moved from mcp/egress-tools in MS22a), listed after
// the local write tools in this order: geocode, discover, contacts_find, datasets_import, osm_import. Not listed with
// `--egress off`. No tool touches the network unless all three §7.1 conditions hold:
// 1. **A plan token** (`ctx.plans`; MCP: the plan-token store): the only inputs are `{planToken, waitMs?}`; the
//    planned request is stored by `plan`, bound to its tool, single use, 10 minutes. An unknown, used, expired or
//    foreign token → `not_found` "plan again" (§6).
// 2. **Consent** (§7.3) for a plan with at least one destination:
//    - `ask` (default): the tool returns `NeedsConsent` (agent/context) with the plan summary (`consentMessage`: each
//      host, purpose, request cap and what it receives, incl. the exact location text, `network.contact` and the
//      agent-set-website warning); the host asks the human (MCP: one form elicitation per call, an MRTR
//      `InputRequiredResult` — see mcp/consent) and hands the answer back through `ctx.consent.accepted` on the retried
//      call: accept runs the plan, decline / cancel → `cancelled` (exit 130). A host that cannot ask
//      (`ctx.consent.canAsk` false; MCP: a client without form elicitation) gets `needs_confirmation` (exit 2) "this
//      client cannot ask you — …" with the full plan in `details` (§16 ruling 1) and nothing is sent.
//    - `allow`: the valid token is the confirmation (the operator pre-consented at launch).
//    - a zero-destination plan needs the token only.
// 3. **No drift**: right before the operation starts, the plan is recomputed on the write access's App; a new host, a
//    larger request cap or estimate, or a changed opt-in / endpoint → `conflict` "the plan changed — plan again", and
//    nothing is sent (the token is spent). An operation the app refuses at start (a `config_error` such as no AI
//    provider, an `operation_busy` per-kind lock) sends nothing and gives the token back (PR #2 review P2-7).
// Each tool then runs the EXISTING operation (app.resolve / discovery.run sources mode with `confirm: true` folded in /
// contacts.find / datasets.importDataset / datasets.importOsmRegion) holding the write access through the operation,
// and waits `waitMs` (default 25 000, max 100 000; §7.5): finished → the final OperationState (report + value), else
// `{operationId, status: "running", progress}` for `operation_get`. Cancelling the call that started the operation
// cancels it (CLI SIGINT parity). Progress events reach `ctx.progress` (MCP: `notifications/progress` only when the
// request carried a `progressToken`; counts and step names only). §7.3 second round: a dataset / OSM import that ends
// `needs_confirmation` (a HEAD size above `datasets.maxDownloadBytes`) mints a follow-up token for the confirmed re-run
// — `ask` asks again in the same call (a second consent request with the size), `allow` returns `followUpPlanToken`.
// A06 §5 (D067): each tool is two phases — PREPARE (`prepareEgress`: the token check and the consent gate, run where
// the human is asked) and EXECUTE (`executeEgress`: the drift check on the write App, the start, the wait, the second
// round). A local call runs both; the MCP process with `serve` running forwards the approved execution to `serve`'s
// agent route (mcp/router), which runs only EXECUTE on its own App with the forwarded consent as its one plan handle.
import { z } from "zod";
import type { App } from "../app/container.js";
import { type EgressMode, ServiceError } from "../domain/model/index.js";
import { OSM_ATTRIBUTION_TEXT, OSM_COPYRIGHT_URL } from "../domain/osm/index.js";
import type { ProspectRow } from "../ports/store.js";
import type { OperationResult } from "../services/operations/index.js";
import { type AgentContext, isNeedsConsent, type NeedsConsent } from "./context.js";
import { OPERATION_UNTRUSTED, operationOutcome, WaitMsSchema } from "./operations.js";
import {
  computePlan,
  egressWarning,
  PLAN_CHANGED_MESSAGE,
  PLAN_TOKEN_TTL_MS,
  type PlanAction,
  type PlannedRequest,
  type PlanTokenEntry,
  planDrift,
} from "./plan.js";
import { prospectsAttribution } from "./read-tools.js";
import { type Attribution, OperationStateSchema } from "./schemas.js";
import { type ToolAnnotationFlags, type ToolOutput, type ToolSpec, tool } from "./tool.js";

/** Review R6: the starting call was cancelled before the operation started. */
export const CANCELLED_BEFORE_START_MESSAGE = "Cancelled before the operation started — nothing was sent";
/** §7.3 / §16 ruling 1: the refusal for a client without form elicitation in `ask` mode. */
export const NO_ELICITATION_MESSAGE = "this client cannot ask you — restart with --egress allow, or run the CLI";

const OW: ToolAnnotationFlags = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
const OW_I: ToolAnnotationFlags = { ...OW, idempotentHint: true };

const EgressInput = z.strictObject({
  planToken: z.string().min(1).max(100),
  waitMs: WaitMsSchema,
});
type EgressArgs = z.output<typeof EgressInput>;

const LIFETIME = `Takes only the planToken from plan (single use, valid ${PLAN_TOKEN_TTL_MS / 60_000} minutes, this tool only) and waitMs (default 25 000, max 100 000; past it you get the running operationId for operation_get).`;

// ---------------------------------------------------------------- values (§8.3)

const str = z.string();
const int = z.number().int();

const GeocodeValueSchema = z.strictObject({
  candidates: z.array(
    z.strictObject({
      osm_type: str,
      osm_id: int,
      display_name: str,
      lat: z.number(),
      lon: z.number(),
      short_name: str,
      boundingbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
      state_code: str.nullable(),
    }),
  ),
  attribution: z.strictObject({ text: str, url: str }),
});

const DiscoverValueSchema = z.strictObject({
  runId: int,
  prospectIds: z.array(int),
  badges: z.record(z.string(), z.array(str)).optional(),
});

const ContactsValueSchema = z.strictObject({
  inserted: int,
  updated: int,
  unchanged: int,
  contactIds: z.array(int),
});

const ImportValueSchema = z.strictObject({
  sourceId: str,
  runs: z.array(
    z.strictObject({
      state: str,
      runId: int,
      status: z.enum(["succeeded", "failed", "cancelled", "needs_confirmation"]),
      rowsIn: int,
      rowsUpserted: int,
      rowsRejected: int,
      rowsStale: int,
      errorKind: str.optional(),
      message: str.optional(),
    }),
  ),
});

const stateWith = <V extends z.ZodType>(value: V) => OperationStateSchema.extend({ value: value.optional() });

/** §5: Nominatim results are OpenStreetMap data (ODbL). */
export const NOMINATIM_ATTRIBUTION: Attribution = {
  source: "nominatim",
  text: OSM_ATTRIBUTION_TEXT,
  url: OSM_COPYRIGHT_URL,
  licence: "ODbL-1.0",
  data_timestamp: null,
};

// ---------------------------------------------------------------- the consent message (§7.3)

/**
 * Characters that could disguise a consent line (review R12, widened by PR #2 review P2-6): every control and format
 * character (`\p{Cc}`: C0 / C1 incl. a newline or tab inside a value; `\p{Cf}`: bidi embeddings / overrides / isolates
 * and marks, zero-width characters, the soft hyphen, the BOM, the tag characters U+E0000–E007F of "ASCII smuggling"),
 * the line and paragraph separators (`\p{Zl}`, `\p{Zp}`) and every other default-ignorable code point (variation
 * selectors, Hangul fillers, the Mongolian vowel separator, …) — all of them render as nothing or reorder text. Each
 * is written as a visible `\u{…}` escape instead.
 */
const DISGUISING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** One consent line built from stored data, made safe to show a human (review R12); the lines are joined with \n. */
export function consentLine(s: string): string {
  return s.replace(DISGUISING, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}}`);
}

/** The plan summary the human sees: each host, purpose, request cap and what it receives, plus the plan's warnings. */
export function consentMessage(
  tool: string,
  entry: Pick<PlanTokenEntry, "plan" | "followUp">,
  egress: EgressMode,
): string {
  const p = entry.plan;
  const lines: string[] = [];
  if (entry.followUp) {
    lines.push(
      `customer-finder ${tool}: the download is larger than datasets.maxDownloadBytes — ${entry.followUp.message}.`,
      "Accept to download it anyway:",
    );
  } else {
    lines.push(`customer-finder wants to run ${tool}. Accept to allow it to send:`);
  }
  for (const d of p.destinations) {
    const cap =
      d.maxRequests === null
        ? "the published file list decides the number of requests"
        : `up to ${d.maxRequests} request${d.maxRequests === 1 ? "" : "s"}`;
    lines.push(`• ${d.sends.join(" and ")} → ${d.host} (${d.purpose}; ${cap})`);
  }
  const modeLine = egressWarning(egress, p.destinations.length);
  for (const w of p.warnings) if (w !== modeLine) lines.push(`⚠ ${w}`);
  lines.push(entry.followUp ? "Decline: nothing more is downloaded." : "Decline: nothing is sent.");
  // review R12: newlines only where this builder puts them; nothing in a line can reorder or hide text
  return lines.map(consentLine).join("\n");
}

// ---------------------------------------------------------------- the runner

interface EgressDef {
  name: PlanAction;
  title: string;
  description: string;
  annotations: ToolAnnotationFlags;
  /** The OperationManager kind (`OperationState.kind`). */
  kind: string;
  value: z.ZodType;
  /** Starts the existing operation for the stored request (`confirm`: the §7.3 confirmed re-run). */
  start(
    app: App,
    request: PlannedRequest,
    confirm: boolean,
  ): Promise<{ operationId: string; done: Promise<OperationResult<unknown>> }>;
  shapeValue?: (value: unknown) => unknown;
  /** §5 attribution of the raw value, computed at settle while the slot's App is open. */
  attribution(app: App, value: unknown): Attribution[];
  /** §7.3 second consent round for an oversized download (dataset / OSM imports). */
  followUp?: boolean;
}

/** The plan as the agent saw it, for the `needs_confirmation` refusal (§16 ruling 1). */
function planOf(entry: PlanTokenEntry) {
  return { ...entry.plan, planToken: entry.token, expiresAt: new Date(entry.expiresAt).toISOString() };
}

/** The size message of a `needs_confirmation` import (the run's message, else the report's steps). */
function sizeMessage(r: OperationResult<unknown>): string {
  const runs = (r.value as { runs?: { status?: string; message?: string }[] } | undefined)?.runs ?? [];
  const msgs = runs.filter((x) => x.status === "needs_confirmation" && x.message).map((x) => x.message as string);
  if (msgs.length > 0) return msgs.join("; ");
  const steps = r.report.steps.filter((s) => s.outcome !== "ok").map((s) => s.message);
  return steps.join("; ") || "the download needs confirmation";
}

/** §7.2 drift check on `app`: refuses (and spends the token) when the recomputed plan is not covered. */
function checkDrift(ctx: AgentContext, app: App, entry: PlanTokenEntry): void {
  const now = computePlan(app, entry.input, ctx.host.egress);
  const drift = planDrift(entry, now);
  if (drift) {
    ctx.plans.discard(entry.token);
    throw new ServiceError("conflict", `${PLAN_CHANGED_MESSAGE} (${drift}). Nothing was sent.`, {
      details: { drift },
    });
  }
}

/** §7.3: the consent request for the plan behind `token` (the host asks the human; MCP: mcp/consent). */
function needsConsent(def: EgressDef, ctx: AgentContext, token: string, callToken: string): NeedsConsent {
  const entry = ctx.plans.peek(token, def.name);
  return {
    needsConsent: {
      tool: def.name,
      planToken: token,
      callToken,
      summary: consentMessage(def.name, entry, ctx.host.egress),
    },
  };
}

async function execute(
  def: EgressDef,
  ctx: AgentContext,
  a: EgressArgs,
  token: string,
): Promise<ToolOutput<z.output<typeof OperationStateSchema>> | NeedsConsent> {
  const { plans, operations } = ctx;
  const started = await ctx.access.write(async (app, lease) => {
    // §7.2: recompute and compare before anything is sent; the token is taken (single use) when execution starts
    checkDrift(ctx, app, plans.peek(token, def.name));
    // review R6: the starting call was cancelled while the slot opened → nothing starts (the token stays valid)
    if (ctx.signal.aborted) throw new ServiceError("cancelled", CANCELLED_BEFORE_START_MESSAGE);
    // review R10: at most MAX_RUNNING_OPERATIONS running at once in this process → operation_busy, nothing sent
    operations.admit();
    const entry = plans.take(token, def.name);
    let op: Awaited<ReturnType<EgressDef["start"]>>;
    try {
      op = await def.start(app, entry.request, entry.followUp !== undefined);
    } catch (e) {
      // PR #2 review P2-7: refused at start (no AI provider, a busy per-kind lock, …) — no operation exists, nothing
      // was sent, so the token (and the consent behind it) stays valid, as for R6 / R10. On the agent route the
      // handle is serve's one-call plan: restoring it makes serve answer a signed `planSpent: false`, so the MCP
      // process restores its own token (A06 §5, D073)
      plans.restore(entry);
      throw e;
    }
    const unpin = lease.hold();
    const { token: _t, expiresAt: _e, seq: _s, followUp: _f, ...rec } = entry;
    return operations.track(
      {
        operationId: op.operationId,
        kind: def.kind,
        done: op.done,
        cancel: () => app.ops.cancel(op.operationId),
        events: () => app.ops.events(op.operationId),
        subscribe: (cb) => app.ops.subscribe(op.operationId, cb),
        ...(def.shapeValue ? { shapeValue: def.shapeValue } : {}),
        ...(def.followUp
          ? {
              followUp: (r: OperationResult<unknown>) =>
                r.report.status === "needs_confirmation"
                  ? plans.issue({ ...rec, followUp: { message: sizeMessage(r) } }).planToken
                  : undefined,
            }
          : {}),
        attribution: (v: unknown) => def.attribution(app, v),
      },
      unpin,
    );
  });
  // cancelling this (starting) call cancels the operation — CLI SIGINT parity (§7.5); an abort that landed before the
  // listener was attached is honoured too (review R6: `addEventListener` never fires for an already-aborted signal)
  const onAbort = () => operations.cancel(started.operationId);
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) onAbort();
  let state = started;
  try {
    state = (await operations.wait(started.operationId, a.waitMs, ctx.signal, ctx.progress)) ?? started;
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
  }
  // §7.3 second round: an oversized download asks again in the same call (ask mode, a host that can ask)
  if (
    state.status === "needs_confirmation" &&
    state.followUpPlanToken &&
    ctx.host.egress === "ask" &&
    ctx.consent.canAsk
  ) {
    return needsConsent(def, ctx, state.followUpPlanToken, a.planToken);
  }
  return { data: operationOutcome(state), attribution: operations.attribution(started.operationId) };
}

/** The five definitions by tool name (A06: the prepare / execute phases look them up). */
const EGRESS_DEFS = new Map<string, EgressDef>();

function egressTool(def: EgressDef): ToolSpec {
  EGRESS_DEFS.set(def.name, def);
  return tool({
    name: def.name,
    title: def.title,
    description: `${def.description} ${LIFETIME}`,
    annotations: def.annotations,
    input: EgressInput,
    data: stateWith(def.value),
    untrusted: OPERATION_UNTRUSTED,
    async run(a, ctx) {
      const approved = await prepare(def, ctx, a);
      if (isNeedsConsent(approved)) return approved;
      return execute(def, ctx, a, approved.planToken);
    },
  }) as unknown as ToolSpec;
}

/**
 * A06 §5 (D067) PREPARE phase — runs where the human is asked (the MCP process): the plan-token check and the consent
 * gate. Returns the plan handle whose execution is approved, or the consent request. Nothing is sent here.
 * - a consent round's answer (MCP: the seam verified the requestState — HMAC, TTL — before we got here): accept →
 *   that handle; a declined, missing or foreign answer throws in the consent layer;
 * - `ask` with ≥ 1 destination: a local drift check first (never ask the human about a stale plan), then the consent
 *   request — or `needs_confirmation` when the host cannot ask;
 * - `allow`, or a zero-destination plan: the valid token is the approval.
 */
async function prepare(
  def: EgressDef,
  ctx: AgentContext,
  a: EgressArgs,
): Promise<{ planToken: string } | NeedsConsent> {
  const accepted = ctx.consent.accepted(def.name, a.planToken);
  if (accepted !== null) return { planToken: accepted };
  const entry = ctx.plans.peek(a.planToken, def.name);
  if (entry.plan.needsConsent && ctx.host.egress === "ask") {
    // never ask the human about a plan that is already stale
    await ctx.access.read((app) => checkDrift(ctx, app, entry));
    if (!ctx.consent.canAsk) {
      throw new ServiceError("needs_confirmation", NO_ELICITATION_MESSAGE, {
        details: { plan: planOf(entry), consent: consentMessage(def.name, entry, ctx.host.egress) },
      });
    }
    return needsConsent(def, ctx, a.planToken, a.planToken);
  }
  return { planToken: a.planToken };
}

function defOf(tool: string): EgressDef {
  const def = EGRESS_DEFS.get(tool);
  if (!def) throw new ServiceError("internal", `Not an egress tool: ${tool}`);
  return def;
}

/** Whether `tool` is one of the five §8.3 egress tools. */
export function isEgressTool(tool: string): boolean {
  return EGRESS_DEFS.has(tool);
}

/** The egress tool's own arguments (`{planToken, waitMs}`), as its schema parses them. */
export type EgressCallArgs = EgressArgs;

/** A06 §5 PREPARE phase of `tool` (see `prepare`): the approved plan handle, or the consent request. */
export function prepareEgress(
  tool: string,
  args: EgressArgs,
  ctx: AgentContext,
): Promise<{ planToken: string } | NeedsConsent> {
  return prepare(defOf(tool), ctx, args);
}

/**
 * A06 §5 EXECUTE phase of `tool` for the approved plan handle `planToken` (A05 behaviour): the drift check on the write
 * access's App, the operation start, the wait and the §7.3 second round. The MCP process runs it for a local call;
 * `serve` runs only this phase, for a forwarded consent seeded as its one plan handle.
 */
export function executeEgress(
  tool: string,
  args: EgressArgs,
  planToken: string,
  ctx: AgentContext,
): Promise<ToolOutput<z.output<typeof OperationStateSchema>> | NeedsConsent> {
  return execute(defOf(tool), ctx, args, planToken);
}

/** §7.3: the consent request for the plan behind `token` (the second round of an oversized download). */
export function egressConsentRequest(tool: string, ctx: AgentContext, token: string, callToken: string): NeedsConsent {
  return needsConsent(defOf(tool), ctx, token, callToken);
}

// ---------------------------------------------------------------- the five tools (§8.3)

function prospectRows(app: App, ids: readonly number[]): ProspectRow[] {
  return ids
    .map((id) => app.store.repos.prospects.get(id, { includeTrashed: true }))
    .filter((p): p is ProspectRow => p !== null);
}

const geocode = egressTool({
  name: "geocode",
  title: "Geocode a place (Nominatim)",
  description:
    "Looks up the planned location text on the configured Nominatim endpoint and returns up to five candidates (pass one as `resolved` to records_search, coverage or plan discover).",
  annotations: OW_I,
  kind: "geocode",
  value: GeocodeValueSchema,
  async start(app, r) {
    if (r.action !== "geocode") throw new ServiceError("internal", "Not a geocode plan");
    return app.resolve(r.text);
  },
  shapeValue: (v) => {
    const o = v as { candidates: { resolved: unknown }[]; attribution: { text: string; url: string } };
    return { candidates: o.candidates.map((c) => c.resolved), attribution: o.attribution };
  },
  attribution: () => [{ ...NOMINATIM_ATTRIBUTION }],
});

const discover = egressTool({
  name: "discover",
  title: "Discover prospects (sources mode)",
  description:
    "Runs the planned sources-mode discovery (imported records, the opted-in online sources, optional website enrichment) and saves the new prospects; the consent covers the plan's call budget.",
  annotations: OW,
  kind: "discover",
  value: DiscoverValueSchema,
  async start(app, r) {
    if (r.action !== "discover") throw new ServiceError("internal", "Not a discover plan");
    // budgets.confirmAboveCalls folds into the consent (§7.3): the request carries confirm: true
    const s = await app.discovery.run({ ...r.request, confirm: true });
    if (s.kind !== "started") throw new ServiceError("needs_confirmation", "The discovery needs confirmation");
    return { operationId: s.operationId, done: s.done as Promise<OperationResult<unknown>> };
  },
  attribution: (app, v) => prospectsAttribution(app, prospectRows(app, (v as { prospectIds: number[] }).prospectIds)),
});

const contactsFind = egressTool({
  name: "contacts_find",
  title: "Find contacts for a prospect",
  description:
    "Runs the planned contact search for one prospect (its website and contact pages through the fetch gate, the search fallback, one AI extraction) and stores the contacts found.",
  annotations: OW,
  kind: "find_contacts",
  value: ContactsValueSchema,
  async start(app, r) {
    if (r.action !== "contacts_find") throw new ServiceError("internal", "Not a contacts_find plan");
    const s = await app.contacts.find(r.prospectId);
    return { operationId: s.operationId, done: s.done as Promise<OperationResult<unknown>> };
  },
  // contacts come from the prospect's pages (listed as untrusted), not from licensed records
  attribution: () => [],
});

const importAttribution = (app: App, v: unknown): Attribution[] => {
  const o = v as { sourceId?: string; runs?: { status: string }[] };
  if (!o.sourceId || !(o.runs ?? []).some((r) => r.status === "succeeded")) return [];
  return app.exporter.attribution(new Set([o.sourceId]));
};

const datasetsImport = egressTool({
  name: "datasets_import",
  title: "Import a public dataset",
  description:
    "Downloads and imports the planned public dataset for the planned states (HEAD + GET of the published files). A download above datasets.maxDownloadBytes needs a second consent (ask mode: asked in the same call; allow mode: call again with followUpPlanToken).",
  annotations: OW,
  kind: "dataset_import",
  value: ImportValueSchema,
  async start(app, r, confirm) {
    if (r.action !== "datasets_import") throw new ServiceError("internal", "Not a datasets_import plan");
    return app.datasets.importDataset(r.source, { states: r.states, confirm }) as {
      operationId: string;
      done: Promise<OperationResult<unknown>>;
    };
  },
  attribution: importAttribution,
  followUp: true,
});

const osmImport = egressTool({
  name: "osm_import",
  title: "Import an OpenStreetMap region extract",
  description:
    "Downloads and imports the planned OpenStreetMap region extract (HEAD + GET on osm.extract.baseUrl). A download above datasets.maxDownloadBytes needs a second consent (ask mode: asked in the same call; allow mode: call again with followUpPlanToken).",
  annotations: OW,
  kind: "dataset_import",
  value: ImportValueSchema,
  async start(app, r, confirm) {
    if (r.action !== "osm_import") throw new ServiceError("internal", "Not an osm_import plan");
    return app.datasets.importOsmRegion(r.region, { confirm }) as {
      operationId: string;
      done: Promise<OperationResult<unknown>>;
    };
  },
  attribution: importAttribution,
  followUp: true,
});

/** §8.3, in `tools/list` order (after the local write tools); not listed with `--egress off` (§7.3). */
export const EGRESS_TOOLS: readonly ToolSpec[] = [geocode, discover, contactsFind, datasetsImport, osmImport];
