// test-container.ts (spec-M36; review F05): a TEST-ONLY composition root that wires fakes — and, from later
// milestones, whichever real adapters / services exist — with no dependency on the app container (M31). Each test
// builds its own container; every member can be overridden.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SourceId } from "../../src/domain/model/index.js";
import { Redactor } from "../../src/domain/redact/index.js";
import { FakeClock } from "./fake-clock.js";
import { FakeDownloader } from "./fake-downloader.js";
import { FakeGeocoder } from "./fake-geocoder.js";
import { FakeLlm } from "./fake-llm.js";
import { CaptureLogger, MemoryUsageLedger, SeqIds } from "./fake-misc.js";
import { FakePageFetcher } from "./fake-page-fetcher.js";
import type { FakeProspectSource } from "./fake-prospect-source.js";
import { FakeResolver } from "./fake-resolver.js";
import { FakeSearch } from "./fake-search.js";
import { MemorySecretStore } from "./memory-secrets.js";

export interface TestContainer {
  dir: string;
  clock: FakeClock;
  ids: SeqIds;
  redactor: Redactor;
  logger: CaptureLogger;
  usage: MemoryUsageLedger;
  secrets: MemorySecretStore;
  llm: FakeLlm;
  search: FakeSearch;
  resolver: FakeResolver;
  fetcher: FakePageFetcher;
  geocoder: FakeGeocoder;
  downloader: FakeDownloader;
  sources: Map<SourceId, FakeProspectSource>;
  dispose(): void;
}

export function createTestContainer(overrides: Partial<Omit<TestContainer, "dir" | "dispose">> = {}): TestContainer {
  // temp dir under the Hermes scratch / OS temp (never the user's data dir)
  const dir = mkdtempSync(path.join(tmpdir(), "cf-test-"));
  const clock = overrides.clock ?? new FakeClock();
  const redactor = overrides.redactor ?? new Redactor();
  const resolver = overrides.resolver ?? new FakeResolver();
  const c: TestContainer = {
    dir,
    clock,
    ids: overrides.ids ?? new SeqIds(),
    redactor,
    logger: overrides.logger ?? new CaptureLogger(false, redactor),
    usage: overrides.usage ?? new MemoryUsageLedger(clock),
    secrets: overrides.secrets ?? new MemorySecretStore(),
    llm: overrides.llm ?? new FakeLlm(),
    search: overrides.search ?? new FakeSearch(),
    resolver,
    fetcher: overrides.fetcher ?? new FakePageFetcher({}, resolver),
    geocoder: overrides.geocoder ?? new FakeGeocoder(),
    downloader: overrides.downloader ?? new FakeDownloader(path.join(dir, "cache")),
    sources: overrides.sources ?? new Map(),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
  return c;
}
