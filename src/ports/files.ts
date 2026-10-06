// spec-M12 ports/files — the `backups/` directory as the backup service sees it (MS10). Services never touch
// `node:fs` (ring rule); the app wires the real directory (adapters/system, MS13) and tests a temp one.

export interface BackupFileInfo {
  name: string;
  bytes: number;
}

export interface BackupDirectory {
  /** Absolute directory path (handed to `Store.backup` / `StoreOpener.restore`). */
  readonly dir: string;
  /** Absolute path of `name` inside the directory. */
  pathOf(name: string): string;
  /** `*.sqlite3` files directly inside the directory. */
  list(): Promise<BackupFileInfo[]>;
  remove(name: string): Promise<void>;
}

/**
 * Persisted queue of sources whose re-classification is pending (`<data dir>/state/reclassify-pending.json`, spec-R214,
 * review F22): a restart re-queues them. The app wires a file adapter (MS13); tests use a temp file or memory.
 */
export interface PendingReclassifyStore {
  load(): string[];
  save(sourceIds: readonly string[]): void;
}
