// services.ts (spec-M36, test-only): wires the real services over a temp SQLite store and the container's fakes —
// the test-container equivalent of the app container's service graph. Grows with each milestone.

import type { Store } from "../../src/ports/store.js";
import { CatalogueService } from "../../src/services/catalogue/index.js";
import { ContactsService } from "../../src/services/contacts/index.js";
import { DiscoveryService } from "../../src/services/discovery/index.js";
import { OperationManager } from "../../src/services/operations/index.js";
import { OutreachService } from "../../src/services/outreach/index.js";
import { PipelineService } from "../../src/services/pipeline/index.js";
import { type Config, SettingsService } from "../../src/services/settings/index.js";
import { TrashService } from "../../src/services/trash/index.js";
import { StoreUsageLedger } from "../../src/services/usage/index.js";
import { InProcessExtractor } from "./fake-extractor.js";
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
  extractor: InProcessExtractor;
  discovery: DiscoveryService;
  contacts: ContactsService;
  outreach: OutreachService;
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
  opts: { container?: TestContainer; file?: boolean; config?: (c: Config) => void } = {},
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
    llmFactory: () => {
      (s as TestServices).llmBuilds++;
      return c.llm;
    },
    searchFactory: () => c.search,
  });
  await settings.init();
  if (opts.config) settings.update(opts.config);
  const catalogue = new CatalogueService({ store });
  const extractor = new InProcessExtractor();
  Object.assign(s, {
    settings,
    catalogue,
    extractor,
    discovery: new DiscoveryService({
      store,
      clock: c.clock,
      ops,
      usage,
      settings,
      catalogue,
      fetcher: c.fetcher,
      extractor,
      redactor: c.redactor,
      logger: c.logger,
    }),
    contacts: new ContactsService({
      store,
      clock: c.clock,
      ops,
      usage,
      settings,
      catalogue,
      fetcher: c.fetcher,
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
    pipeline: new PipelineService({ store, clock: c.clock }),
    trash: new TrashService({ store, clock: c.clock, logger: c.logger }),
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
