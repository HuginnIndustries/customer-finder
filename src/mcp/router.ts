// A06 D064 / D067 / D069 mcp/router — per tool call, where it runs: locally (A05, unchanged) or in a running `serve`
// through its agent route (`POST /api/v1/agent/call`, mcp/agent-client).
// - **Reads stay local** (D069): every read tool runs on a local read-only App — never a route request — except
//   `operation_get` of an operation a routed call started (below).
// - **Write and egress tools** route when the instance lock is held by mode `serve` AND `server.json` names that live
//   pid with an `agent` block (`target()`); an agent block of another protocol (`rpc`) is `config_error` naming both
//   versions (nothing runs). Otherwise the call runs locally through the write slot; if the slot then fails busy
//   because `serve` took the lock meanwhile, the router looks again and forwards.
// - **Fallback** (§2): a forward that cannot connect (serve stopped between the decision and the call) is retried ONCE
//   locally through the write slot; after a local busy → forward, a failed connection ends in that busy error.
// - **Egress** (§5): the PREPARE phase (plan-token check, consent — the MRTR round — and the local drift check) always
//   runs here; plan tokens and the human's answer never leave this process. The approved execution is forwarded as
//   `consent {request, plan, planFingerprint, followUp?}`; the token is taken before the forward (single use) and put
//   back when serve did not use it (not reachable, or refused before anything started). serve runs the EXECUTE phase
//   (it recomputes the plan and refuses drift). A §7.3 follow-up from serve becomes a follow-up plan token minted
//   here from the plan this process forwarded: `ask` + a client that can ask → the second consent round in the same
//   call; else `followUpPlanToken` in the result; the confirmed re-run is forwarded with `followUp: true`.
// - **Operations** (§5): an operation a routed call started runs in serve; the shell's table records it as remote.
//   `operation_get` / `operation_cancel` of a remote id are forwarded to that serve (its `waitMs` long-poll there;
//   progress relayed from the response); cancelling the starting call aborts its request, and serve cancels the
//   operation. A remote id whose serve is gone → `not_found` "the server that ran this operation has stopped".
// - **Limits** (D067): this process's call-rate cap counted the call at entry (server.ts); a forwarded destructive
//   call reserves its items in this process's cap first (serve then applies its own per-token cap) and keeps the
//   items that succeeded.
// - Arguments are forwarded as the client sent them (validated and cap-checked here; serve validates again). A
//   relative `csv_import` path is made absolute against this process's working directory first, so it names the same
//   file in serve.
import path from "node:path";
import { type AgentContext, isNeedsConsent, type NeedsConsent } from "../agent/context.js";
import {
  CANCELLED_BEFORE_START_MESSAGE,
  type EgressCallArgs,
  egressConsentRequest,
  executeEgress,
  isEgressTool,
  prepareEgress,
} from "../agent/egress-tools.js";
import type { PlanRecord } from "../agent/plan.js";
import {
  AGENT_RPC,
  type AgentCall,
  type AgentCallResponse,
  type FollowUpWire,
  SERVER_STOPPED_MESSAGE,
  versionMismatchMessage,
} from "../agent/rpc.js";
import type { ToolOutput, ToolSpec } from "../agent/tool.js";
import { destructiveItems, WRITE_TOOLS } from "../agent/write-tools.js";
import { instanceLockHolder } from "../app/lock.js";
import { readServerInfo } from "../app/server-info.js";
import { isServiceError, ServiceError } from "../domain/model/index.js";
import type { ProgressEvent } from "../services/operations/index.js";
import {
  type AgentClient,
  CallRefusedError,
  httpAgentClient,
  NotConnectedError,
  type RouteTarget,
} from "./agent-client.js";
import type { RemoteOperation } from "./operations.js";
import type { McpShell } from "./shell.js";

/** A routed call's answer: the envelope `serve` built (wrapped by mcp/envelope `envelopeResult`). */
export interface Forwarded {
  readonly forwarded: Record<string, unknown>;
}

