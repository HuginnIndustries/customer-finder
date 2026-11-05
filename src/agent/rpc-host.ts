// A06 D064 / D066 / D067 agent/rpc-host — the serve side of the agent RPC (`POST /api/v1/agent/call`): executes one
// forwarded tool call on serve's single App through the same tool core the MCP process runs. SDK- and HTTP-free —
// server/routes/agent is the HTTP shell (auth gate, body cap) around it.
// - **Handshake** (§3.4): the body's `rpc` and `version` are checked before anything else; a mismatch is
//   `config_error` "customer-finder serve (pid N) runs version X, this MCP server runs Y — restart one of them".
// - **Routable tools**: the write tools, the egress tools and `operation_get` (a routed operation's state); every
//   read tool stays in the MCP process (D069, ruling 3), `plan` included — serve has no plan tokens.
// - **Validation again** (§5): serve never trusts the caller's checks — the per-call cap and the tool's zod schema run
//   here too; `editor` must be `agent`.
// - **Access**: serve's one App for reads and writes (`hold()` is a no-op: serve holds the instance lock for its
//   lifetime); operations run in serve's OperationManager (the web app shows them) and are tracked in this host's
//   operation table, shared by every MCP client of this serve.
// - **Limits** (§5, D067): one rolling call-rate and destructive cap per agent token — one token per serve launch, so
//   every MCP client routing to this serve shares it; the MCP side keeps its own per-process caps in addition. The
//   core reserves and settles in it as locally (PR #2 review P2-3: edit items that clear or overwrite a stored value,
//   an export that replaces a file); the answer reports what the call kept (`destructive`) so the MCP process can
//   settle its own reservation to it.
// - **Egress — EXECUTE phase only** (§5): the forwarded consent `{request, plan, planFingerprint, followUp?}` becomes
//   the call's one plan handle; the core's execute phase recomputes the plan for `request` on serve's own config and
//   compares (`planDrift`) — a mismatch is `conflict` "the plan changed — plan again" and nothing is sent; the
//   caller's fingerprint is never trusted without recomputing. The human was asked in the MCP process; serve cannot
//   ask (same trust as the CLI, §3.5). An oversized download that ends `needs_confirmation` becomes a follow-up
//   descriptor (`followUp`) instead of a plan token: the MCP process mints its own.
// - **Redaction**: the envelope is redacted with serve's redactor before it is returned (the MCP side redacts again).
// - **Log**: one `agent.call` line per call (tool, outcome, error kind, duration) — never arguments or the token.
import { randomBytes } from "node:crypto";
import type { App } from "../app/container.js";
import { instanceLockHolder } from "../app/lock.js";
import { type ErrorKind, ServiceError } from "../domain/model/index.js";
import type { ProgressEvent } from "../services/operations/index.js";
import {
  type AgentAccess,
  type AgentContext,
  type AgentLease,
  type AgentLimits,
  type DestructiveReservation,
  isNeedsConsent,
} from "./context.js";
import { EGRESS_TOOLS, executeEgress, isEgressTool } from "./egress-tools.js";
import { argumentError, errorEnvelope, okEnvelope, redactDeep } from "./envelope.js";
import { RollingLimits } from "./limits.js";
import { OperationTable } from "./operation-table.js";
import { type AgentOperations, DEFAULT_WAIT_MS } from "./operations.js";
import {
  type AgentPlans,
  computePlan,
  PLAN_TOKEN_TTL_MS,
  type PlanAction,
  type PlanRecord,
  type PlanTokenEntry,
} from "./plan.js";
import { READ_TOOLS } from "./read-tools.js";
import {
  AGENT_RPC,
  type AgentCall,
  type AgentCallResponse,
  AgentHandshakeSchema,
  type ConsentWire,
  type FollowUpWire,
  MAX_PROGRESS_EVENTS,
  versionMismatchMessage,
} from "./rpc.js";
import { overCap, type ToolSpec } from "./tool.js";
import { WRITE_TOOLS } from "./write-tools.js";

/** The tools a routed call may name (§2, D069). */
const ROUTABLE: ReadonlyMap<string, ToolSpec> = new Map(
  [...WRITE_TOOLS, ...EGRESS_TOOLS, ...READ_TOOLS.filter((t) => t.name === "operation_get")].map((t) => [t.name, t]),
);

/** The routable tool names (tests, docs). */
export const ROUTABLE_TOOLS: readonly string[] = [...ROUTABLE.keys()];

export const SERVE_TOO_MANY_OPERATIONS_MESSAGE =
  "50 operations are already running in customer-finder serve for agents — wait for one to finish (operation_get) or cancel one (operation_cancel)";
const UNKNOWN_PLAN_MESSAGE = "Unknown, used or expired plan token — plan again";
/** At most this many follow-up descriptors are remembered (oldest dropped). */
const MAX_FOLLOW_UPS = 64;

