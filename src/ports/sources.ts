// spec-M12 ports/sources (A01) — ProspectSource, DatasetAdapter, Downloader, TabularReader, PbfImporter
// (spec §ProspectSource port). The record / area / outcome shapes live in domain/model (pure code needs them).
import type { NormalisedRecord, SearchArea, SourceId, SourceOutcome } from "../domain/model/index.js";

export type { NormalisedRecord, SearchArea, SourceId, SourceOutcome };

export interface SourceSelector {
  typeId: string;
  selector: Record<string, unknown>;
}

/** Who an online query is metered for (`api_usage`; MS20 addition). */
export interface SourceQueryContext {
  operationId: string;
  operationKind: "discover" | "source_query";
  /** Online calls left in this run (`budgets.onlineSourceQueries`, spec-R146 / R246); each request page takes one. */
  budget?: { remaining: number };
}

/** Structured key-free sources (local records, Overpass, NPI). Contract suite: T-KIT-04. */
export interface ProspectSource {
  readonly id: SourceId;
  /** Never rejects; an error is never an empty `ok` (C02); an aborted signal yields `error` with "Cancelled". */
  query(
    area: SearchArea,
    selectors: readonly SourceSelector[],
    signal: AbortSignal,
    ctx?: SourceQueryContext,
  ): Promise<SourceOutcome>;
}

export interface Artifact {
  url: string;
  kind: "zip" | "csv" | "txt" | "json" | "pbf" | "rest";
  innerPath?: RegExp;
  expectedColumns?: string[];
  fieldCount?: number;
  delimiter?: string;
  encoding?: "utf-8" | "latin1" | "windows-1252";
  vintage?: string;
  sha256?: string;
  /**
   * MS18 additions (docs/BUILD-LOG.md §MS18): `records` artefacts are parsed into records; `join` artefacts feed
   * `DatasetAdapter.join` (EDGE geocodes, Form 990-N). A `required` join that fails fails the run; any other join
   * failure fails only that join (spec-R240).
   */
  role?: "records" | "join";
  required?: boolean;
  /** Rows as raw string arrays including the header row, no column assertion (CSV import of user lists). */
  raw?: boolean;
  /** MS19: a note from resolution the run reports as a warning (e.g. the CCD listing fell back to pinned names). */
  warning?: string;
}

/** Who a download request is metered for (`api_usage`, spec-R129; MS19 addition, like the gate's FetchContext). */
export interface DownloadContext {
  operationId: string;
  operationKind: "dataset_import" | "source_query" | "discover";
}

/** Importable sources (datasets, OSM extract). */
export interface DatasetAdapter {
  readonly id: SourceId;
  /** Downloader allow-list. */
  readonly hosts: readonly string[];
  resolve(
    scope: { states?: string[]; region?: string },
    signal: AbortSignal,
    ctx?: DownloadContext,
  ): Promise<Artifact[]>;
  /** `ctx` meters follow-up requests (USGS REST pages, MS19). */
  rows(
    artifact: Artifact,
    file: string,
    signal: AbortSignal,
    ctx?: DownloadContext,
  ): AsyncIterable<Record<string, string> | string[]>;
  /** Pure; `null` = filtered. */
  normalise(row: Record<string, string> | string[], artifact: Artifact): NormalisedRecord | null;
  /**
   * The row's raw state / territory code (upper case; `""` when the row has none). National files (CCD, PSS, IPEDS)
   * are scoped on it **before** `normalise`, so rows of other states — and of territories outside the US state list
   * (FM, PW, MH), whose normalised `state` is empty — neither leak into a state's import nor count as its rejects
   * (live smoke 2026-10-06).
   */
  rowState?(row: Record<string, string> | string[], artifact: Artifact): string;
  /**
   * EDGE, 990-N joins. MS18 shape (docs/BUILD-LOG.md §MS18): the adapter streams one downloaded `join` artefact and
   * yields patches for records of this run (`keys` = the source keys the run upserted); the service applies them in
   * its own transactions (the store's transactions are synchronous, a join streams a file).
   */
  join?(
    file: { artifact: Artifact; path: string },
    keys: ReadonlySet<string>,
    signal: AbortSignal,
  ): AsyncIterable<RecordPatch>;
}

/** A join's change to one record: `set` overwrites, `fill` only fills fields that are empty. */
export interface RecordPatch {
  sourceKey: string;
  set?: Partial<Pick<NormalisedRecord, "lat" | "lon" | "countyFips">>;
  fill?: Partial<Pick<NormalisedRecord, "website" | "email" | "phone" | "contactName" | "contactTitle">>;
}

