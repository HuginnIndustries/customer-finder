// spec-M12 ports/store — the `Store` port over SQLite (implemented by adapters/sqlite, MS6): single-flight open,
// one-transaction units of work, repositories (A01: RecordsRepo, CatalogueRepo, ImportRunsRepo), online backup.
// Repository methods grow with their first consuming service (MS7+); every write path stays inside `transaction`.
import type {
  ContactProvenance,
  CreatedVia,
  ImportRunKind,
  ImportRunStatus,
  NormalisedRecord,
  OutreachOrigin,
  OutreachStatus,
  ProspectProvenance,
  ProspectStatus,
  RunMode,
  RunStatus,
  SearchArea,
  SourceId,
} from "../domain/model/index.js";
import type { UsageEntry } from "./usage.js";

export type Iso = string;

// ---------------------------------------------------------------- rows

export interface OrgTypeRow {
  id: string;
  label: string;
  pluralLabel: string;
  description: string | null;
  coverageNote: string | null;
  sortOrder: number;
  enabled: boolean;
  builtin: boolean;
  origin: "seed" | "user" | "suggested";
}
export interface TemplateRow {
  id: number;
  orgTypeId: string;
  template: string;
  sortOrder: number;
  enabled: boolean;
}
export interface MappingRow {
  id: number;
  orgTypeId: string;
  sourceId: string;
  selector: Record<string, unknown>;
  enabled: boolean;
  builtin: boolean;
  sortOrder: number;
}
export interface SourceRow {
  id: string;
  kind: string;
  title: string;
  publisher: string;
  licence: string;
  attributionText: string | null;
  attributionUrl: string | null;
  network: "none" | "configured_endpoint" | "fixed_host";
  optIn: boolean;
  enabled: boolean;
  precedence: number;
  sortOrder: number;
}

export interface ProspectRow {
  id: number;
  name: string;
  type: string;
  location: string | null;
  description: string | null;
  eventName: string | null;
  eventDate: string | null;
  eventDateText: string | null;
  website: string | null;
  calendarFeedUrl: string | null;
  mainEmail: string | null;
  mainPhone: string | null;
  address: string | null;
  provenance: ProspectProvenance;
  fieldSources: Record<string, string>;
  searchRunId: number | null;
  status: ProspectStatus;
  notes: string | null;
  dedupeKey: string;
  /** Which shell wrote the row (A05 migration 0003; spec-R277). */
  createdVia: CreatedVia;
  /** Which shell made the last edit (PR #2 review P2-2, migration 0004); null = not edited since it was written. */
  updatedVia: CreatedVia | null;
  deletedAt: Iso | null;
  createdAt: Iso;
  updatedAt: Iso;
}
export type NewProspect = Omit<
  ProspectRow,
  "id" | "status" | "deletedAt" | "createdAt" | "updatedAt" | "notes" | "createdVia" | "updatedVia"
> & {
  status?: ProspectStatus;
  notes?: string | null;
  /** Default `app`. */
  createdVia?: CreatedVia;
};

export interface ProspectSourceRow {
  id: number;
  prospectId: number;
  searchRunId: number | null;
  url: string;
  title: string | null;
  snippet: string | null;
  kind: string;
  provider: string;
  retrievedAt: Iso;
}
export interface ProspectRecordLink {
  recordId: number;
  role: "primary" | "merged";
  sourceId: SourceId;
  sourceKey: string;
  linkedAt: Iso;
}

export interface ContactRow {
  id: number;
  prospectId: number;
  name: string;
  title: string | null;
  email: string | null;
  phone: string | null;
  provenance: ContactProvenance;
  sourceUrl: string | null;
  verified: boolean;
  isPrimary: boolean;
  notes: string | null;
  dedupeKey: string;
  /** Which shell wrote the row (A05 migration 0003; spec-R277). */
  createdVia: CreatedVia;
  /** Which shell made the last edit (PR #2 review P2-2, migration 0004); null = not edited since it was written. */
  updatedVia: CreatedVia | null;
  createdAt: Iso;
  updatedAt: Iso;
}

