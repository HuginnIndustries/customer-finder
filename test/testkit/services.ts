// services.ts (spec-M36, test-only): wires the real services over a temp SQLite store and the container's fakes —
// the test-container equivalent of the app container's service graph. Grows with each milestone.

import path from "node:path";
import { createDatasetAdapters } from "../../src/adapters/datasets/index.js";
import { FileTabularReader } from "../../src/adapters/tabular/index.js";
import type { PageFetcher } from "../../src/ports/fetch.js";
import type { HtmlExtractor } from "../../src/ports/html.js";
import type { ProspectSource } from "../../src/ports/sources.js";
import type { Store } from "../../src/ports/store.js";
import { BackupService } from "../../src/services/backup/index.js";
import { CatalogueService } from "../../src/services/catalogue/index.js";
import { ContactsService } from "../../src/services/contacts/index.js";
import { CsvImportService } from "../../src/services/csv-import/index.js";
import { DatasetsService } from "../../src/services/datasets/index.js";
import { DiscoveryService } from "../../src/services/discovery/index.js";
import { ExportService } from "../../src/services/export/index.js";
import { GeocodeService, type ResolveOutcome } from "../../src/services/geocode/index.js";
import { MergeService } from "../../src/services/merge/index.js";
import { OperationManager, prospectLock } from "../../src/services/operations/index.js";
import { OutreachService } from "../../src/services/outreach/index.js";
import { PipelineService } from "../../src/services/pipeline/index.js";
import { type Config, type LlmFactory, SettingsService } from "../../src/services/settings/index.js";
import { SourcesService } from "../../src/services/sources/index.js";
import { TrashService } from "../../src/services/trash/index.js";
import { TypeSuggestService } from "../../src/services/type-suggest/index.js";
import { StoreUsageLedger } from "../../src/services/usage/index.js";
import { InProcessExtractor } from "./fake-extractor.js";
import { FakeProspectSource } from "./fake-prospect-source.js";
import { MemoryPendingStore } from "./pending-store.js";
import { TempBackupDirectory } from "./temp-backup-dir.js";
import { tempDb } from "./temp-db.js";
import { createTestContainer, type TestContainer } from "./test-container.js";

export interface TestServices {
  c: TestContainer;
  store: Store;
  /** The SQLite file (`:memory:` unless `file: true`). */
  dbFile: string;
  ops: OperationManager;
  usage: StoreUsageLedger;
  settings: SettingsService;
  catalogue: CatalogueService;
  pipeline: PipelineService;
  trash: TrashService;
  /** A05 spec-M52: busy while an operation holds a prospect lock (as the app container wires it). */
  merge: MergeService;
  extractor: HtmlExtractor;
  /** The PageFetcher the services use (the container's fake unless `opts.fetcher`). */
  fetcher: PageFetcher;
  discovery: DiscoveryService;
  contacts: ContactsService;
  outreach: OutreachService;
  exporter: ExportService;
  backup: BackupService;
  backups: TempBackupDirectory;
  geocode: GeocodeService;
  /** The real file-only TabularReader (spec-M42). */
  reader: FileTabularReader;
  datasets: DatasetsService;
  csvImport: CsvImportService;
  sources: SourcesService;
  suggest: TypeSuggestService;
  /** Persisted re-classification queue (memory; T-CAT-11 swaps in a file). */
  pending: MemoryPendingStore;
  /** Online sources the sources mode queries (MS20 adapters; scripted fakes here). */
  overpass: FakeProspectSource;
  npi: FakeProspectSource;
  /** The shell-side wrapper: Resolve as a `geocode` operation (30 s). */
  resolve(text: string): ReturnType<OperationManager["start"]> & { done: Promise<ResolveOutcome> };
  /** LLM factory calls (one per config generation). */
  llmBuilds: number;
  dispose(): void;
}

/** A business profile that satisfies spec-R030 (test-only values). */
export const TEST_PROFILE = {
  kind: "a sign and banner shop",
  offering: "custom signs and banners",
};

