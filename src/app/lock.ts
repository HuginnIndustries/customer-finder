// spec-M32 app/lock — the exclusive instance lock of the shells (spec-R007; T-CLI-05): one writing process (the server,
// one mutating CLI command or, from MS21b, one MCP write slot). A live holder becomes `operation_busy` (CLI exit 4)
// whose message names the holder's mode and pid and whose details carry both (A05 §4, D051).
import { acquireInstanceLock, inspectInstanceLock, type LockInfo } from "../adapters/system/instance-lock.js";
import { ServiceError } from "../domain/model/index.js";

export type { LockInfo };

/** e.g. "customer-finder serve (pid 4711) holds the data directory — stop it or use the web app" (A05 §4). */
export function lockBusyMessage(holder: LockInfo): string {
  const pid = `pid ${holder.pid}`;
  switch (holder.mode) {
    case "serve":
      return `customer-finder serve (${pid}) holds the data directory — stop it or use the web app`;
    case "cli":
      return `another customer-finder command (${pid}) holds the data directory — wait for it to finish or stop it`;
    case "mcp":
      return `the customer-finder MCP server (${pid}) holds the data directory for an agent's write — wait for it to finish or stop the agent`;
    default:
      return `customer-finder (${pid}) holds the data directory — stop it or use the web app`;
  }
}

/** Takes the lock or throws `operation_busy` naming the holder's mode and pid. */
export function takeInstanceLock(
  dataDir: string,
  opts: { mode: string; nowIso: string; isAlive?: (pid: number) => boolean },
): () => void {
  const r = acquireInstanceLock(dataDir, opts);
  if (!r.ok) {
    throw new ServiceError("operation_busy", lockBusyMessage(r.holder), {
      details: { pid: r.holder.pid, mode: r.holder.mode },
    });
  }
  return r.release;
}

/** Who holds the data directory right now (a live holder only), without taking the lock (A05 `app_status`). */
export function instanceLockHolder(dataDir: string, isAlive?: (pid: number) => boolean): LockInfo | null {
  return inspectInstanceLock(dataDir, isAlive);
}