export function isForwarded(v: unknown): v is Forwarded {
  return v !== null && typeof v === "object" && "forwarded" in v;
}

const WRITE_NAMES = new Set(WRITE_TOOLS.map((t) => t.name));
/** How many forwarded tool names `Router.forwarded` keeps. */
export const MAX_FORWARD_LOG = 200;

/** The local write slot failed because `serve` holds the lock (A05 §4 `operation_busy`, details.mode). */
function busyByServe(e: unknown): boolean {
  return isServiceError(e, "operation_busy") && (e.details as { mode?: unknown } | undefined)?.mode === "serve";
}

/** Items of a forwarded batch that succeeded (kept against the destructive cap). */
function keptItems(envelope: Record<string, unknown>): number {
  if (envelope.ok !== true) return 0;
  const n = (envelope.data as { succeeded?: unknown } | null)?.succeeded;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

/** The arguments as forwarded: a relative csv_import path resolved here (the same file for serve). */
function forwardArgs(tool: string, raw: unknown): Record<string, unknown> {
  const a = { ...((raw ?? {}) as Record<string, unknown>) };
  if (tool === "csv_import" && typeof a.path === "string" && !path.isAbsolute(a.path)) a.path = path.resolve(a.path);
  return a;
}

/** `data.followUpPlanToken` set to this process's token (a copy; the envelope stays otherwise untouched). */
function withFollowUp(envelope: Record<string, unknown>, token: string): Record<string, unknown> {
  const data = envelope.data;
  if (envelope.ok !== true || data === null || typeof data !== "object") return envelope;
  return { ...envelope, data: { ...(data as Record<string, unknown>), followUpPlanToken: token } };
}

export class Router {
  readonly #shell: McpShell;
  readonly #client: AgentClient;
  /** The last MAX_FORWARD_LOG forwarded calls by tool name, in order (tests and diagnostics; never arguments). */
  readonly forwarded: string[] = [];

  constructor(shell: McpShell, client: AgentClient = httpAgentClient) {
    this.#shell = shell;
    this.#client = client;
  }

  /**
   * A06 §2: the `serve` to route a write to, or null (run locally): the lock is held by a live process in mode
   * `serve`, and `server.json` names that pid with an agent block. Reads files only (nothing is created).
   */
  target(): RouteTarget | null {
    const dir = this.#shell.dataDir;
    const holder = instanceLockHolder(dir, this.#shell.options.test?.isAlive);
    if (holder?.mode !== "serve") return null;
    const info = readServerInfo(dir);
    if (!info?.agent || info.pid !== holder.pid) return null;
    if (info.agent.rpc !== AGENT_RPC) {
      const serve = { version: info.agent.version, rpc: info.agent.rpc };
      const mcp = { version: this.#shell.version, rpc: AGENT_RPC };
      throw new ServiceError("config_error", versionMismatchMessage(info.pid, serve, mcp), {
        details: { pid: info.pid, serve, mcp },
      });
    }
    return { pid: info.pid, port: info.port, token: info.agent.token, version: info.agent.version };
  }

  /** Runs one validated tool call (`raw`: the arguments as sent, `args`: as parsed) where A06 says it runs. */
  async run(
    spec: ToolSpec,
    raw: unknown,
    args: unknown,
    ctx: AgentContext,
  ): Promise<ToolOutput<unknown> | NeedsConsent | Forwarded> {
    if (isEgressTool(spec.name)) return this.#egress(spec, args as EgressCallArgs, ctx);
    if (spec.name === "operation_get" || spec.name === "operation_cancel") return this.#operation(spec, raw, args, ctx);
    if (WRITE_NAMES.has(spec.name)) return this.#write(spec, raw, args, ctx);
    // D069: reads stay on the local read-only App
    return spec.run(args as never, ctx);
  }

  #body(tool: string, args: Record<string, unknown>, extra: Partial<AgentCall> = {}): AgentCall {
    return { rpc: AGENT_RPC, version: this.#shell.version, tool, args, editor: "agent", ...extra };
  }

  async #call(target: RouteTarget, body: AgentCall, ctx: AgentContext): Promise<AgentCallResponse> {
    this.forwarded.push(body.tool);
    if (this.forwarded.length > MAX_FORWARD_LOG) this.forwarded.shift();
    return this.#client.call(target, body, ctx.signal);
  }

  // ---------------------------------------------------------------- write tools

  async #write(spec: ToolSpec, raw: unknown, args: unknown, ctx: AgentContext) {
    const target = this.target();
    if (target) return this.#forwardWrite(spec, raw, args, ctx, target, null);
    try {
      return await spec.run(args as never, ctx);
    } catch (e) {
      // serve took the lock after we looked: look again and forward
      const again = busyByServe(e) ? this.target() : null;
      if (again) return this.#forwardWrite(spec, raw, args, ctx, again, e);
      throw e;
    }
  }

  async #forwardWrite(
    spec: ToolSpec,
    raw: unknown,
    args: unknown,
    ctx: AgentContext,
    target: RouteTarget,
    busy: unknown,
  ): Promise<ToolOutput<unknown> | NeedsConsent | Forwarded> {
    // D067: this process's destructive cap first (a refusal sends nothing); serve applies its per-token cap
    const n = destructiveItems(spec.name, raw);
    let reservation = n > 0 ? this.#shell.limits.reserveDestructive(n) : null;
    let kept = 0;
    try {
      let res: AgentCallResponse;
      try {
        res = await this.#call(target, this.#body(spec.name, forwardArgs(spec.name, raw)), ctx);
      } catch (e) {
        if (!(e instanceof NotConnectedError)) throw e;
        // a local attempt already failed busy: that is the answer (A06 §2: one retry only)
        if (busy !== null) throw busy;
        // serve stopped between the decision and the call: one local retry (the core reserves for itself)
        reservation?.settle(0);
        reservation = null;
        return await spec.run(args as never, ctx);
      }
      kept = keptItems(res.envelope);
      return this.#forwarded(spec, res, target, ctx, null, null);
    } finally {
      reservation?.settle(kept);
    }
  }

  // ---------------------------------------------------------------- egress tools

  async #egress(spec: ToolSpec, a: EgressCallArgs, ctx: AgentContext) {
    // PREPARE here, always: the token check and the consent gate (the MRTR round) stay in this process
    const approved = await prepareEgress(spec.name, a, ctx);
    if (isNeedsConsent(approved)) return approved;
    const target = this.target();
    if (target) return this.#forwardEgress(spec, a, approved.planToken, ctx, target, null);
    try {
      return await executeEgress(spec.name, a, approved.planToken, ctx);
    } catch (e) {
      const again = busyByServe(e) ? this.target() : null;
      if (again) return this.#forwardEgress(spec, a, approved.planToken, ctx, again, e);
      throw e;
    }
  }

  async #forwardEgress(
    spec: ToolSpec,
    a: EgressCallArgs,
    token: string,
    ctx: AgentContext,
    target: RouteTarget,
    busy: unknown,
  ): Promise<ToolOutput<unknown> | NeedsConsent | Forwarded> {
    const plans = this.#shell.planTokens;
    const entry = plans.peek(token, spec.name as PlanRecord["action"]);
    // review R6 parity: cancelled before anything started → nothing is forwarded, the token stays valid
    if (ctx.signal.aborted) throw new ServiceError("cancelled", CANCELLED_BEFORE_START_MESSAGE);
    // single use: a parallel call cannot forward the same approved plan twice
    plans.take(token, entry.action);
    const { token: _t, expiresAt: _e, seq: _s, followUp: _f, ...record } = entry;
    const consent = {
      request: entry.input,
      plan: { ...entry.plan, planToken: null, expiresAt: null },
      planFingerprint: entry.fingerprint,
      ...(entry.followUp ? { followUp: true as const } : {}),
    };
    let res: AgentCallResponse;
    try {
      res = await this.#call(target, this.#body(spec.name, {}, { waitMs: a.waitMs, consent }), ctx);
    } catch (e) {
      // serve refused the call itself (e.g. another app version): nothing ran, the token stays valid
      if (e instanceof CallRefusedError) plans.restore(entry);
      // after a connection the call may have run in serve: the token stays spent
      if (!(e instanceof NotConnectedError)) throw e;
      // nothing reached serve
      plans.restore(entry);
      if (busy !== null) throw busy;
      return executeEgress(spec.name, a, token, ctx);
    }
    // serve did not use the plan (it refused before starting anything): the token stays valid, as locally
    if (res.planSpent === false) plans.restore(entry);
    return this.#forwarded(spec, res, target, ctx, { record, callToken: a.planToken }, null);
  }

  // ---------------------------------------------------------------- operation handles

  async #operation(spec: ToolSpec, raw: unknown, args: unknown, ctx: AgentContext) {
    const id = (args as { operationId: string }).operationId;
    const table = this.#shell.operations;
    if (table.get(id) !== null) return spec.run(args as never, ctx);
    const remote = table.remote(id);
    if (remote) return this.#forwardOperation(spec, raw, ctx, remote);
    // an unknown handle: operation_cancel is a write tool (serve's table is shared by its MCP clients); operation_get
    // is a read and stays local (not_found)
    if (spec.name === "operation_cancel") return this.#write(spec, raw, args, ctx);
    return spec.run(args as never, ctx);
  }

  async #forwardOperation(spec: ToolSpec, raw: unknown, ctx: AgentContext, remote: RemoteOperation) {
    let current: RouteTarget | null;
    try {
      current = this.target();
    } catch {
      current = null;
    }
    // the serve that ran it is gone (stopped, or restarted with a new token): its operations were cancelled
    if (!current || current.pid !== remote.target.pid || current.token !== remote.target.token) {
      throw new ServiceError("not_found", SERVER_STOPPED_MESSAGE);
    }
    let res: AgentCallResponse;
    try {
      res = await this.#call(remote.target, this.#body(spec.name, forwardArgs(spec.name, raw)), ctx);
    } catch (e) {
      if (e instanceof NotConnectedError) throw new ServiceError("not_found", SERVER_STOPPED_MESSAGE);
      throw e;
    }
    return this.#forwarded(spec, res, remote.target, ctx, null, remote);
  }

  // ---------------------------------------------------------------- the answer

  #forwarded(
    spec: ToolSpec,
    res: AgentCallResponse,
    target: RouteTarget,
    ctx: AgentContext,
    egress: { record: PlanRecord; callToken: string } | null,
    remote: RemoteOperation | null,
  ): Forwarded | NeedsConsent {
    // the progress serve saw while the call waited (relayed: there is no SSE on the route)
    if (ctx.progress) for (const e of res.progress) ctx.progress(e as ProgressEvent);
    const table = this.#shell.operations;
    if (res.operation?.started) {
      table.recordRemote({
        operationId: res.operation.operationId,
        kind: res.operation.kind,
        target,
        ...(egress ? { record: egress.record } : {}),
      });
    }
    let envelope = res.envelope;
    if (res.followUp) {
      const op = res.operation ? (table.remote(res.operation.operationId) ?? remote) : remote;
      const token = this.#followUpToken(op, res.followUp);
      if (token !== null) {
        envelope = withFollowUp(envelope, token);
        // §7.3 second round in the same call: ask mode, a client that can ask
        if (egress && this.#shell.egress === "ask" && ctx.consent.canAsk) {
          return egressConsentRequest(spec.name, ctx, token, egress.callToken);
        }
      }
    }
    return { forwarded: envelope };
  }

  /** §7.3: this process's follow-up plan token for a remote import (minted once, from the plan it forwarded). */
  #followUpToken(op: RemoteOperation | null, d: FollowUpWire): string | null {
    if (!op?.record || op.record.action !== d.tool) return null;
    op.followUpToken ??= this.#shell.planTokens.issue({ ...op.record, followUp: { message: d.message } }).planToken;
    return op.followUpToken;
  }
}