export interface OutreachRow {
  id: number;
  prospectId: number;
  contactId: number | null;
  recipientName: string | null;
  recipientEmail: string | null;
  subject: string | null;
  body: string | null;
  status: OutreachStatus;
  origin: OutreachOrigin;
  promptVersion: string | null;
  sentAt: Iso | null;
  notes: string | null;
  /** Which shell wrote the row (A05 migration 0003; spec-R277). */
  createdVia: CreatedVia;
  /** Which shell made the last edit (PR #2 review P2-2, migration 0004); null = not edited since it was written. */
  updatedVia: CreatedVia | null;
  createdAt: Iso;
  updatedAt: Iso;
}

export interface SearchRunRow {
  id: number;
  operationId: string;
  locationInput: string;
  locationQuery: string;
  locationResolved: Record<string, unknown> | null;
  types: string[];
  mode: RunMode;
  sources: string[];
  searchProvider: string | null;
  llmProvider: string | null;
  llmModel: string | null;
  promptVersion: string | null;
  status: RunStatus;
  errorKind: string | null;
  errorMessage: string | null;
  counts: {
    planned: number;
    suggested: number;
    inserted: number;
    duplicate: number;
    rejected: number;
    skippedTrashed: number;
    moreAvailable: number;
  };
  startedAt: Iso;
  finishedAt: Iso | null;
}

export interface ImportRunRow {
  id: number;
  operationId: string | null;
  sourceId: string;
  kind: ImportRunKind;
  scope: Record<string, unknown>;
  requestHash: string | null;
  url: string | null;
  fileName: string | null;
  bytes: number | null;
  sha256: string | null;
  etag: string | null;
  lastModified: string | null;
  vintage: string | null;
  dataTimestamp: string | null;
  mapping: Record<string, unknown> | null;
  status: ImportRunStatus;
  errorKind: string | null;
  errorMessage: string | null;
  rowsIn: number;
  rowsUpserted: number;
  rowsRejected: number;
  rowsStale: number;
  startedAt: Iso;
  finishedAt: Iso | null;
  expiresAt: Iso | null;
  truncated: boolean;
}

export interface StoredRecord extends NormalisedRecord {
  id: number;
  importRunId: number;
  geoPrecision: "source" | "none";
  firstSeenAt: Iso;
  lastSeenAt: Iso;
  staleSince: Iso | null;
}

// ---------------------------------------------------------------- repositories

export interface ConfigRepo {
  load(): { configVersion: number; value: unknown } | null;
  save(configVersion: number, value: unknown): void;
}

export interface CatalogueRepo {
  listTypes(): OrgTypeRow[];
  listTemplates(orgTypeId?: string): TemplateRow[];
  listMappings(filter?: { orgTypeId?: string; sourceId?: string }): MappingRow[];
  insertType(t: Omit<OrgTypeRow, "builtin"> & { builtin?: boolean }): void;
  updateType(id: string, patch: Partial<Omit<OrgTypeRow, "id" | "builtin" | "origin">>): boolean;
  deleteType(id: string): boolean;
  /** True when any prospect references the type (spec-R032: delete refused). */
  typeInUse(id: string): boolean;
  insertTemplate(t: Omit<TemplateRow, "id">): number;
  updateTemplate(id: number, patch: Partial<Omit<TemplateRow, "id" | "orgTypeId">>): boolean;
  deleteTemplate(id: number): boolean;
  insertMapping(m: Omit<MappingRow, "id" | "builtin"> & { builtin?: boolean }): number;
  updateMapping(id: number, patch: Partial<Pick<MappingRow, "selector" | "enabled" | "sortOrder">>): boolean;
  deleteMapping(id: number): boolean;
  /**
   * Re-inserts missing seeded types, templates and mappings by id / natural key from the migration seed; edited and
   * user-created rows are never changed (spec-R216). Returns what was inserted.
   */
  restoreBuiltins(): { types: string[]; templates: number; mappings: number; mappingSources: string[] };
}

export interface SourcesRepo {
  list(): SourceRow[];
  get(id: string): SourceRow | null;
  setEnabled(id: string, enabled: boolean): boolean;
}

export interface RecordQuery {
  sourceIds?: readonly SourceId[];
  typeIds?: readonly string[];
  area?: SearchArea;
  /** FTS5 query over name, alt names, city and code labels. */
  q?: string;
  includeStale?: boolean;
  limit?: number;
  afterId?: number;
}