const NO_HOLD: AgentLease = { hold: () => () => undefined };

/** serve's data access: its one App, for reads and writes (it holds the instance lock for its lifetime). */
class ServeAccess implements AgentAccess {
  constructor(readonly app: App) {}
  async read<T>(fn: (app: App) => Promise<T> | T): Promise<T> {
    return fn(this.app);
  }
  async write<T>(fn: (app: App, lease: AgentLease) => Promise<T> | T): Promise<T> {
    return fn(this.app, NO_HOLD);
  }
  get liveWriteApp(): App {
    return this.app;
  }
}

/** §7.3 over the route: follow-up records keyed by the internal handle the core minted at settle. */
class FollowUps {
  readonly #m = new Map<string, FollowUpWire>();

  add(rec: PlanRecord, now: number): { planToken: string; expiresAt: string } {
    const token = `fu_${randomBytes(16).toString("base64url")}`;
    this.#m.set(token, {
      tool: rec.action,
      request: rec.input,
      planFingerprint: rec.fingerprint,
      message: rec.followUp?.message ?? "the download needs confirmation",
    });
    while (this.#m.size > MAX_FOLLOW_UPS) {
      const oldest = this.#m.keys().next().value;
      if (oldest === undefined) break;
      this.#m.delete(oldest);
    }
    return { planToken: token, expiresAt: new Date(now + PLAN_TOKEN_TTL_MS).toISOString() };
  }

  get(token: string): FollowUpWire | null {
    return this.#m.get(token) ?? null;
  }
}

/**
 * The plan handles of ONE routed egress call: the forwarded consent, seeded as the only entry. `take` / `discard`
 * mark it spent (the MCP process keeps its own token valid when serve did not use it); `restore` (PR #2 review P2-7:
 * the operation was refused at start, nothing was sent) marks it unused again, so the answer says `planSpent: false`
 * and the MCP process restores its token, as a local call would; `issue` (the §7.3 follow-up, at settle) records a
 * descriptor for the MCP process.
 */
class RoutedPlans implements AgentPlans {
  #entry: PlanTokenEntry | null = null;
  #seeded: string | null = null;
  spent = false;

  constructor(
    readonly followUps: FollowUps,
    readonly now: () => number,
  ) {}

  seed(rec: PlanRecord): string {
    const token = `rt_${randomBytes(16).toString("base64url")}`;
    this.#entry = { ...rec, token, expiresAt: this.now() + PLAN_TOKEN_TTL_MS, seq: 1 };
    this.#seeded = token;
    return token;
  }

  issue(rec: PlanRecord): { planToken: string; expiresAt: string } {
    return this.followUps.add(rec, this.now());
  }

  peek(token: string, tool: PlanAction): PlanTokenEntry {
    const e = this.#entry;
    if (!e || e.token !== token || e.action !== tool) {
      throw new ServiceError("not_found", UNKNOWN_PLAN_MESSAGE, { details: { tool } });
    }
    return e;
  }

  take(token: string, tool: PlanAction): PlanTokenEntry {
    const e = this.peek(token, tool);
    this.#entry = null;
    this.spent = true;
    return e;
  }

