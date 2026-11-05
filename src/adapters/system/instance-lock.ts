// spec-M19 adapters/system — the exclusive instance lock (spec-R007; T-CLI-05 at MS13): `<data dir>/instance.lock`
// created with O_EXCL and holding `{pid, startedAt, mode}`. A lock whose process is gone is stale and taken over; a
// live holder is reported (pid, mode) so the shell can print "customer-finder serve (pid N) holds the data directory …".
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

export const LOCK_FILE = "instance.lock";

export interface LockInfo {
  pid: number;
  startedAt: string;
  mode: string;
}

export type LockResult = { ok: true; release: () => void } | { ok: false; holder: LockInfo };

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(file: string): LockInfo | null {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as Partial<LockInfo>;
    if (typeof v.pid !== "number") return null;
    return { pid: v.pid, startedAt: String(v.startedAt ?? ""), mode: String(v.mode ?? "") };
  } catch {
    return null;
  }
}

/** Tries to take the lock once (plus one retry after removing a stale lock). */
export function acquireInstanceLock(
  dataDir: string,
  opts: { mode: string; nowIso: string; pid?: number; isAlive?: (pid: number) => boolean },
): LockResult {
  const file = path.join(dataDir, LOCK_FILE);
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? alive;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const holder = readLock(file);
      if (holder && holder.pid !== pid && isAlive(holder.pid)) return { ok: false, holder };
      // stale (dead holder, unreadable file) or our own leftover: take it over
      rmSync(file, { force: true });
      continue;
    }
    try {
      writeSync(fd, JSON.stringify({ pid, startedAt: opts.nowIso, mode: opts.mode } satisfies LockInfo));
    } finally {
      closeSync(fd);
    }
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        if (readLock(file)?.pid === pid) rmSync(file, { force: true });
      },
    };
  }
  const holder = readLock(file);
  return { ok: false, holder: holder ?? { pid: 0, startedAt: "", mode: "unknown" } };
}

/** The live holder of the lock, or null (none, stale or unreadable) — read only, nothing is taken (A05 `app_status`). */
export function inspectInstanceLock(dataDir: string, isAlive: (pid: number) => boolean = alive): LockInfo | null {
  const holder = readLock(path.join(dataDir, LOCK_FILE));
  return holder && isAlive(holder.pid) ? holder : null;
}
