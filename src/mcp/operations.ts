// A05 spec-M51 mcp/operations — the MCP shell's operation table (§7.5, D055; spec-R271). The table itself — tracking,
// `wait` with `waitMs`, cancel, the 1 h / ≤ 50 finished bounds, the running-operation cap, follow-up and attribution
// hooks — is the tool core's SDK-free implementation (agent/operation-table; A06 MS22b moved it there so `serve` runs
// the same one). The MCP process adds what only it has (A06 §5, D067):
// - **remote handles**: an operation a routed call started runs in `serve`'s OperationManager; the MCP table records
//   `{operationId → remote}` (the `serve` it ran in, and for an egress import the plan it executed, from which the
//   §7.3 follow-up plan token is minted here — plan tokens never leave this process), so `operation_get` and
//   `operation_cancel` forward to the agent route of that `serve`. At most MAX_REMOTE handles are kept (oldest
//   dropped first); the remote state itself lives in `serve` — each handle keeps only the last status an answer
//   reported, so shutdown cancels exactly the ones still running (P3-1).

import { OperationTable as AgentOperationTable } from "../agent/operation-table.js";
import type { PlanRecord } from "../agent/plan.js";
import type { RouteTarget } from "./agent-client.js";

export {
  KEEP_FINISHED_MS,
  MAX_FINISHED,
  MAX_RUNNING_OPERATIONS,
  PROGRESS_TAIL,
  TOO_MANY_OPERATIONS_MESSAGE,
} from "../agent/operation-table.js";

/** How many remote operation handles the MCP process remembers. */
export const MAX_REMOTE = 200;

/** An operation a routed call started in `serve` (A06 §5). */
export interface RemoteOperation {
  operationId: string;
  kind: string;
  /** The `serve` it runs in (its pid, port and agent token at the time). */
  target: RouteTarget;
  /** The plan an egress call executed (the §7.3 follow-up token is minted from it in this process). */
  record?: PlanRecord;
  /** The follow-up plan token this process minted for it (once). */
  followUpToken?: string;
  /** P3-1: the last status serve reported for it (`running` until an answer said otherwise). */
  status?: string;
}

export class OperationTable extends AgentOperationTable {
  readonly #remote = new Map<string, RemoteOperation>();

  /** Records a handle of an operation running in `serve` (A06 §5). */
  recordRemote(op: RemoteOperation): void {
    this.#remote.delete(op.operationId);
    this.#remote.set(op.operationId, op);
    while (this.#remote.size > MAX_REMOTE) {
      const oldest = this.#remote.keys().next().value;
      if (oldest === undefined) break;
      this.#remote.delete(oldest);
    }
  }

  /** The remote handle of `id`, or null when it is not an operation of a routed call. */
  remote(id: string): RemoteOperation | null {
    return this.#remote.get(id) ?? null;
  }

  /** P3-1: the remote handles last seen running (cancelled in serve when this process shuts down). */
  liveRemote(): RemoteOperation[] {
    return [...this.#remote.values()].filter((op) => op.status === undefined || op.status === "running");
  }

  /** Remote handles kept (tests: the bound). */
  get remoteSize(): number {
    return this.#remote.size;
  }
}
