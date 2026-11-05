// spec-M32 app/container — the composition root (the only module that constructs adapters): data directory (0700),
// instance lock (spec-R007), store (migrations, pre-migration backups into `backups/`), secret store selected from the
// stored config before the settings service starts (spec-R021: "keychain unavailable" is a visible state, not a
// startup failure), every real adapter built so far (fetch gate + worker host, search, Nominatim, downloaders,
// dataset adapters, OSM extract importer, Overpass, NPI, logger), the services, crash recovery of `running` search
// and import runs, the re-classification queue, and (long-running shells) the trash retention timer.
//
// The LLM client is `adapters/llm-pi` over the pinned pi-ai (MS1), one per config generation. `AppOptions.test` exists
// for the test suites only (in-memory keyring, MockAgent dispatcher, stub resolver, scripted LLM or the real adapter
// pointed at the 127.0.0.1 recorder); the shells never set it.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { Dispatcher } from "undici";
import { createDatasetAdapters, DATASET_HOSTS } from "../adapters/datasets/index.js";
import { HttpDownloader } from "../adapters/download/index.js";
import { FetchGate, type FetchGateOptions } from "../adapters/fetch-gate/index.js";
import { NominatimGeocoder, NominatimShared } from "../adapters/geocoder-nominatim/index.js";
import type { PiLlmClient } from "../adapters/llm-pi/index.js";
import { NpiPacing, NpiSource } from "../adapters/npi-registry/index.js";
import { WorkerPbfImporter } from "../adapters/osm-extract/index.js";
import { OverpassSource } from "../adapters/overpass/index.js";
import { createSearchProvider } from "../adapters/search/index.js";
import {
  KeychainSecretStore,
  type KeyringBackend,
  keychainService,
  migrateLegacyKeychain,
  moveSecrets,
  napiKeyring,
  openSecretStore,
  SECRETS_FILE,
  UnavailableSecretStore,
} from "../adapters/secrets/index.js";
import { createSqliteStoreOpener, pendingMigrationCount, StoreOpenError } from "../adapters/sqlite/index.js";
import { RandomIds, SystemClock } from "../adapters/system/clock.js";
import { SystemResolver } from "../adapters/system/dns-resolver.js";
import { FilePendingStore, FsBackupDirectory } from "../adapters/system/files.js";
import { WorkerHtmlExtractor } from "../adapters/system/html-extractor.js";
import { JsonlLogger } from "../adapters/system/logger.js";
import { ThreadWorkerHost } from "../adapters/system/worker-host.js";
import { FileTabularReader } from "../adapters/tabular/index.js";
import { isLoopbackOrLanHost } from "../domain/ip-policy/index.js";
import { isServiceError, ServiceError } from "../domain/model/index.js";
import { Redactor } from "../domain/redact/index.js";
import type { Clock } from "../ports/clock.js";
import type { IdGen } from "../ports/ids.js";
import type { LlmClient } from "../ports/llm.js";
import type { Logger } from "../ports/logger.js";
import type { Resolver } from "../ports/resolver.js";
import type { SecretSlot, SecretStore } from "../ports/secrets.js";
import type { Store } from "../ports/store.js";
import { BackupService } from "../services/backup/index.js";
import { CatalogueService } from "../services/catalogue/index.js";
import { ContactsService } from "../services/contacts/index.js";
import { CsvImportService } from "../services/csv-import/index.js";
import { DatasetsService } from "../services/datasets/index.js";
import { DiscoveryService } from "../services/discovery/index.js";
import { ExportService } from "../services/export/index.js";
import { GeocodeService, type ResolveValue } from "../services/geocode/index.js";
import { MergeService } from "../services/merge/index.js";
import { OperationManager, type OperationResult, prospectLock } from "../services/operations/index.js";
import { OutreachService } from "../services/outreach/index.js";
import { PipelineService } from "../services/pipeline/index.js";
import { type LlmFactory, SettingsService } from "../services/settings/index.js";
import { SourcesService } from "../services/sources/index.js";
import { TrashService } from "../services/trash/index.js";
import { TypeSuggestService } from "../services/type-suggest/index.js";
import { StoreUsageLedger } from "../services/usage/index.js";
import { type SecretBackendChoice, storedSecretBackend } from "./config-bootstrap.js";
import { takeInstanceLock } from "./lock.js";
import { type DataPaths, dataPaths, defaultDataDir, platformDefaultDataDir } from "./paths.js";