export interface RecordsRepo {
  /** Upserts keyed `(source_id, source_key)`; returns the ids in input order (from RETURNING, T-DB-06). */
  upsertBatch(importRunId: number, records: readonly NormalisedRecord[], seenAt: Iso): number[];
  /** CSV records are insert-only (spec-R250). */
  insertBatch(importRunId: number, records: readonly NormalisedRecord[]): number[];
  get(id: number): StoredRecord | null;
  findByKey(sourceId: SourceId, sourceKey: string): StoredRecord | null;
  query(q: RecordQuery): StoredRecord[];
  /** Marks rows of the scope not seen since `seenSince` as stale; returns the count (spec-R239). */
  markStale(sourceId: SourceId, scope: { state?: string; region?: string }, seenSince: Iso, at: Iso): number;
  /**
   * Marks rows of the scope that the successful run `importRunId` did not upsert as stale (spec-R239; clock-free
   * form used by the dataset import, MS18). Returns the count of newly stale rows.
   */
  markStaleNotInRun(
    sourceId: SourceId,
    scope: { state?: string; region?: string },
    importRunId: number,
    at: Iso,
  ): number;
  /** Id, name and codes of every record of a source (re-classification input, spec-R214). */
  classificationInputs(sourceId: SourceId): { id: number; name: string; codes: Record<string, string | number> }[];
  /** True when at least one non-stale record of the source matches the area (coverage `not_imported`, spec-R201). */
  hasRecords(sourceId: SourceId, area?: SearchArea): boolean;
  /** Replaces the `via = 'mapping'` classification of a source's records (spec-R214). */
  replaceClassification(sourceId: SourceId, rows: readonly { recordId: number; orgTypeId: string }[]): void;
  setImportTypes(rows: readonly { recordId: number; orgTypeId: string }[]): void;
  typesOf(recordId: number): { orgTypeId: string; via: "mapping" | "import" }[];
  /** Non-stale records of a dataset scope / OSM region (0 after a removal: the up-to-date checks then re-import). */
  countLive(sourceId: SourceId, scope: { state?: string; region?: string }): number;
  /**
   * Removal of a dataset scope / OSM region: unlinked records deleted, linked ones marked stale (spec-R239). For a
   * region, records that another imported region's newest succeeded run also contains are kept and re-owned by that
   * run first (A04 F8: overlapping Geofabrik extracts).
   */
  removeScope(
    sourceId: SourceId,
    scope: { state?: string; region?: string },
    at: Iso,
  ): { removed: number; keptLinked: number };
  linkRunRecords(importRunId: number, recordIds: readonly number[]): void;
  /**
   * Drops the run membership of every other run of an OSM region (A04 F8): only the newest content run of a region
   * keeps its record set.
   */
  pruneRegionRunRecords(sourceId: SourceId, region: string, keepRunId: number): void;
  runRecords(importRunId: number): StoredRecord[];
}

export interface ImportRunsRepo {
  start(
    r: Omit<
      ImportRunRow,
      | "id"
      | "status"
      | "startedAt"
      | "finishedAt"
      | "errorKind"
      | "errorMessage"
      | "rowsIn"
      | "rowsUpserted"
      | "rowsRejected"
      | "rowsStale"
      | "truncated"
    > & { truncated?: boolean },
  ): number;
  finish(
    id: number,
    f: {
      status: Exclude<ImportRunStatus, "running">;
      errorKind?: string | null;
      errorMessage?: string | null;
      rowsIn?: number;
      rowsUpserted?: number;
      rowsRejected?: number;
      rowsStale?: number;
      vintage?: string | null;
      dataTimestamp?: string | null;
      bytes?: number | null;
      sha256?: string | null;
      truncated?: boolean;
    },
    at: Iso,
  ): void;
  get(id: number): ImportRunRow | null;
  list(filter: { sourceId?: string; limit: number; beforeId?: number }): ImportRunRow[];
  lastSucceeded(sourceId: string, scopeKey: Record<string, unknown>): ImportRunRow | null;
  /** Newest succeeded online_query run with this key and `expires_at > now` (spec-R232). */
  cacheHit(sourceId: string, requestHash: string, nowIso: Iso): ImportRunRow | null;
  /** Running runs at startup → failed / interrupted. */
  failRunning(at: Iso): number;
  delete(id: number): boolean;
  /** Newest succeeded run of the source with this file SHA-256 (CSV re-import warning, spec-R250). */
  latestBySha256(sourceId: string, sha256: string): ImportRunRow | null;
}

