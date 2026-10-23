// spec-M29 services/backup — "Back up now" (online backup through the Store port, integrity-checked, last 10
// automatic backups kept, manual ones never pruned) and the offline restore through the StoreOpener port (identity
// checks, pre-restore backup; spec-R099…R101). The pre-migration backup is taken by the opener itself (spec-R100).
// No adapter import and no `node:fs` (review F04): files are reached through the `BackupDirectory` port. Layer S0.
import { ServiceError } from "../../domain/model/index.js";
import type { Clock } from "../../ports/clock.js";
import type { BackupDirectory } from "../../ports/files.js";
import type { Store, StoreOpener } from "../../ports/store.js";

export const KEEP_AUTOMATIC = 10;
export const RESTORE_CONFIRM_MESSAGE =
  "Restoring replaces the current database (a backup of it is taken first). Confirm to continue.";

const stamp = (iso: string) => iso.replace(/[:.]/g, "-");

export class BackupService {
  constructor(
    private readonly deps: {
      store: Store;
      opener: StoreOpener;
      dbPath: string;
      backups: BackupDirectory;
      clock: Clock;
    },
  ) {}

  /** Online backup to `backups/` (or `to`), verified by `integrity_check` inside `Store.backup` (spec-R099). */
  async backupNow(opts: { kind?: "manual" | "auto"; to?: string } = {}): Promise<{ path: string; bytes: number }> {
    const kind = opts.kind ?? "manual";
    const target =
      opts.to ?? this.deps.backups.pathOf(`customer-finder-${stamp(this.deps.clock.nowIso())}-${kind}.sqlite3`);
    const r = await this.deps.store.backup(target);
    if (kind === "auto") await this.prune();
    return r;
  }

  /** Keeps the newest 10 automatic backups; manual and pre-migration / pre-restore backups are never pruned. */
  async prune(): Promise<number> {
    const autos = (await this.deps.backups.list())
      .filter((f) => /^customer-finder-.*-auto\.sqlite3$/.test(f.name))
      .sort((a, b) => b.name.localeCompare(a.name));
    const drop = autos.slice(KEEP_AUTOMATIC);
    for (const f of drop) await this.deps.backups.remove(f.name);
    return drop.length;
  }

  /**
   * Offline restore (spec-R101): only with `confirm`; the candidate must be a customer-finder database with an ok
   * `integrity_check` and a supported `user_version`; refused while the database is open ("busy").
   */
  async restore(candidatePath: string, opts: { confirm?: boolean } = {}): Promise<{ preRestoreBackup: string | null }> {
    if (opts.confirm !== true)
      throw new ServiceError("validation", RESTORE_CONFIRM_MESSAGE, {
        fields: [{ path: "confirm", message: "Required" }],
      });
    try {
      return await this.deps.opener.restore(this.deps.dbPath, candidatePath, { backupDir: this.deps.backups.dir });
    } catch (e) {
      const code = (e as { code?: string }).code;
      const message = e instanceof Error ? e.message : String(e);
      // the opener reports "busy" while the database is open (server running, spec-R101)
      if (code === "busy" || code === "read_only_pending" || /^busy\b/i.test(message)) {
        throw new ServiceError("operation_busy", message);
      }
      throw new ServiceError("validation", message, { details: { code: code ?? "unknown" } });
    }
  }
}