export type { SecretBackendChoice };

/** CSV uploads older than this are removed at startup (spec §Data directory: "deleted after commit or 24 h"). */
export const UPLOAD_MAX_AGE_MS = 24 * 3_600_000;
export const PLAINTEXT_ACK_MESSAGE = (file: string) =>
  `Storing keys in a file keeps them unencrypted in ${file} — acknowledge to continue`;

/** Test-only seams (never set by the shells). */
export interface AppTestHooks {
  keyring?: KeyringBackend;
  /** Stands for the platform default data directory (legacy keychain migration, D047 F2). */
  defaultDataDir?: string;
  /** One undici dispatcher (e.g. a MockAgent) for every fixed-host / configured-endpoint adapter. */
  dispatcher?: Dispatcher;
  resolver?: Resolver;
  fetchTestOnly?: FetchGateOptions["testOnly"];
  llmFactory?: LlmFactory;
  workerExecArgv?: string[];
  downloadRetryDelaysMs?: readonly number[];
  clock?: Clock;
  ids?: IdGen;
  isAlive?: (pid: number) => boolean;
}

/**
 * Adapter state that must be process-wide (A05 review R2): the Nominatim 1 request / s slot and its per-query cache,
 * and the NPI Registry pacing queue. The CLI and the server open one App per process and let it create its own; the
 * MCP shell opens an App per call, so it creates one `AppShared` and passes it to every `createApp`. Opaque to the
 * shells (they never import adapters). The Overpass single flight is module-level and its daily caps are persisted in
 * `api_usage`, so it needs nothing here.
 */
export interface AppShared {
  readonly nominatim: NominatimShared;
  readonly npi: NpiPacing;
}

/** A fresh process-wide adapter state (review R2): create once per process, pass as `AppOptions.shared`. */
export function createAppShared(): AppShared {
  return { nominatim: new NominatimShared(), npi: new NpiPacing() };
}

/**
 * Whether a read-only open of `dataDir` would have to write first: no database yet, or migrations pending (review R7).
 * `createApp({access: "read"})` upgrades such an open to a write open (it takes the instance lock for it); the MCP
 * shell asks first so it can do that once through its shared write slot instead of contending with itself.
 */
export function readOpenNeedsWrite(dataDir: string): boolean {
  const db = dataPaths(path.resolve(dataDir)).database;
  return !existsSync(db) || pendingMigrationCount(db) > 0;
}

export interface AppOptions {
  /** Default: `$CUSTOMER_FINDER_HOME` / the platform data directory (spec §Data directory). */
  dataDir?: string;
  /**
   * `write` takes the instance lock and opens the database read-write; `read` opens it read-only without the lock —
   * except when the database does not exist yet or needs a migration: then the open is a write open (review R7).
   */
  access: "write" | "read";
  /** Lock mode label (`cli`, `serve`). */
  lockMode?: string;
  /** Long-running shells (the server) start the trash retention timer. */
  longRunning?: boolean;
  /** Process-wide adapter state (review R2; the MCP shell passes one object to every App). Default: this App's own. */
  shared?: AppShared;
  test?: AppTestHooks;
}

export interface SecretsStatus {
  /** The configured choice (`secrets.backend`). */
  choice: SecretBackendChoice;
  /** The backend in force, or `unavailable` (no keychain and no explicit file choice). */
  active: "keychain" | "file" | "memory" | "unavailable";
  /** The visible `config_error` text while unavailable (spec-R021). */
  error: string | null;
  file: string;
}