export interface CsvMappingRow {
  id: number;
  name: string;
  headerFingerprint: string;
  /** target → header name (spec-R248). */
  mapping: Record<string, string>;
  createdAt: Iso;
  updatedAt: Iso;
}

/** Saved CSV column mappings, auto-applied by header fingerprint (spec-R248). */
export interface CsvMappingsRepo {
  get(headerFingerprint: string): CsvMappingRow | null;
  /** Insert or replace by fingerprint; returns the id. */
  save(name: string, headerFingerprint: string, mapping: Record<string, string>): number;
  list(): CsvMappingRow[];
}

export interface RunsRepo {
  start(
    r: Pick<
      SearchRunRow,
      | "operationId"
      | "locationInput"
      | "locationQuery"
      | "locationResolved"
      | "types"
      | "mode"
      | "sources"
      | "searchProvider"
      | "llmProvider"
      | "llmModel"
      | "promptVersion"
    > & { planned: number },
  ): number;
  finish(
    id: number,
    status: Exclude<RunStatus, "running">,
    f: Partial<SearchRunRow["counts"]> & { errorKind?: string | null; errorMessage?: string | null },
    at: Iso,
  ): void;
  get(id: number): SearchRunRow | null;
  /** Sources mode: the search provider is recorded only once enrichment searched (DDL comment). */
  setSearchProvider(id: number, provider: string): void;
  list(limit: number, before?: { startedAt: Iso; id: number }): SearchRunRow[];
  failRunning(at: Iso): number;
}

export interface ProspectsRepo {
  /** `INSERT … ON CONFLICT(dedupe_key) DO NOTHING RETURNING id` — null when the key exists. */
  insertIfNew(p: NewProspect, at: Iso): number | null;
  /** The holder of a dedupe key (with its name, for the D045 name gate on website keys). */
  findByDedupeKey(key: string): { id: number; name: string; deletedAt: Iso | null } | null;
  get(id: number, opts?: { includeTrashed?: boolean }): ProspectRow | null;
  list(f: {
    status?: ProspectStatus;
    type?: string;
    q?: string;
    trashed?: "exclude" | "only" | "include";
    limit: number;
    before?: { createdAt: Iso; id: number };
  }): ProspectRow[];
  stats(): Record<ProspectStatus, number>;
  update(
    id: number,
    patch: Partial<Omit<ProspectRow, "id" | "createdAt" | "dedupeKey" | "createdVia">>,
    at: Iso,
  ): boolean;
  trash(id: number, at: Iso): boolean;
  restore(id: number, at: Iso): boolean;
  purge(id: number): boolean;
  purgeTrashedBefore(cutoff: Iso): number;
  linkRecords(prospectId: number, links: readonly { recordId: number; role: "primary" | "merged" }[], at: Iso): void;
  /** Web-search evidence of a prospect (`prospect_sources`), oldest first. */
  sourcesOf(prospectId: number): ProspectSourceRow[];
  /** Source records behind a prospect (`prospect_records`), the primary first. */
  recordsOf(prospectId: number): ProspectRecordLink[];
  /** Prospects linked to any of these records. */
  linkedProspects(recordIds: readonly number[]): { recordId: number; prospectId: number; role: "primary" | "merged" }[];
  /** Prospects whose primary record belongs to the import run (created by a CSV import, spec-R250). */
  createdByImportRun(importRunId: number): number[];
  /** Deletes an active prospect (CSV undo of an untouched prospect, spec-R250). */
  remove(id: number): boolean;
  addSources(
    prospectId: number,
    searchRunId: number | null,
    sources: readonly {
      url: string;
      title: string | null;
      snippet: string | null;
      kind: string;
      provider: string;
      retrievedAt: Iso;
    }[],
  ): void;
  /**
   * Merge (spec-R278): moves the sources of `fromId` to `toId` with insert-or-ignore semantics on
   * `UNIQUE(prospect_id, url)` — a url the target already has stays the target's; `fromId` keeps none. Returns the
   * number of rows moved.
   */
  moveSources(fromId: number, toId: number): number;
  /**
   * Merge (spec-R278): links the records of `fromId` to `toId` as `merged` (a record already linked to `toId` keeps
   * its link, so the target's single primary stays) and removes `fromId`'s links. Returns the number of new links.
   */
  moveRecords(fromId: number, toId: number, at: Iso): number;
}

