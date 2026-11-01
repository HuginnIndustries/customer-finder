// spec-M13 adapters/sqlite — Store over better-sqlite3: single-flight open, per-connection PRAGMAs (spec-R102),
// numbered `user_version` migrations each in one BEGIN IMMEDIATE transaction with `user_version` / `application_id`
// as the last statements inside it, automatic pre-migration backup (spec-R100), refusal of newer or foreign databases,
// online backup with integrity check (spec-R099), offline restore (spec-R101). Repositories in ./repos.ts.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { Store, StoreOpener, UnitOfWork } from "../../ports/store.js";
import { createRepos } from "./repos.js";

/** `PRAGMA application_id` of customer-finder databases: 0x4356464E ("CVFN"). */
export const APPLICATION_ID = 1_129_727_566;
/** Oldest SQLite accepted (T-DB-01). */
export const MIN_SQLITE_VERSION = "3.45.0";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export type StoreOpenErrorCode =
  | "newer_version"
  | "foreign_database"
  | "sqlite_too_old"
  | "migration_failed"
  | "read_only_pending"
  | "corrupt";

export class StoreOpenError extends Error {
  constructor(
    readonly code: StoreOpenErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "StoreOpenError";
  }
}

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

/** Migrations shipped next to this module (`NNNN_<name>.sql`, numbered from 1, contiguous). */
export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  const out = files.map((f) => ({
    version: Number(f.slice(0, 4)),
    name: f,
    sql: readFileSync(path.join(dir, f), "utf8"),
  }));
  out.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migrations must be numbered 1..n without gaps (found ${m.name})`);
  });
  return out;
}

function versionAtLeast(v: string, min: string): boolean {
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

type Db = Database.Database;

function pragmaNumber(db: Db, name: string): number {
  return db.pragma(name, { simple: true }) as number;
}

function hasUserObjects(db: Db): boolean {
  const row = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get() as {
    n: number;
  };
  return row.n > 0;
}

/** Identity checks shared by open and restore. */
function checkIdentity(db: Db, supported: number): { userVersion: number } {
  const userVersion = pragmaNumber(db, "user_version");
  const appId = pragmaNumber(db, "application_id");
  if (appId !== APPLICATION_ID && !(appId === 0 && userVersion === 0 && !hasUserObjects(db))) {
    throw new StoreOpenError(
      "foreign_database",
      "This file is not a Customer Finder database (foreign application_id)",
    );
  }
  if (userVersion > supported) {
    throw new StoreOpenError(
      "newer_version",
      `This database was written by a newer Customer Finder (schema ${userVersion}; this version supports ${supported}) — update the app`,
    );
  }
  return { userVersion };
}

function isoStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

export interface SqliteStoreOptions {
  migrations?: Migration[];
  /** Called once per migration applied (tests count migration runs, T-DB-05). */
  onMigrate?: (m: Migration) => void;
}

export class SqliteStore implements Store {
  readonly repos: UnitOfWork;
  #closed = false;

  constructor(
    readonly db: Db,
    readonly schemaVersion: number,
    readonly readOnly: boolean,
    private readonly onClose: () => void = () => {},
  ) {
    this.repos = createRepos(db);
  }

  transaction<T>(fn: (tx: UnitOfWork) => T, signal?: AbortSignal): T {
    const run = this.db.transaction(() => {
      const out = fn(this.repos);
      if (signal?.aborted) {
        const e = new Error("Cancelled");
        e.name = "AbortError";
        throw e;
      }
      return out;
    });
    return this.db.inTransaction ? run() : run.immediate();
  }

  async backup(toPath: string): Promise<{ path: string; bytes: number }> {
    mkdirSync(path.dirname(toPath), { recursive: true });
    await this.db.backup(toPath);
    // a backup is a single self-contained file: rollback journal, no -wal / -shm sidecars
    const copy = new Database(toPath, { fileMustExist: true });
    try {
      copy.pragma("journal_mode = DELETE");
      const ok = copy.pragma("integrity_check", { simple: true });
      if (ok !== "ok") throw new StoreOpenError("corrupt", `backup integrity_check failed: ${String(ok)}`);
    } finally {
      copy.close();
    }
    return { path: toPath, bytes: statSync(toPath).size };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.db.close();
    this.onClose();
  }
}

/**
 * How many shipped migrations the database file still needs (0 when it is current, unreadable or foreign — the real
 * open then reports the problem). Opens the file read-only for one PRAGMA; never writes. A05 review R7: a read-only
 * open of an older schema is upgraded to a write open by the container instead of failing `read_only_pending`.
 */
export function pendingMigrationCount(file: string, migrations: readonly Migration[] = loadMigrations()): number {
  let db: Db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    return 0;
  }
  try {
    const { userVersion } = checkIdentity(db, migrations.length);
    return migrations.filter((m) => m.version > userVersion).length;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

/** Opens the database file, sets the PRAGMAs, checks identity and applies pending migrations. */
export async function openSqlite(
  file: string,
  opts: { readOnly?: boolean; backupDir?: string } & SqliteStoreOptions = {},
  onClose?: () => void,
): Promise<SqliteStore> {
  const migrations = opts.migrations ?? loadMigrations();
  const supported = migrations.length;
  const memory = file === ":memory:";
  if (!memory) mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new Database(file, opts.readOnly ? { readonly: true, fileMustExist: true } : {});
  try {
    const version = (db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
    if (!versionAtLeast(version, MIN_SQLITE_VERSION)) {
      throw new StoreOpenError("sqlite_too_old", `SQLite ${version} is older than ${MIN_SQLITE_VERSION}`);
    }
    db.pragma("foreign_keys = ON");
    if (!opts.readOnly) db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    db.pragma("synchronous = NORMAL");
    let { userVersion } = checkIdentity(db, supported);
    const pending = migrations.filter((m) => m.version > userVersion);
    if (pending.length > 0) {
      if (opts.readOnly)
        throw new StoreOpenError("read_only_pending", "The database needs a migration but was opened read-only");
      if (!memory && hasUserObjects(db)) {
        const dir = opts.backupDir ?? path.join(path.dirname(path.resolve(file)), "backups");
        mkdirSync(dir, { recursive: true });
        await db.backup(path.join(dir, `pre-migration-v${userVersion}-${isoStamp()}.sqlite3`));
      }
      for (const m of pending) {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec(m.sql);
          db.pragma(`user_version = ${m.version}`);
          if (m.version === 1) db.pragma(`application_id = ${APPLICATION_ID}`);
          db.exec("COMMIT");
        } catch (e) {
          if (db.inTransaction) db.exec("ROLLBACK");
          throw new StoreOpenError(
            "migration_failed",
            `Migration ${m.name} failed; the database is unchanged at schema ${userVersion}`,
            {
              cause: e,
            },
          );
        }
        userVersion = m.version;
        opts.onMigrate?.(m);
      }
    }
    return new SqliteStore(db, userVersion, opts.readOnly ?? false, onClose);
  } catch (e) {
    db.close();
    throw e;
  }
}

/**
 * Single-flight opener (sem-3.7 rule, spec-R102): concurrent `open()` calls for one path share one connection and
 * one migration run; `:memory:` databases are never shared.
 */
export interface SqliteStoreOpener extends StoreOpener {
  open(path: string, opts?: { readOnly?: boolean; backupDir?: string }): Promise<SqliteStore>;
  /** Migrations applied by this opener (T-DB-05). */
  readonly migrationRuns: number;
}

export function createSqliteStoreOpener(defaults: SqliteStoreOptions = {}): SqliteStoreOpener {
  const inflight = new Map<string, Promise<SqliteStore>>();
  let migrationRuns = 0;
  const onMigrate = (m: Migration) => {
    migrationRuns++;
    defaults.onMigrate?.(m);
  };
  return {
    get migrationRuns() {
      return migrationRuns;
    },
    open(file, opts = {}) {
      if (file === ":memory:") return openSqlite(file, { ...defaults, ...opts, onMigrate });
      const key = path.resolve(file);
      const existing = inflight.get(key);
      if (existing) return existing;
      const p = openSqlite(key, { ...defaults, ...opts, onMigrate }, () => inflight.delete(key));
      inflight.set(key, p);
      p.catch(() => inflight.delete(key));
      return p;
    },
    async restore(dbPath, candidatePath, opts) {
      const key = path.resolve(dbPath);
      if (inflight.has(key))
        throw new StoreOpenError("read_only_pending", "busy: the database is open — stop the server first");
      const supported = (defaults.migrations ?? loadMigrations()).length;
      let cand: Db;
      try {
        cand = new Database(candidatePath, { readonly: true, fileMustExist: true });
      } catch (e) {
        throw new StoreOpenError("corrupt", "The backup file cannot be opened", { cause: e });
      }
      // Atomic restore (review A02 F6): the candidate is copied through SQLite's online backup — which reads a
      // consistent snapshot, a `-wal` sidecar of the candidate included — into `<db>.restore-tmp`, converted to a
      // single rollback-journal file, integrity- and identity-checked, fsync-ed, and only then renamed over the live
      // file. A crash or ENOSPC before the rename leaves the live database untouched.
      const tmp = `${key}.restore-tmp`;
      rmSync(tmp, { force: true });
      try {
        try {
          let ok: unknown;
          try {
            ok = cand.pragma("integrity_check", { simple: true });
          } catch (e) {
            throw new StoreOpenError("corrupt", "The backup file is not a valid database", { cause: e });
          }
          if (ok !== "ok")
            throw new StoreOpenError("corrupt", `The backup file failed integrity_check (${String(ok)})`);
          checkIdentity(cand, supported);
          mkdirSync(path.dirname(key), { recursive: true });
          await cand.backup(tmp);
        } finally {
          cand.close();
        }
        const copy = new Database(tmp, { fileMustExist: true });
        try {
          copy.pragma("journal_mode = DELETE");
          const ok = copy.pragma("integrity_check", { simple: true });
          if (ok !== "ok")
            throw new StoreOpenError("corrupt", `The restored copy failed integrity_check (${String(ok)})`);
          checkIdentity(copy, supported);
        } finally {
          copy.close();
        }
        fsyncPath(tmp);
        let preRestoreBackup: string | null = null;
        if (existsSync(key)) {
          const cur = new Database(key, { fileMustExist: true });
          try {
            mkdirSync(opts.backupDir, { recursive: true });
            preRestoreBackup = path.join(opts.backupDir, `pre-restore-${isoStamp()}.sqlite3`);
            await cur.backup(preRestoreBackup);
          } finally {
            cur.close();
          }
        }
        for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${key}${suffix}`, { force: true });
        renameSync(tmp, key);
        fsyncDir(path.dirname(key));
        return { preRestoreBackup };
      } finally {
        rmSync(tmp, { force: true });
        for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${tmp}${suffix}`, { force: true });
      }
    },
  };
}

function fsyncPath(file: string): void {
  const fd = openSync(file, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Best effort: directory fsync is not supported on every platform (Windows). */
function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // not supported here; the rename itself is atomic
  }
}
