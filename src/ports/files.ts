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