export interface App {
  readonly paths: DataPaths;
  readonly version: string;
  readonly readOnly: boolean;
  readonly clock: Clock;
  readonly redactor: Redactor;
  readonly logger: Logger;
  readonly store: Store;
  readonly ops: OperationManager;
  readonly usage: StoreUsageLedger;
  readonly settings: SettingsService;
  readonly catalogue: CatalogueService;
  readonly pipeline: PipelineService;
  readonly trash: TrashService;
  /** A05 spec-M52: prospect merge (busy while an operation holds either prospect's lock). */
  readonly merge: MergeService;
  readonly discovery: DiscoveryService;
  readonly contacts: ContactsService;
  readonly outreach: OutreachService;
  readonly exporter: ExportService;
  readonly backup: BackupService;
  readonly geocode: GeocodeService;
  readonly sources: SourcesService;
  readonly datasets: DatasetsService;
  readonly csvImport: CsvImportService;
  readonly suggest: TypeSuggestService;
  /** Explicit Resolve location as a `geocode` operation (30 s; spec-R041, R140). */
  resolve(text: string): { operationId: string; done: Promise<OperationResult<ResolveValue>> };
  secretsStatus(): SecretsStatus;
  /** Backend switch (spec-R021, R022): moves every secret, then records the choice. `file` needs the acknowledgement. */
  setSecretBackend(
    choice: SecretBackendChoice,
    opts?: { acknowledgePlaintext?: boolean },
  ): Promise<{ backend: SecretBackendChoice; moved: SecretSlot[] }>;
  /** Offline restore (spec-R101): closes the database first; the app must be closed afterwards. */
  restore(candidate: string, opts: { confirm?: boolean }): Promise<{ preRestoreBackup: string | null }>;
  /** Cancels running operations, stops timers and queues, closes the database and releases the lock. Idempotent. */
  close(): Promise<void>;
}

/** The app version (`package.json`, two levels above both `src/app/` and `dist/app/`). */
export function appVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export { isLoopbackOrLanHost };

/** Delegating SecretStore so the backend can be switched while services hold the reference (spec-R022). */
class SwitchableSecretStore implements SecretStore {
  /** Set while the backend failed at start-up: writes are refused so nothing reports "Stored" (D047 F3). */
  failure: string | null = null;
  constructor(public inner: SecretStore) {}
  get backend(): SecretStore["backend"] {
    return this.inner.backend;
  }
  get(slot: SecretSlot): Promise<string | null> {
    return this.inner.get(slot);
  }
  set(slot: SecretSlot, value: string): Promise<void> {
    if (this.failure !== null) return Promise.reject(new ServiceError("config_error", this.failure));
    return this.inner.set(slot, value);
  }
  delete(slot: SecretSlot): Promise<void> {
    return this.inner.delete(slot);
  }
  list(): Promise<SecretSlot[]> {
    return this.inner.list();
  }
}

const POSIX = process.platform !== "win32";

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (POSIX) chmodSync(dir, 0o700);
}

/**
 * The production LLM factory (spec-R110): the pi-ai adapter for this config generation. pi-ai and its provider SDKs
 * load on the first call (dynamic import), so commands that never call the LLM start without them (≈ 170 ms and
 * 35 MB at `--version`, measured at MS1). One wrapper = one adapter instance per generation.
 */
const defaultLlmFactory: LlmFactory = (llm, ctx) => {
  let inner: Promise<PiLlmClient> | null = null;
  const client: LlmClient = {
    provider: llm.provider ?? "anthropic",
    model: llm.model ?? "",
    async complete(req) {
      try {
        inner ??= import("../adapters/llm-pi/index.js").then((m) => new m.PiLlmClient(llm, ctx.secrets));
        return await (await inner).complete(req);
      } catch (e) {
        // never reject (C02): a failed module load is a visible provider error, not an empty result
        return {
          kind: "raw",
          raw: { stopReason: "error", text: "", errorMessage: `the AI library failed to load: ${String(e)}` },
        };
      }
    },
  };
  return client;
};

