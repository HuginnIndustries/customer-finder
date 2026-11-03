// A06 D066 agent/context — what the tool core runs against, so it does not know which process (or protocol) hosts it:
// - `AgentAccess`: the process's data access — `read(fn)` (a read-only App), `write(fn)` (the write App; `lease.hold()`
//   pins it while an operation the call started runs) and the write App while one is open. The MCP shell implements it
//   with a fresh read App per call and the shared write slot (A05 §4, D051).
// - `AgentContext`: one call's execution context — the access, the host's operation handles (`AgentOperations`), plan
//   handles (`AgentPlans`) and rolling destructive cap (`AgentLimits`), the consent layer (`AgentConsent`), host facts
//   for `app_status`, the editor (`agent`: field_sources and created_via of every row the core writes, §9.1 / §9.3),
//   the host clock, the abort signal and the progress listener of a waited-on operation.
// - Consent without a protocol: an egress execution that needs the human's consent returns `NeedsConsent` (the plan
//   summary to show and the plan it authorises); the MCP shell turns it into an MRTR `InputRequiredResult` (legacy:
//   `elicitation/create`) and hands the answer back through `AgentConsent.accepted` on the retried call. A host that
//   receives already-consented executions answers `accepted` with the plan at once.
import type { App } from "../app/container.js";
import type { LockInfo } from "../app/lock.js";
import type { EgressMode } from "../domain/model/index.js";
import type { ProgressEvent } from "../services/operations/index.js";
import type { AgentOperations } from "./operations.js";
import type { AgentPlans, PlanAction } from "./plan.js";

/** One write call's share of the write access (the MCP shell's `WriteLease`). */
export interface AgentLease {
  /**
   * Pins the write access beyond the call while an operation started by the call runs (A05 §4: "held for the call and
   * for the operation's whole run"). Returns the release; calling it twice is harmless.
   */
  hold(): () => void;
}

/** The process's data access (A05 §4): what `shell.read` / `shell.write` / the write slot provided to the tools. */
export interface AgentAccess {
  /** A read call: a read-only App for `fn` (no lock). */
  read<T>(fn: (app: App) => Promise<T> | T): Promise<T>;
  /** A write call: the write App for `fn`; another lock holder → `operation_busy` (exit 4, pid + mode). */
  write<T>(fn: (app: App, lease: AgentLease) => Promise<T> | T): Promise<T>;
  /** The write App while it is open (never opens one): a read-App dry run asks it about running operations (R16). */
  readonly liveWriteApp: App | null;
}

/** A reserved share of the destructive budget; `settle(n)` keeps `n` items and returns the rest. Idempotent. */
export interface DestructiveReservation {
  settle(kept: number): void;
}

/** The host's rolling destructive-item cap (§11 T4, D058). */
export interface AgentLimits {
  /** Reserves `n` destructive items, or refuses the whole call (`validation`) when they do not fit. */
  reserveDestructive(n: number): DestructiveReservation;
}

/** "This egress execution needs consent with this summary" (§7.3). */
export interface ConsentRequest {
  tool: PlanAction;
  /** The plan handle whose execution an `accept` authorises. */
  planToken: string;
  /** The handle the call itself carries (it differs in the §7.3 second round of an oversized download). */
  callToken: string;
  /** The plan summary the human sees (`consentMessage`), not yet redacted. */
  summary: string;
}

/** A tool's request for the human's consent instead of a result. */
export interface NeedsConsent {
  readonly needsConsent: ConsentRequest;
}

export function isNeedsConsent(v: unknown): v is NeedsConsent {
  return v !== null && typeof v === "object" && "needsConsent" in v;
}

/** The consent layer of egress executions (§7.3). */
export interface AgentConsent {
  /** Whether the human can be asked during this call (MCP: the client declared form elicitation). */
  readonly canAsk: boolean;
  /**
   * The consent this call carries for `tool` and `callToken` (MCP: the verified answer of an earlier consent round):
   * the plan handle the human accepted, or null when the call carries no answer. A foreign answer throws `validation`;
   * a declined or missing one discards the plan and throws `cancelled`.
   */
  accepted(tool: PlanAction, callToken: string): string | null;
}

/** What `app_status` reports about the host process. */
export interface AgentHost {
  readonly version: string;
  /** The data directory (resolved; reading it opens nothing). */
  readonly dataDir: string;
  /** The egress mode the host runs with (A05 §7.3). */
  readonly egress: EgressMode;
  /** The protocol era of the calling connection (2026-07-28 `modern` or 2025-era `legacy`, V6). */
  readonly era: "modern" | "legacy";
  /** Who holds the instance lock right now (a live holder only), without taking it. */
  lockHolder(): LockInfo | null;
}

/** One tool call's execution context. */
export interface AgentContext {
  readonly access: AgentAccess;
  /** The host's operation handles (§7.5). */
  readonly operations: AgentOperations;
  /** The host's plan handles (§7.2). */
  readonly plans: AgentPlans;
  readonly limits: AgentLimits;
  readonly consent: AgentConsent;
  readonly host: AgentHost;
  /** Who writes (§9.1, §9.3): the field_sources editor and created_via of every row the core writes. */
  readonly editor: "agent";
  /** The host clock in ms (FakeClock in tests): the clock of its plan handles, limits and operation table. */
  readonly now: () => number;
  /** Aborted when the call is cancelled: stops waits; before an operation starts it cancels the start. */
  readonly signal: AbortSignal;
  /** Progress events of an operation this call waits on (MCP: `notifications/progress`, only with a progressToken). */
  readonly progress?: (e: ProgressEvent) => void;
}
