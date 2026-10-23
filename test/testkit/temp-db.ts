// temp-db.ts (spec-M36; recheck N3b — needs M13, so it lands with MS6): a real SQLite store on a temp file (or
// `:memory:`) with the shipped migrations applied; `dispose()` closes it and removes the directory.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSqliteStoreOpener, type SqliteStore, type SqliteStoreOpener } from "../../src/adapters/sqlite/index.js";

export interface TempDb {
  store: SqliteStore;
  /** The opener holding the file (restore refuses while it is open). */
  opener: SqliteStoreOpener;
  dir: string;
  file: string;
  dispose(): void;
}

export async function tempDb(opts: { memory?: boolean } = {}): Promise<TempDb> {
  const dir = mkdtempSync(path.join(tmpdir(), "cf-tempdb-"));
  const file = opts.memory ? ":memory:" : path.join(dir, "customer-finder.sqlite3");
  const opener = createSqliteStoreOpener();
  const store = await opener.open(file, { backupDir: path.join(dir, "backups") });
  return {
    store,
    opener,
    dir,
    file,
    dispose: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