  discard(token: string): void {
    if (this.#entry?.token !== token) return;
    this.#entry = null;
    this.#seeded = null;
    this.spent = true;
  }

  /** P2-7: the taken seed comes back (refused at start, nothing sent); a discarded (drifted) plan stays spent. */
  restore(entry: PlanTokenEntry): void {
    if (this.#entry !== null || entry.token !== this.#seeded) return;
    this.#entry = entry;
    this.spent = false;
  }
}

/**
 * One call's view of the per-token destructive cap (PR #2 review P2-3): reserves in serve's limits and counts what the
 * call kept, which the answer reports as `destructive` (the MCP process settles its own reservation to it).
 */
class CallLimits implements AgentLimits {
  kept = 0;
  constructor(readonly limits: AgentLimits) {}

  reserveDestructive(n: number): DestructiveReservation {
    const r = this.limits.reserveDestructive(n);
    let settled = false;
    return {
      settle: (kept) => {
        if (settled) return;
        settled = true;
        r.settle(kept);
        this.kept += Math.min(Math.max(0, n), Math.max(0, Math.trunc(kept)));
      },
    };
  }
}

/** serve has no plan tokens (A06 §5): a routed non-egress call never needs one. */
const NO_PLANS: AgentPlans = {
  issue: () => {
    throw new ServiceError("internal", "customer-finder serve issues no plan tokens");
  },
  peek: () => {
    throw new ServiceError("not_found", UNKNOWN_PLAN_MESSAGE);
  },
  take: () => {
    throw new ServiceError("not_found", UNKNOWN_PLAN_MESSAGE);
  },
  discard: () => undefined,
  restore: () => undefined,
};

export interface AgentRpcHostOptions {
  app: App;
  /** serve's process id (named in the version refusal). Default: this process. */
  pid?: number;
  /** The app version serve answers for (default `app.version`; tests simulate a skew with it). */
  version?: string;
  /** The clock of the per-token limits and the operation table (ms; default `Date.now`). */
  now?: () => number;
}

export class AgentRpcHost {
  /** The rolling call-rate and destructive caps of this serve's agent token (§5, D067). */
  readonly limits: RollingLimits;
  /** The operations routed calls started, shared by every MCP client of this serve (§5). */
  readonly operations: OperationTable;
  readonly #app: App;
  readonly #access: ServeAccess;
  readonly #followUps = new FollowUps();
  readonly #pid: number;
  readonly #version: string;
  readonly #now: () => number;

  constructor(o: AgentRpcHostOptions) {
    this.#app = o.app;
    this.#access = new ServeAccess(o.app);
    this.#pid = o.pid ?? process.pid;
    this.#version = o.version ?? o.app.version;
    this.#now = o.now ?? Date.now;
    this.limits = new RollingLimits(this.#now);
    this.operations = new OperationTable(this.#now, { busyMessage: SERVE_TOO_MANY_OPERATIONS_MESSAGE });
  }

  get version(): string {
    return this.#version;
  }

  /** serve's process id (named in the version refusal and the hello answer, D071). */
  get pid(): number {
    return this.#pid;
  }

  /** §3.4: refuses another protocol or app version (`config_error`, both versions named) before anything is read. */
  handshake(raw: unknown): void {
    const h = AgentHandshakeSchema.safeParse(raw);
    if (!h.success) {
      throw new ServiceError("validation", "An agent call needs rpc and version", {
        fields: [{ path: "rpc", message: "Required: the agent protocol and app version" }],
      });
    }
    if (h.data.rpc === AGENT_RPC && h.data.version === this.#version) return;
    const serve = { version: this.#version, rpc: AGENT_RPC };
    const mcp = { version: h.data.version, rpc: h.data.rpc };
    throw new ServiceError("config_error", versionMismatchMessage(this.#pid, serve, mcp), {
      details: { pid: this.#pid, serve, mcp },
    });
  }

  /**
   * The call-level checks (an HTTP refusal, nothing runs): a routable tool, consent exactly for egress tools. Public so
   * the route runs them before execution (its refusals answer `planSpent: false`, D073); `call` runs them again.
   */
  admit(call: AgentCall): ToolSpec {
    const spec = ROUTABLE.get(call.tool);
    const refuse = (path: string, message: string) =>
      new ServiceError("validation", message, { fields: [{ path, message }] });
    if (!spec) {
      throw refuse(
        "tool",
        `${call.tool} does not run on the agent route — only write and egress tools and operation_get (reads stay in the MCP process)`,
      );
    }
    if (isEgressTool(spec.name)) {
      if (!call.consent) throw refuse("consent", `${spec.name} needs the consent the MCP process approved`);
      if (call.consent.request.action !== spec.name || call.consent.plan.action !== spec.name) {
        throw refuse("consent", `The consent is for another tool, not ${spec.name}`);
      }
      if (Object.keys(call.args).length > 0) {
        throw refuse("args", `${spec.name} takes no args on the agent route (the plan token stays in the MCP process)`);
      }
    } else {
      if (call.consent) throw refuse("consent", `${spec.name} takes no consent`);
      if (call.waitMs !== undefined) throw refuse("waitMs", `${spec.name} takes waitMs in its args`);
    }
    return spec;
  }

  /** Executes one forwarded call (A06 §5). Call-level refusals throw; tool errors are the envelope's. */
  async call(call: AgentCall, signal: AbortSignal): Promise<AgentCallResponse> {
    const started = performance.now();
    const spec = this.admit(call);
    const events: ProgressEvent[] = [];
    const seen: { id: string | null; started: boolean } = { id: null, started: false };
    let plans: RoutedPlans | null = null;
    const limits = new CallLimits(this.limits);
    let envelope: Record<string, unknown>;
    try {
      // §5: the per-token call-rate cap counts every routed call
      this.limits.admitCall();
      let out: Awaited<ReturnType<ToolSpec["run"]>>;
      if (call.consent) {
        plans = new RoutedPlans(this.#followUps, this.#now);
        const ctx = this.#context(signal, plans, limits, events, seen);
        const token = plans.seed(this.#record(spec.name as PlanAction, call.consent));
        out = await executeEgress(spec.name, { planToken: token, waitMs: call.waitMs ?? DEFAULT_WAIT_MS }, token, ctx);
      } else {
        // §5: serve validates again — the batch cap, then the tool's own schema
        const over = overCap(spec, call.args);
        if (over) throw over;
        const parsed = spec.input.safeParse(call.args);
        if (!parsed.success) throw argumentError(spec.name, parsed.error);
        out = await spec.run(parsed.data, this.#context(signal, NO_PLANS, limits, events, seen));
      }
      if (isNeedsConsent(out)) throw new ServiceError("internal", "customer-finder serve cannot ask for consent");
      envelope = okEnvelope({
        data: out.data,
        untrusted: out.untrusted ?? spec.untrusted,
        ...(out.attribution ? { attribution: out.attribution } : {}),
        ...(out.warnings ? { warnings: out.warnings } : {}),
      });
    } catch (e) {
      envelope = errorEnvelope(e);
    }
    const followUp = this.#followUpOf(envelope);
    const state = seen.id === null ? null : this.operations.get(seen.id);
    const redactor = this.#app.redactor;
    const res: AgentCallResponse = {
      rpc: AGENT_RPC,
      envelope: redactDeep(envelope, redactor),
      progress: events.slice(-MAX_PROGRESS_EVENTS).map((e) => ({
        seq: e.seq,
        at: e.at,
        event: redactor.redact(e.event),
        ...(e.data ? { data: redactDeep(e.data, redactor) } : {}),
      })),
    };
    if (state) {
      res.operation = { operationId: state.operationId, kind: state.kind, status: state.status, started: seen.started };
    }
    if (followUp) res.followUp = redactDeep(followUp, redactor);
    // D073 (review S2): explicit on every answer — a refusal before execution (the per-token call-rate cap included,
    // which runs before the consent is seeded) is `false`, so the MCP process keeps its plan token valid
    res.planSpent = plans?.spent ?? false;
    // P2-3: what this call kept against the per-token destructive cap (the MCP process settles its reservation to it)
    res.destructive = limits.kept;
    const error = envelope.ok === false ? (envelope.error as { kind?: ErrorKind } | undefined) : undefined;
    this.#app.logger.info("agent.call", {
      tool: spec.name,
      ok: envelope.ok === true,
      kind: error?.kind ?? null,
      ms: Math.round(performance.now() - started),
    });
    return res;
  }

  /** The forwarded consent as the call's plan record, its request recomputed on serve's own config. */
  #record(tool: PlanAction, consent: ConsentWire): PlanRecord {
    const now = computePlan(this.#app, consent.request, "allow");
    return {
      action: tool,
      input: consent.request,
      request: now.request,
      plan: consent.plan,
      fingerprint: consent.planFingerprint,
      // §7.3 the confirmed re-run (`confirm: true`) of an oversized download
      ...(consent.followUp ? { followUp: { message: "confirmed in the MCP process" } } : {}),
    };
  }

  /** §7.3: the follow-up descriptor behind an internal follow-up handle (removed from the returned data). */
  #followUpOf(envelope: Record<string, unknown>): FollowUpWire | null {
    if (envelope.ok !== true) return null;
    const data = envelope.data as Record<string, unknown> | null;
    if (data === null || typeof data !== "object" || typeof data.followUpPlanToken !== "string") return null;
    const d = this.#followUps.get(data.followUpPlanToken);
    delete data.followUpPlanToken;
    return d;
  }

  #context(
    signal: AbortSignal,
    plans: AgentPlans,
    limits: AgentLimits,
    events: ProgressEvent[],
    seen: { id: string | null; started: boolean },
  ): AgentContext {
    const table = this.operations;
    const touch = (id: string) => {
      if (seen.id === null) seen.id = id;
    };
    const operations: AgentOperations = {
      admit: () => table.admit(),
      track: (op, onSettled) => {
        seen.id = op.operationId;
        seen.started = true;
        return table.track(op, onSettled);
      },
      get: (id) => {
        touch(id);
        return table.get(id);
      },
      wait: (id, ms, s, p) => {
        touch(id);
        return table.wait(id, ms, s, p);
      },
      cancel: (id) => {
        touch(id);
        return table.cancel(id);
      },
      attribution: (id) => table.attribution(id),
    };
    const app = this.#app;
    return {
      access: this.#access,
      operations,
      plans,
      limits,
      // the human was asked in the MCP process; serve can never ask (§5)
      consent: { canAsk: false, accepted: () => null },
      host: {
        version: this.#version,
        dataDir: app.paths.root,
        // a routed egress call is already approved: the forwarded consent is the confirmation
        egress: "allow",
        era: "modern",
        lockHolder: () => instanceLockHolder(app.paths.root),
      },
      editor: "agent",
      now: this.#now,
      signal,
      progress: (e) => {
        events.push(e);
        if (events.length > MAX_PROGRESS_EVENTS) events.shift();
      },
    };
  }
}
