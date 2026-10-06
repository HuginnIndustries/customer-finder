// spec-M27 services/trash — SM2: trash, restore, purge (only from the trash, confirmed, cascading to contacts,
// outreach and sources; the confirmation names existing backups) and the optional retention auto-purge
// (spec-R094…R096). Layer S0.
import { ServiceError } from "../../domain/model/index.js";
import type { Clock } from "../../ports/clock.js";
import type { Logger } from "../../ports/logger.js";
import type { Store } from "../../ports/store.js";

export const DAY_MS = 86_400_000;
/** spec-R095 / T-TRASH-06: the purge confirmation says that existing backups still contain the data. */
export const PURGE_CONFIRMATION_TEXT =
  "Delete permanently? The prospect, its contacts, drafts and sources are removed and cannot be restored here. " +
  "Existing backups still contain this data until they are deleted.";
export const NOT_IN_TRASH_MESSAGE = "Only prospects in the trash can be deleted permanently";

export class TrashService {
  constructor(private readonly deps: { store: Store; clock: Clock; logger?: Logger }) {}

  trash(id: number): void {
    const p = this.deps.store.repos.prospects.get(id, { includeTrashed: true });
    if (!p) throw new ServiceError("not_found", "Prospect not found");
    if (p.deletedAt !== null) throw new ServiceError("conflict", "Already in the trash");
    this.deps.store.repos.prospects.trash(id, this.deps.clock.nowIso());
  }

  /** Restore: the prospect, its contacts and drafts are visible again; the status is unchanged. */
  restore(id: number): void {
    const p = this.deps.store.repos.prospects.get(id, { includeTrashed: true });
    if (!p) throw new ServiceError("not_found", "Prospect not found");
    if (p.deletedAt === null) throw new ServiceError("conflict", "This prospect is not in the trash");
    this.deps.store.repos.prospects.restore(id, this.deps.clock.nowIso());
  }

  /** Purge (spec-R095): only from the trash (else 409), only with `confirm: true` (else 422 with the notice). */
  purge(id: number, opts: { confirm?: boolean } = {}): void {
    const p = this.deps.store.repos.prospects.get(id, { includeTrashed: true });
    if (!p) throw new ServiceError("not_found", "Prospect not found");
    if (p.deletedAt === null) throw new ServiceError("conflict", NOT_IN_TRASH_MESSAGE);
    if (opts.confirm !== true) {
      throw new ServiceError("validation", PURGE_CONFIRMATION_TEXT, {
        fields: [{ path: "confirm", message: "Confirm with confirm: true" }],
      });
    }
    this.deps.store.transaction((tx) => {
      if (!tx.prospects.purge(id)) throw new ServiceError("conflict", NOT_IN_TRASH_MESSAGE);
    });
  }

  /** Purges prospects trashed longer than `retentionDays` (spec-R096; `null` = never). Returns the count. */
  purgeExpired(retentionDays: number | null): number {
    if (retentionDays === null) return 0;
    const cutoff = new Date(this.deps.clock.now().getTime() - retentionDays * DAY_MS).toISOString();
    const n = this.deps.store.repos.prospects.purgeTrashedBefore(cutoff);
    if (n > 0) this.deps.logger?.info("trash.retention_purge", { purged: n, retentionDays });
    return n;
  }

  /**
   * Retention loop (spec-R096): purge at startup, then every 24 h, reading the current setting each time; ends when
   * `signal` aborts (shutdown). Uses the injected clock, so tests drive it with FakeClock.
   */
  async retentionLoop(retentionDays: () => number | null, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      this.purgeExpired(retentionDays());
      try {
        await this.deps.clock.sleep(DAY_MS, signal);
      } catch {
        return;
      }
    }
  }
}
