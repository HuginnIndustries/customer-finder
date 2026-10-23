// spec-M32 app/lock — the exclusive instance lock of the shells (spec-R007; T-CLI-05): one writing process (the server
// or one mutating CLI command). A live holder becomes `operation_busy` (CLI exit 4) with the spec's message.
import { acquireInstanceLock, type LockInfo } from "../adapters/system/instance-lock.js";
import { ServiceError } from "../domain/model/index.js";

export type { LockInfo };

export function lockBusyMessage(holder: LockInfo): string {
  return `customer-finder is running (pid ${holder.pid}) — use the web app or stop it`;
}

/** Takes the lock or throws `operation_busy` naming the holder's pid. */
export function takeInstanceLock(
  dataDir: string,
  opts: { mode: string; nowIso: string; isAlive?: (pid: number) => boolean },
): () => void {
  const r = acquireInstanceLock(dataDir, opts);
  if (!r.ok) throw new ServiceError("operation_busy", lockBusyMessage(r.holder), { details: { pid: r.holder.pid } });
  return r.release;
}
