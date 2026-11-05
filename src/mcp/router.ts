// A06 D064 / D067 / D069 / D071 mcp/router — per tool call, where it runs: locally (A05, unchanged) or in a running
// `serve` through its agent route (`POST /api/v1/agent/call`, mcp/agent-client).
// - **Reads stay local** (D069): every read tool runs on a local read-only App — never a route request — except
//   `operation_get` of an operation a routed call started (below).
// - **Write and egress tools** route when the instance lock is held by mode `serve` AND `server.json` names that live
//   pid with an `agent` block (`target()`); an agent block of another protocol (`rpc`) is `config_error` naming both
//   versions (nothing runs). Otherwise the call runs locally through the write slot; if the slot then fails busy
//   because `serve` took the lock meanwhile, the router looks again and forwards — D075 (review S7): while serve holds
//   the lock but has not written `server.json` yet (it does once it listens), it looks every 100 ms for up to 2 s.
// - **Authenticity** (D071): the client proves the listener is this data directory's serve (the hello) before the
//   token or any argument leaves this process, and verifies the signature of every answer. A listener that cannot
//   prove it (a stale `server.json` whose port another program took over) gets nothing: `server.json` is treated as
//   stale — the call runs through the local write slot, which reports the lock holder honestly (busy) while the lock
//   is still held — and a stderr line (never the token) names the port: at most one per listener and minute (P3-7: a
//   later failure of the same listener is reported again, not suppressed forever). The agent token read from
//   `server.json` is registered with this process's redactor (review S6). The `untrusted` pointers of a forwarded answer are the union
//   of serve's and this process's own for the tool (a peer can never shrink them).
// - **Fallback** (§2): a forward that cannot connect (serve stopped between the decision and the call) or whose hello
//   fails (D071, nothing but the hello sent) is retried ONCE locally through the write slot; after a local busy →
//   forward, it ends in that busy error.
// - **Egress** (§5): the PREPARE phase (plan-token check, consent — the MRTR round — and the local drift check) always
//   runs here; plan tokens and the human's answer never leave this process. The approved execution is forwarded as
//   `consent {request, plan, planFingerprint, followUp?}`; the token is taken before the forward (single use) and put
//   back ONLY (D073, review S5) when no connection was made / the hello failed (nothing sent), the call was cancelled
//   before its request was written (P3-2), or serve's signature-verified answer says `planSpent: false` — a 5xx, an
//   unsigned or a cut-off answer keeps it spent. serve runs the EXECUTE phase
//   (it recomputes the plan and refuses drift). A §7.3 follow-up from serve becomes a follow-up plan token minted
//   here from the plan this process forwarded: `ask` + a client that can ask → the second consent round in the same
//   call; else `followUpPlanToken` in the result; the confirmed re-run is forwarded with `followUp: true`.
// - **Operations** (§5): an operation a routed call started runs in serve; the shell's table records it as remote.
//   `operation_get` / `operation_cancel` of a remote id are forwarded to that serve (its `waitMs` long-poll there;
//   progress relayed from the response); cancelling the starting call aborts its request, and serve cancels the
//   operation. A remote id whose serve is gone (no live `serve` holder, or one with another token) → `not_found` "the
//   server that ran this operation has stopped". P3-7: a forward to a live serve that sends nothing but (at most) the
//   hello is retried — 3 attempts, 200 ms apart, looking again before each — and then is a retryable `operation_busy`
//   "it may still be running", never `not_found`. P3-1: when this process shuts down, every remote handle still
//   running is cancelled in its serve (`cancelRemote`: in parallel, ≤ 1 s in total, through the signed path), so a
//   routed operation ends like a local one (A05 §3).
// - **Limits** (D067): this process's call-rate cap counted the call at entry (server.ts); a forwarded destructive
//   call reserves its items in this process's cap first (serve then applies its own per-token cap) and keeps what
//   serve's signed answer says it kept (`destructive`: the items that succeeded); a refusal that sent nothing (or
//   serve's signed refusal) gives them all back, an ambiguous failure after the connection (a 5xx, an unsigned,
//   cut-off or timed-out answer — the call may have run) keeps them all (P3-8). PR #2 review P2-3: for
//   prospects_update / contacts_update / outreach_update the reserved items are those that would clear or overwrite
//   a stored non-empty value, judged on this process's read-only App (`overwriteItems`), and an `export` with
//   `overwrite: true` that would replace a non-empty file reserves one; serve's count settles them.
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
import { errorUntrusted } from "../agent/envelope.js";
import type { PlanRecord } from "../agent/plan.js";
import {
  AGENT_RPC,
  type AgentCall,
  type AgentCallResponse,
  type FollowUpWire,
  SERVER_STOPPED_MESSAGE,
  serverUnreachableMessage,
  versionMismatchMessage,
} from "../agent/rpc.js";
import type { ErrorBody } from "../agent/schemas.js";
import type { ToolOutput, ToolSpec } from "../agent/tool.js";
import { destructiveItems, OVERWRITE_TOOLS, overwriteItems, WRITE_TOOLS } from "../agent/write-tools.js";
import { instanceLockHolder } from "../app/lock.js";
import { readServerInfo } from "../app/server-info.js";
import { isServiceError, ServiceError } from "../domain/model/index.js";
import type { ProgressEvent } from "../services/operations/index.js";
import {
  type AgentClient,
  CallRefusedError,
  CancelledUnsentError,
  httpAgentClient,
  NotConnectedError,
  type RouteTarget,
  UnverifiedServeError,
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

/**
 * D071 (review S1c): the forwarded envelope's `untrusted` as the union of serve's list and this process's own pointers
 * for the tool (`spec.untrusted` for a success, `errorUntrusted` for an error) — a peer can only add to it.
 */
export function withOwnUntrusted(
  envelope: Record<string, unknown>,
  spec: Pick<ToolSpec, "untrusted">,
): Record<string, unknown> {
  const remote = Array.isArray(envelope.untrusted)
    ? envelope.untrusted.filter((p): p is string => typeof p === "string")
    : [];
  const error = envelope.error;
  const own =
    envelope.ok === true
      ? spec.untrusted
      : error !== null && typeof error === "object"
        ? errorUntrusted(error as ErrorBody)
        : ["/message"];
  return { ...envelope, untrusted: [...new Set([...remote, ...own])] };
}

/** Is `e` a forward that sent nothing but (at most) the hello (no connection, or an unverified listener)? */
function unsent(e: unknown): e is NotConnectedError | UnverifiedServeError {
  return e instanceof NotConnectedError || e instanceof UnverifiedServeError;
}

/** D075 (review S7): how long the router waits for serve's `server.json` after a busy by serve (injectable for tests). */
export interface RouterOptions {
  /** Default 2 000 ms. */
  serveWaitMs?: number;
  /** Default 100 ms. */
  serveWaitStepMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The one-line stderr notice of an unverified listener (default: process.stderr). */
  log?: (line: string) => void;
  /** The clock of the stderr notice's rate limit (ms; default: the shell's clock). */
  now?: () => number;
}

export const SERVE_WAIT_MS = 2_000;
export const SERVE_WAIT_STEP_MS = 100;
/** P3-7: attempts of a forwarded `operation_get` / `operation_cancel` whose serve is alive but not reachable. */
export const OPERATION_ATTEMPTS = 3;
/** P3-7: the pause between those attempts. */
export const OPERATION_RETRY_MS = 200;
/** P3-7: at most one stderr notice per listener in this window. */
export const REPORT_WINDOW_MS = 60_000;
/** P3-1: the whole budget of the shutdown's remote cancels (in parallel). */
export const SHUTDOWN_CANCEL_MS = 1_000;

/** `data.followUpPlanToken` set to this process's token (a copy; the envelope stays otherwise untouched). */
function withFollowUp(envelope: Record<string, unknown>, token: string): Record<string, unknown> {
  const data = envelope.data;
  if (envelope.ok !== true || data === null || typeof data !== "object") return envelope;
  return { ...envelope, data: { ...(data as Record<string, unknown>), followUpPlanToken: token } };
}

export class Router {
  readonly #shell: McpShell;
  readonly #client: AgentClient;
  readonly #waitMs: number;
  readonly #stepMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  /** P3-7: when each listener was last reported unverified (one stderr line per listener and window). */
  readonly #reported = new Map<string, number>();
  /** The last MAX_FORWARD_LOG forwarded calls by tool name, in order (tests and diagnostics; never arguments). */
  readonly forwarded: string[] = [];

  constructor(shell: McpShell, client: AgentClient = httpAgentClient, o: RouterOptions = {}) {
    this.#shell = shell;
    this.#client = client;
    this.#waitMs = o.serveWaitMs ?? SERVE_WAIT_MS;
    this.#stepMs = o.serveWaitStepMs ?? SERVE_WAIT_STEP_MS;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#log = o.log ?? ((line) => void process.stderr.write(line));
    this.#now = o.now ?? (() => shell.now());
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
    // review S6: an echo of the token anywhere in a result of this process is redacted like a key
    this.#shell.redactor.register(info.agent.token);
    return { pid: info.pid, port: info.port, token: info.agent.token, version: info.agent.version };
  }

  /**
   * After the local write slot failed busy: the serve to forward to, or null (the busy error stands). D075 (review
   * S7): serve takes the lock before it listens and writes `server.json` after, so while the holder is a live `serve`
   * and `server.json` is not written yet (missing, or still an earlier serve's) the router looks again every 100 ms
   * for up to 2 s. A `server.json` that names the holder without an agent block is final (an older serve): no wait.
   */
  async #targetAfterBusy(busy: unknown, ctx: AgentContext): Promise<RouteTarget | null> {
    if (!busyByServe(busy)) return null;
    for (let waited = 0; ; waited += this.#stepMs) {
      const t = this.target();
      if (t) return t;
      if (waited >= this.#waitMs || ctx.signal.aborted) return null;
      const holder = instanceLockHolder(this.#shell.dataDir, this.#shell.options.test?.isAlive);
      if (holder?.mode !== "serve") return null;
      const info = readServerInfo(this.#shell.dataDir);
      if (info !== null && info.pid === holder.pid && !info.agent) return null;
      await this.#sleep(this.#stepMs);
    }
  }

  /** D071 / P3-7: a stderr line per unverified listener and minute (the port and the reason — never the token). */
  #reportUnverified(target: RouteTarget, e: unknown): void {
    if (!(e instanceof UnverifiedServeError)) return;
    const key = `${target.pid}:${target.port}`;
    const now = this.#now();
    const last = this.#reported.get(key);
    if (last !== undefined && now - last < REPORT_WINDOW_MS) return;
    this.#reported.set(key, now);
    // the table stays small: listeners not reported for a window are forgotten
    for (const [k, at] of this.#reported) if (now - at >= REPORT_WINDOW_MS && k !== key) this.#reported.delete(k);
    this.#log(
      this.#shell.redactor.redact(
        `customer-finder mcp: not routing to 127.0.0.1:${target.port} (server.json names serve pid ${target.pid}): ${e.reason} — treating server.json as stale\n`,
      ),
    );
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
      // serve took the lock after we looked: look again (D075: wait for its server.json) and forward
      const again = await this.#targetAfterBusy(e, ctx);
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
    // D067: this process's destructive cap first (a refusal sends nothing); serve applies its per-token cap. PR #2
    // review P2-3: edit items that would clear or overwrite a stored value (and an export replacing a file) count
    // too — judged here on a read-only App over the shared data, the same upper bound serve's core reserves, and
    // settled to what serve's signed answer says it kept (`destructive`)
    const edits = OVERWRITE_TOOLS.has(spec.name)
      ? await ctx.access.read((app) => overwriteItems(app, spec.name, args))
      : 0;
    const n = destructiveItems(spec.name, raw) + edits;
    let reservation = n > 0 ? this.#shell.limits.reserveDestructive(n) : null;
    let kept = 0;
    try {
      let res: AgentCallResponse;
      try {
        res = await this.#call(target, this.#body(spec.name, forwardArgs(spec.name, raw)), ctx);
      } catch (e) {
        // P3-2: cancelled before the call was written — nothing ran (the reservation is given back)
        if (e instanceof CancelledUnsentError) throw e;
        if (!unsent(e)) {
          // P3-8: serve's signed refusal ran nothing; anything else after the connection may have run — keep it all
          if (!(e instanceof CallRefusedError)) kept = n;
          throw e;
        }
        // D071: an unverified listener got nothing but the hello — server.json is stale
        this.#reportUnverified(target, e);
        // a local attempt already failed busy: that is the answer (A06 §2: one retry only)
        if (busy !== null) throw busy;
        // serve stopped between the decision and the call (or server.json is stale): one local retry (the core
        // reserves for itself; it reports the lock holder honestly if the lock is still held)
        reservation?.settle(0);
        reservation = null;
        return await spec.run(args as never, ctx);
      }
      // P2-3: serve's count of what it kept (an older peer without it: the items that succeeded); never above n
      kept = res.destructive ?? keptItems(res.envelope);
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
      const again = await this.#targetAfterBusy(e, ctx);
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
      // P3-2: cancelled before the call was written (during the hello): nothing was sent — the token stays valid
      if (e instanceof CancelledUnsentError) {
        plans.restore(entry);
        throw new ServiceError("cancelled", CANCELLED_BEFORE_START_MESSAGE);
      }
      if (unsent(e)) {
        // nothing reached serve (no connection, or an unverified listener got only the hello): the token stays valid
        this.#reportUnverified(target, e);
        plans.restore(entry);
        if (busy !== null) throw busy;
        return executeEgress(spec.name, a, token, ctx);
      }
      // D073 (review S5): serve's signed refusal says it did not use the plan (e.g. another app version) — the token
      // stays valid; anything else after a connection (a 5xx, an unsigned or cut-off answer) may have run: spent
      if (e instanceof CallRefusedError && e.planSpent === false) plans.restore(entry);
      throw e;
    }
    // serve did not use the plan (its signed answer says so: it refused before starting anything): valid, as locally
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

  /** Whether the serve that `remote` runs in is still the one `server.json` and the lock name (alive, same token). */
  #servesStill(remote: RemoteOperation): boolean {
    let current: RouteTarget | null;
    try {
      current = this.target();
    } catch {
      current = null;
    }
    return current !== null && current.pid === remote.target.pid && current.token === remote.target.token;
  }

  async #forwardOperation(spec: ToolSpec, raw: unknown, ctx: AgentContext, remote: RemoteOperation) {
    const body = this.#body(spec.name, forwardArgs(spec.name, raw));
    for (let attempt = 1; ; attempt++) {
      // the serve that ran it is gone (stopped — its lock released or its pid dead —, or restarted with a new
      // token): its operations were cancelled
      if (!this.#servesStill(remote)) throw new ServiceError("not_found", SERVER_STOPPED_MESSAGE);
      let res: AgentCallResponse;
      try {
        res = await this.#call(remote.target, body, ctx);
      } catch (e) {
        if (!unsent(e)) throw e;
        this.#reportUnverified(remote.target, e);
        // P3-7: serve is alive but did not take the call (nothing but the hello was sent): retry, then a retryable
        // error — the operation may still be running there
        if (attempt >= OPERATION_ATTEMPTS || ctx.signal.aborted) {
          throw new ServiceError("operation_busy", serverUnreachableMessage(remote.target.pid), {
            details: { pid: remote.target.pid, mode: "serve", operationId: remote.operationId },
          });
        }
        await this.#sleep(OPERATION_RETRY_MS);
        continue;
      }
      return this.#forwarded(spec, res, remote.target, ctx, null, remote);
    }
  }

  /**
   * P3-1: shutdown — every remote handle still running (as last seen) is cancelled in its serve, so a routed
   * operation ends like a local one (A05 §3, spec-R159 parity). Best effort: in parallel, through the signed path
   * (hello + signed answer), all of it within `budgetMs`; a serve that is gone (or restarted) is skipped — its own
   * shutdown cancelled them.
   */
  async cancelRemote(budgetMs = SHUTDOWN_CANCEL_MS): Promise<void> {
    const live = this.#shell.operations.liveRemote().filter((op) => this.#servesStill(op));
    if (live.length === 0) return;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), budgetMs);
    timer.unref?.();
    try {
      await Promise.allSettled(
        live.map((op) => {
          this.forwarded.push("operation_cancel");
          if (this.forwarded.length > MAX_FORWARD_LOG) this.forwarded.shift();
          return this.#client.call(
            op.target,
            this.#body("operation_cancel", { operationId: op.operationId }),
            ac.signal,
          );
        }),
      );
    } finally {
      clearTimeout(timer);
    }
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
        status: res.operation.status,
        ...(egress ? { record: egress.record } : {}),
      });
    } else if (res.operation) {
      // P3-1: the last status seen (a finished remote operation is not cancelled at shutdown)
      const known = table.remote(res.operation.operationId);
      if (known) known.status = res.operation.status;
    }
    // D071: serve's untrusted pointers can only be added to
    let envelope: Record<string, unknown> = withOwnUntrusted(res.envelope, spec);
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