export async function createTestServices(
  opts: {
    container?: TestContainer;
    file?: boolean;
    config?: (c: Config) => void;
    /** Real adapters from MS11 on: the FetchGate and the worker extractor. */
    fetcher?: PageFetcher;
    extractor?: HtmlExtractor;
    /** MS1: replaces the fake LLM factory (e.g. the real pi-ai adapter against the recorder, `recorderLlmFactory`). */
    llmFactory?: LlmFactory;
    /** MS20: real online adapters (Overpass, NPI) built from the test's store, usage ledger and settings. */
    online?: (deps: {
      store: Store;
      usage: StoreUsageLedger;
      settings: SettingsService;
    }) => Partial<Record<"osm_overpass" | "npi_registry", ProspectSource>>;
  } = {},
): Promise<TestServices> {
  const c = opts.container ?? createTestContainer();
  const db = await tempDb({ memory: !opts.file });
  const store = db.store;
  const ops = new OperationManager({ clock: c.clock, ids: c.ids, logger: c.logger, redactor: c.redactor });
  const usage = new StoreUsageLedger(store, c.clock);
  const s: Partial<TestServices> = { c, store, dbFile: db.file, ops, usage, llmBuilds: 0 };
  const settings = new SettingsService({
    store,
    secrets: c.secrets,
    redactor: c.redactor,
    clock: c.clock,
    ops,
    usage,
    logger: c.logger,
    llmFactory: (llm, ctx) => {
      (s as TestServices).llmBuilds++;
      return opts.llmFactory ? opts.llmFactory(llm, ctx) : c.llm;
    },
    searchFactory: () => c.search,
  });
  await settings.init();
  if (opts.config) settings.update(opts.config);
  const pending = new MemoryPendingStore();
  const catalogue = new CatalogueService({ store, ops, pending, logger: c.logger });
  const extractor = opts.extractor ?? new InProcessExtractor();
  const fetcher = opts.fetcher ?? c.fetcher;
  const backups = new TempBackupDirectory(path.join(db.dir, "backups"));
  const reader = new FileTabularReader();
  const overpass = new FakeProspectSource("osm_overpass");
  const npi = new FakeProspectSource("npi_registry");
  const sources = new SourcesService({
    store,
    clock: c.clock,
    settings,
    catalogue,
    online: { osm_overpass: overpass, npi_registry: npi, ...(opts.online?.({ store, usage, settings }) ?? {}) },
    logger: c.logger,
  });
  Object.assign(s, {
    pending,
    overpass,
    npi,
    sources,
    suggest: new TypeSuggestService({
      clock: c.clock,
      ops,
      settings,
      catalogue,
      redactor: c.redactor,
      logger: c.logger,
    }),
    reader,
    datasets: new DatasetsService({
      store,
      clock: c.clock,
      ops,
      downloader: c.downloader,
      adapters: createDatasetAdapters({ reader, downloader: c.downloader }),
      config: () => settings.current().datasets,
      redactor: c.redactor,
      logger: c.logger,
    }),
    csvImport: new CsvImportService({ store, clock: c.clock, ops, reader, catalogue, logger: c.logger }),
    settings,
    catalogue,
    extractor,
    fetcher,
    discovery: new DiscoveryService({
      store,
      clock: c.clock,
      ops,
      usage,
      settings,
      catalogue,
      fetcher,
      extractor,
      redactor: c.redactor,
      sources,
      logger: c.logger,
    }),
    contacts: new ContactsService({
      store,
      clock: c.clock,
      ops,
      usage,
      settings,
      catalogue,
      fetcher,
      extractor,
      redactor: c.redactor,
      logger: c.logger,
    }),
    outreach: new OutreachService({
      store,
      clock: c.clock,
      ops,
      settings,
      catalogue,
      redactor: c.redactor,
      logger: c.logger,
    }),
    exporter: new ExportService({ store, clock: c.clock, appVersion: "0.0.0-test" }),
    backups,
    backup: new BackupService({ store, opener: db.opener, dbPath: db.file, backups, clock: c.clock }),
    geocode: new GeocodeService({
      geocoder: c.geocoder,
      usage,
      clock: c.clock,
      endpointHost: () => new URL(settings.current().location.nominatimEndpoint).hostname,
    }),
    pipeline: new PipelineService({ store, clock: c.clock }),
    trash: new TrashService({ store, clock: c.clock, logger: c.logger }),
    merge: new MergeService({ store, clock: c.clock, busy: (id) => ops.isLocked(prospectLock(id)) }),
    resolve: (text: string) => {
      GeocodeService.validate(text);
      return ops.start("geocode", (ctx) => (s as TestServices).geocode.resolve(text, ctx));
    },
    dispose: () => {
      ops.cancelAll();
      try {
        db.dispose();
      } catch {
        // already closed by the test
      }
      c.dispose();
    },
  });
  return s as TestServices;
}

/** Config with an LLM (anthropic, key set) and Serper search configured. */
export async function configureProviders(
  t: TestServices,
  opts: { llm?: boolean; search?: boolean; profile?: boolean } = {},
): Promise<void> {
  if (opts.llm ?? true) await t.settings.setSecret("llm:anthropic", "sk-ant-test-0123456789abcdef");
  if (opts.search ?? true) await t.settings.setSecret("search:serper", "serper-key-0123456789abcdef");
  t.settings.update((cfg) => {
    if (opts.llm ?? true) {
      cfg.llm.provider = "anthropic";
      cfg.llm.model = "claude-test";
    }
    if (opts.search ?? true) cfg.search.provider = "serper";
    if (opts.profile ?? true) {
      cfg.business.kind = TEST_PROFILE.kind;
      cfg.business.offering = TEST_PROFILE.offering;
    }
  });
}