/** Typed reason carried as the `cause` of an Error rejected by the TabularReader / dataset adapters. */
export interface TabularFailure {
  kind: "schema_drift" | "cancelled" | "unsupported";
  /** e.g. "schema_drift: WEBSITE", "schema_drift: field count 22 != 23". */
  message: string;
}

/** Validators and size a server sent on HEAD (none is required, review F07). */
export interface HeadInfo {
  url: string;
  status: number;
  contentLength?: number;
  lastModified?: string;
  etag?: string;
  acceptRanges?: boolean;
}

/**
 * Typed reason carried as the `cause` of an Error rejected by the Downloader (the spec signature returns the cached
 * file and rejects on failure; docs/BUILD-LOG.md MS5). `needs_confirmation` = size above the cap (announced, or
 * reached while streaming an unannounced size).
 */
export interface DownloadFailure {
  kind: "needs_confirmation" | "refused" | "network" | "http_status" | "checksum_mismatch" | "cancelled";
  message: string;
  status?: number;
  bytes?: number;
}

export interface FetchToCacheOptions {
  maxBytes: number;
  signal: AbortSignal;
  /**
   * The server's current validators (this run's HEAD). A `.part` is resumed (`Range` + `If-Range`) only when the
   * validator stored with it equals this one (D047 F1); without one no resume is attempted.
   */
  validator?: { etag?: string; lastModified?: string };
  /** Metering context: every request is an `api_usage` `download` row (MS19). */
  ctx?: DownloadContext;
}

export interface CachedFile {
  path: string;
  bytes: number;
  sha256: string;
  /** e.g. "server does not support resume". */
  warnings?: string[];
}

export interface Downloader {
  head(url: string, signal: AbortSignal, ctx?: DownloadContext): Promise<HeadInfo>;
  fetchToCache(url: string, opts: FetchToCacheOptions): Promise<CachedFile>;
  /** Deletes a cached file after import unless `datasets.keepDownloads` (MS18 addition; services never touch fs). */
  discard?(path: string): Promise<void>;
}

/** Size, SHA-256, first bytes and UTF-8 validity of a local file (CSV import sniffing, spec-R247; MS18 addition). */
export interface FileInspection {
  bytes: number;
  /** True when the file is larger than the cap; nothing else was read. */
  tooLarge: boolean;
  sha256: string | null;
  head: Uint8Array;
  /** Whole file decodes as UTF-8 (fatal); else windows-1252 is used. */
  utf8: boolean;
}

/**
 * What a TabularReader reads: a local file's path, or the bytes of a file the shell already read (D081, PR #2 second
 * review Q2-2: MCP `csv_import` opens its file once, checks the descriptor and hands over what it read from it, so
 * nothing re-opens the path by name). Bytes are read exactly as the file with those bytes would be.
 */
export type TabularSource = string | Uint8Array;

/** Contract suite: T-KIT-05. */
export interface TabularReader {
  /**
   * Rows of a CSV / TXT file or of the ZIP entry matching `a.innerPath`, decoded with `a.encoding`: header files →
   * records keyed by header (missing `expectedColumns` → TabularFailure `schema_drift`); `fieldCount` → headerless
   * arrays of exactly that many fields; `raw` → arrays including the header row.
   */
  rows(source: TabularSource, a: Artifact, signal: AbortSignal): AsyncIterable<Record<string, string> | string[]>;
  inspect(
    source: TabularSource,
    opts: { maxBytes: number; headBytes: number },
    signal: AbortSignal,
  ): Promise<FileInspection>;
}

export interface PbfHeader {
  replicationTimestamp?: string;
  writingProgram?: string;
}
export interface PbfCounts {
  nodes: number;
  ways: number;
  relationsSkipped: number;
  records: number;
}
export interface RecordSink {
  /** Batches of ≤ 10 000 records; the importer awaits each call (back-pressure). */
  write(records: readonly NormalisedRecord[]): Promise<void>;
  progress?(p: { pass: 1 | 2; elements: number }): void;
}
/** Typed reason carried as the `cause` of an Error rejected by the PbfImporter (MS20). */
export interface PbfFailure {
  kind: "unsupported_pbf" | "cancelled";
  message: string;
}
export interface PbfImporter {
  run(path: string, sink: RecordSink, signal: AbortSignal): Promise<{ header: PbfHeader; counts: PbfCounts }>;
}
