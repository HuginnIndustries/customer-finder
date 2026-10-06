// spec-M34 server/uploads — the CSV uploads of a running server (spec-R156; spec §Data directory "deleted after
// commit or 24 h"). A04 F7: entries older than 24 h are refused and removed (map entry and file), and a long-running
// `serve` prunes them — plus any stray file in `imports/` older than 24 h — on a timer, not only at start-up.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

/** Uploads older than this are removed (spec §Data directory). */
export const UPLOAD_MAX_AGE_MS = 24 * 3_600_000;
/** How often a running server prunes `imports/`. */
export const UPLOAD_PRUNE_INTERVAL_MS = 3_600_000;

export interface Upload {
  path: string;
  fileName: string;
  createdAt: number;
}

/** Files in `dir` older than 24 h (by mtime) are deleted; returns how many. */
export function removeOldUploads(dir: string, nowMs: number): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const name of readdirSync(dir)) {
    const f = path.join(dir, name);
    try {
      if (nowMs - statSync(f).mtimeMs > UPLOAD_MAX_AGE_MS) {
        rmSync(f, { force: true });
        n++;
      }
    } catch {
      // vanished meanwhile
    }
  }
  return n;
}

export class UploadRegistry {
  readonly #entries = new Map<string, Upload>();
  readonly #now: () => number;
  readonly #dir: string;

  constructor(opts: { dir: string; now?: () => number }) {
    this.#dir = opts.dir;
    this.#now = opts.now ?? Date.now;
  }

  set(id: string, u: { path: string; fileName: string }): void {
    this.prune();
    this.#entries.set(id, { ...u, createdAt: this.#now() });
  }

  /** The upload, or null when unknown or older than 24 h (an expired one is removed with its file). */
  get(id: string): Upload | null {
    const u = this.#entries.get(id);
    if (!u) return null;
    if (this.#now() - u.createdAt > UPLOAD_MAX_AGE_MS) {
      this.delete(id);
      return null;
    }
    return u;
  }

  delete(id: string): void {
    const u = this.#entries.get(id);
    this.#entries.delete(id);
    if (u) rmSync(u.path, { force: true });
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Drops expired entries (and their files) and any file in `imports/` older than 24 h. */
  prune(): void {
    const now = this.#now();
    for (const [id, u] of this.#entries) if (now - u.createdAt > UPLOAD_MAX_AGE_MS) this.delete(id);
    removeOldUploads(this.#dir, now);
  }
}