export async function createApp(opts: AppOptions): Promise<App> {
  const t = opts.test ?? {};
  const root = path.resolve(opts.dataDir ?? defaultDataDir());
  const paths = dataPaths(root);
  const clock = t.clock ?? new SystemClock();
  const ids = t.ids ?? new RandomIds();
  const version = appVersion();
  ensureDir(root);
  const shared = opts.shared ?? createAppShared();
  // a read-only command on a fresh install has no database to read: it creates one (and takes the lock for that);
  // review R7: the same for a database that needs a migration (found by the read-only open, which then retries)
  let access = opts.access === "read" && !existsSync(paths.database) ? "write" : opts.access;
  let cleanups: (() => void)[] = [];
  let release: () => void = () => {};
  for (;;) {
    cleanups = [];
    release = () => {};
    if (access === "write") {
      release = takeInstanceLock(root, {
        mode: opts.lockMode ?? "cli",
        nowIso: clock.nowIso(),
        ...(t.isAlive ? { isAlive: t.isAlive } : {}),
      });
    }
    try {
      return await build(access === "read");
    } catch (e) {
      for (const c of cleanups.reverse()) c();
      release();
      if (e instanceof NeedsWriteOpen && access === "read") {
        access = "write";
        continue;
      }
      throw e;
    }
  }

  async function build(readOnly: boolean): Promise<App> {
    if (!readOnly) for (const d of [paths.logs, paths.backups, paths.cache, paths.imports, paths.state]) ensureDir(d);
    const redactor = new Redactor();
    let settingsRef: SettingsService | null = null;
    const logger = new JsonlLogger({
      dir: paths.logs,
      redactor,
      clock,
      verbose: () => settingsRef?.current().privacy.verboseLog ?? false,
    });
    const opener = createSqliteStoreOpener();
    let store: Store;
    try {
      store = await opener.open(paths.database, { readOnly, backupDir: paths.backups });
    } catch (e) {
      // review R7: an older schema opened read-only → retried as a write open, which migrates (backup first)
      if (e instanceof StoreOpenError && e.code === "read_only_pending" && readOnly)
        throw new NeedsWriteOpen("the database needs a migration");
      if (e instanceof StoreOpenError) {
        throw new ServiceError("config_error", `Cannot open ${paths.database}: ${e.message}`);
      }
      throw e;
    }
    cleanups.push(() => store.close());

    // secrets: the stored choice decides the backend before the settings service lists them (spec-R021)
    const secretsFile = path.join(root, SECRETS_FILE);
    // D047 F2: this data directory's own keychain namespace
    const service = keychainService(root);
    const keyringOpt = { keyring: t.keyring ?? napiKeyring, service };
    const secrets = new SwitchableSecretStore(
      openSecretStore({ backend: storedSecretBackend(store), dataDir: root, ...keyringOpt }),
    );
    const migrated: SecretSlot[] = [];
    if (secrets.inner instanceof KeychainSecretStore && sameDir(root, t.defaultDataDir ?? platformDefaultDataDir())) {
      try {
        migrated.push(...migrateLegacyKeychain(keyringOpt.keyring, service));
      } catch {
        // the legacy namespace cannot be read: nothing migrated, the new namespace is used as is
      }
    }
    let secretsError: string | null = null;
    try {
      await secrets.list();
    } catch (e) {
      if (!isServiceError(e, "config_error")) throw e;
      secretsError = e.message;
      secrets.failure = e.message;
    }

    const ops = new OperationManager({ clock, ids, logger, redactor });
    const usage = new StoreUsageLedger(store, clock);
    const dispatcherOpt = t.dispatcher ? { dispatcher: t.dispatcher } : {};
    const settings = new SettingsService({
      store,
      secrets,
      redactor,
      clock,
      ops,
      usage,
      logger,
      llmFactory: t.llmFactory ?? defaultLlmFactory,
      searchFactory: (provider, o) =>
        createSearchProvider(provider, {
          key: o.key,
          googleCx: o.googleCx,
          version,
          clock,
          redactor,
          ...dispatcherOpt,
        }),
    });
    settingsRef = settings;
    try {
      await settings.init();
    } catch (e) {
      // the config is loaded before the secrets are listed: a secret-store failure stays a visible state
      if (!(secretsError !== null && isServiceError(e, "config_error") && e.message === secretsError)) throw e;
    }
    const cfg = () => settings.current();
    const contact = () => cfg().network.contact;

    const pending = new FilePendingStore(paths.reclassifyPending);
    const catalogue = new CatalogueService({ store, ops, pending, logger });
    cleanups.push(() => catalogue.stop());
    const workerHost = new ThreadWorkerHost(t.workerExecArgv ? { execArgv: t.workerExecArgv } : {});
    const extractor = new WorkerHtmlExtractor({ host: workerHost });
    const fetcher = new FetchGate({
      resolver: t.resolver ?? new SystemResolver(),
      usage,
      clock,
      redactor,
      version,
      ...(t.fetchTestOnly ? { testOnly: t.fetchTestOnly } : {}),
    });
    const reader = new FileTabularReader();
    const retry = t.downloadRetryDelaysMs ? { retryDelaysMs: t.downloadRetryDelaysMs } : {};
    const downloader = (cacheName: string, hosts: readonly string[], httpAllowed?: (h: string) => boolean) =>
      new HttpDownloader({
        cacheDir: path.join(paths.cache, cacheName),
        hosts,
        version,
        contact,
        usage,
        clock,
        ...(httpAllowed ? { httpAllowed } : {}),
        ...dispatcherOpt,
        ...retry,
      });
    const datasetDownloaders = new Map<string, HttpDownloader>();
    const downloaderFor = (sourceId: string, hosts: readonly string[]) => {
      let d = datasetDownloaders.get(sourceId);
      if (!d) {
        d = downloader(sourceId, hosts);
        datasetDownloaders.set(sourceId, d);
      }
      return d;
    };
    const defaultDownloader = downloader("datasets", DATASET_HOSTS);
    const adapters = createDatasetAdapters({ reader, downloader: defaultDownloader, downloaderFor });
    const datasets = new DatasetsService({
      store,
      clock,
      ops,
      downloader: defaultDownloader,
      adapters,
      config: () => cfg().datasets,
      downloaderFor: (a) => downloaderFor(a.id, a.hosts),
      osm: {
        importer: new WorkerPbfImporter({ host: workerHost, scratchDir: path.join(paths.cache, "osm_extract") }),
        baseUrl: () => cfg().osm.extract.baseUrl,
        downloader: (base) => {
          const host = new URL(base).hostname.toLowerCase();
          return downloader("osm_extract", [host], (h) => h === host && isLoopbackOrLanHost(h));
        },
      },
      redactor,
      logger,
    });
    const online = {
      osm_overpass: new OverpassSource({
        config: () => cfg().osm.overpass,
        contact,
        version,
        clock,
        usage,
        store,
        redactor,
        logger,
        ...dispatcherOpt,
      }),
      npi_registry: new NpiSource({
        config: () => cfg().npi,
        contact,
        version,
        clock,
        usage,
        store,
        redactor,
        pacing: shared.npi,
        ...dispatcherOpt,
      }),
    };
    const sources = new SourcesService({ store, clock, settings, catalogue, online, logger });
    const geocoder = new NominatimGeocoder({
      endpoint: () => cfg().location.nominatimEndpoint,
      contact,
      version,
      clock,
      redactor,
      shared: shared.nominatim,
      ...dispatcherOpt,
    });
    const geocode = new GeocodeService({
      geocoder,
      usage,
      clock,
      endpointHost: () => new URL(cfg().location.nominatimEndpoint).hostname,
    });
    const common = { store, clock, ops, usage, settings, catalogue, fetcher, extractor, redactor, logger };
    const discovery = new DiscoveryService({ ...common, sources });
    const contacts = new ContactsService(common);
    const outreach = new OutreachService({ store, clock, ops, settings, catalogue, redactor, logger });
    const exporter = new ExportService({ store, clock, appVersion: version });
    const backup = new BackupService({
      store,
      opener,
      dbPath: paths.database,
      backups: new FsBackupDirectory(paths.backups),
      clock,
    });
    const csvImport = new CsvImportService({ store, clock, ops, reader, catalogue, logger });
    const suggest = new TypeSuggestService({ clock, ops, settings, catalogue, redactor, logger });
    const pipeline = new PipelineService({ store, clock });
    const trash = new TrashService({ store, clock, logger });
    const merge = new MergeService({ store, clock, busy: (id) => ops.isLocked(prospectLock(id)) });

    if (!readOnly) {
      // crash recovery (spec-R066; A01 import runs) and the persisted re-classification queue (spec-R214)
      const runs = discovery.recoverInterrupted();
      const imports = store.repos.importRuns.failRunning(clock.nowIso());
      if (runs + imports > 0) logger.warn("app.recovered_interrupted", { searchRuns: runs, importRuns: imports });
      catalogue.resumePending();
      removeOldUploads(paths.imports, clock.now().getTime());
    }
    const retention = new AbortController();
    if (opts.longRunning && !readOnly) {
      void trash.retentionLoop(() => cfg().privacy.trashRetentionDays, retention.signal);
    }
    logger.info("app.start", { version, readOnly, secrets: secretsError === null ? secrets.backend : "unavailable" });
    if (migrated.length > 0) logger.info("secrets.legacy_migrated", { slots: migrated.length });

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      retention.abort();
      ops.cancelAll();
      catalogue.stop();
      try {
        store.close();
      } catch {
        // already closed (restore)
      }
      logger.info("app.stop", {});
      release();
    };

    const app: App = {
      paths,
      version,
      readOnly,
      clock,
      redactor,
      logger,
      store,
      ops,
      usage,
      settings,
      catalogue,
      pipeline,
      trash,
      merge,
      discovery,
      contacts,
      outreach,
      exporter,
      backup,
      geocode,
      sources,
      datasets,
      csvImport,
      suggest,
      resolve(text) {
        GeocodeService.validate(text);
        return ops.start("geocode", (ctx) => geocode.resolve(text, ctx));
      },
      secretsStatus() {
        const unavailable = secrets.inner instanceof UnavailableSecretStore;
        return {
          choice: cfg().secrets.backend,
          active: unavailable || secretsError !== null ? "unavailable" : secrets.backend,
          error: unavailable ? (secrets.inner as UnavailableSecretStore).message : secretsError,
          file: secretsFile,
        };
      },
      async setSecretBackend(choice, o = {}) {
        if (readOnly) throw new ServiceError("internal", "The database is open read-only");
        if (choice === "file" && o.acknowledgePlaintext !== true) {
          throw new ServiceError("validation", PLAINTEXT_ACK_MESSAGE(secretsFile), {
            fields: [{ path: "acknowledgePlaintext", message: "Required for the file backend" }],
          });
        }
        const target = openSecretStore({ backend: choice, dataDir: root, ...keyringOpt });
        if (target instanceof UnavailableSecretStore) throw new ServiceError("config_error", target.message);
        const from = secrets.inner;
        let moved: SecretSlot[] = [];
        if (!(from instanceof UnavailableSecretStore) && secretsError === null && from.backend !== target.backend) {
          moved = (await moveSecrets(from, target)).moved;
        }
        settings.update((c) => {
          c.secrets.backend = choice;
        });
        secrets.inner = target;
        secrets.failure = null;
        secretsError = null;
        for (const slot of await target.list()) redactor.register(await target.get(slot));
        logger.info("secrets.backend_changed", { backend: choice, moved: moved.length });
        return { backend: choice, moved };
      },
      async restore(candidate, o) {
        if (readOnly) throw new ServiceError("internal", "The database is open read-only");
        if (o.confirm !== true) return backup.restore(candidate, o); // the service's confirmation refusal
        ops.cancelAll();
        catalogue.stop();
        store.close();
        return backup.restore(candidate, o);
      },
      close,
    };
    return app;
  }
}

/** Thrown by `build` when a read-only open meets pending migrations (review R7); `createApp` retries as a write open. */
class NeedsWriteOpen extends Error {}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = path.resolve(p);
    try {
      r = realpathSync.native(r);
    } catch {
      // not created
    }
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** Upload files in `imports/` older than 24 h are deleted (spec §Data directory). */
function removeOldUploads(dir: string, nowMs: number): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const f = path.join(dir, name);
    try {
      if (nowMs - statSync(f).mtimeMs > UPLOAD_MAX_AGE_MS) rmSync(f, { force: true });
    } catch {
      // vanished meanwhile
    }
  }
}