export interface ContactsRepo {
  listFor(prospectId: number): ContactRow[];
  get(id: number): ContactRow | null;
  findByKey(prospectId: number, dedupeKey: string): ContactRow | null;
  /** `createdVia` defaults to `app`. */
  insert(
    c: Omit<ContactRow, "id" | "createdAt" | "updatedAt" | "createdVia" | "updatedVia"> & { createdVia?: CreatedVia },
    at: Iso,
  ): number;
  /** Fills only null fields (manual edits are never overwritten, spec-R076); returns whether anything changed. */
  fillNulls(id: number, patch: Partial<Pick<ContactRow, "title" | "email" | "phone" | "sourceUrl">>, at: Iso): boolean;
  update(id: number, patch: Partial<Omit<ContactRow, "id" | "prospectId" | "createdAt">>, at: Iso): boolean;
  delete(id: number): boolean;
  setPrimary(prospectId: number, contactId: number, at: Iso): void;
  /** Merge (spec-R278): re-parents a contact (its id, drafts and dedupe key stay) and sets its primary marker. */
  move(id: number, toProspectId: number, isPrimary: boolean, at: Iso): boolean;
}

export interface OutreachRepo {
  listFor(prospectId: number): OutreachRow[];
  get(id: number): OutreachRow | null;
  /** `createdVia` defaults to `app`. */
  insert(
    o: Omit<OutreachRow, "id" | "createdAt" | "updatedAt" | "status" | "sentAt" | "createdVia" | "updatedVia"> & {
      createdVia?: CreatedVia;
    },
    at: Iso,
  ): number;
  update(
    id: number,
    patch: Partial<Pick<OutreachRow, "subject" | "body" | "notes" | "status" | "sentAt" | "updatedVia">>,
    at: Iso,
  ): boolean;
  delete(id: number): boolean;
  /** Merge (spec-R278): every row of `fromProspectId` (any status) moves to `toProspectId`; returns the count. */
  moveAll(fromProspectId: number, toProspectId: number, at: Iso): number;
  /** Merge (spec-R278): drafts pointing at a dropped duplicate contact point at the kept one; returns the count. */
  repointContact(fromContactId: number, toContactId: number, at: Iso): number;
}

export interface UsageRepo {
  insert(e: UsageEntry, at: Iso): void;
  meter(service: string, provider: string, sinceIso: Iso): { requests: number; bytes: number };
  forOperation(operationId: string): (UsageEntry & { at: Iso })[];
  /** Entries with `sinceIso <= at < untilIso`, oldest first. */
  between(sinceIso: Iso, untilIso: Iso): (UsageEntry & { at: Iso })[];
}

/** The repositories, bound to one connection; inside `transaction` they share its transaction. */
export interface UnitOfWork {
  config: ConfigRepo;
  catalogue: CatalogueRepo;
  sources: SourcesRepo;
  records: RecordsRepo;
  importRuns: ImportRunsRepo;
  runs: RunsRepo;
  prospects: ProspectsRepo;
  contacts: ContactsRepo;
  outreach: OutreachRepo;
  usage: UsageRepo;
  csvMappings: CsvMappingsRepo;
}

export interface Store {
  readonly schemaVersion: number;
  readonly readOnly: boolean;
  /** Autocommit access (each call its own statement). */
  readonly repos: UnitOfWork;
  /**
   * Runs `fn` in one `BEGIN IMMEDIATE` transaction; a throw rolls back. `signal` is checked before commit so a
   * cancelled operation never commits (spec-R141).
   */
  transaction<T>(fn: (tx: UnitOfWork) => T, signal?: AbortSignal): T;
  /** Online backup to `toPath`, then `integrity_check` of the copy (spec-R099). */
  backup(toPath: string): Promise<{ path: string; bytes: number }>;
  close(): void;
}

export interface StoreOpener {
  /** Single-flight: concurrent calls share one connection and one migration run (T-DB-05). */
  open(path: string, opts?: { readOnly?: boolean; backupDir?: string }): Promise<Store>;
  /**
   * Offline restore (spec-R101): no store may be open on `dbPath` (the caller holds the instance lock). The candidate
   * must carry customer-finder's `application_id`, pass `integrity_check` and have `user_version` ≤ the supported
   * version; the current file is backed up to `backupDir` first.
   */
  restore(
    dbPath: string,
    candidatePath: string,
    opts: { backupDir: string },
  ): Promise<{ preRestoreBackup: string | null }>;
}
