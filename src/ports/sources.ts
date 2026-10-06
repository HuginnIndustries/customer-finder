// spec-M12 ports/sources (A01) — ProspectSource, DatasetAdapter, Downloader, TabularReader, PbfImporter
// (spec §ProspectSource port). The record / area / outcome shapes live in domain/model (pure code needs them).
import type { NormalisedRecord, SearchArea, SourceId, SourceOutcome } from "../domain/model/index.js";
import type { RecordsRepo } from "./store.js";

export type { NormalisedRecord, SearchArea, SourceId, SourceOutcome };

export interface SourceSelector {
  typeId: string;
  selector: Record<string, unknown>;
}

/** Structured key-free sources (local records, Overpass, NPI). Contract suite: T-KIT-04. */
export interface ProspectSource {
  readonly id: SourceId;
  /** Never rejects; an error is never an empty `ok` (C02); an aborted signal yields `error` with "Cancelled". */
  query(area: SearchArea, selectors: readonly SourceSelector[], signal: AbortSignal): Promise<SourceOutcome>;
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
}

/** Importable sources (datasets, OSM extract). */
export interface DatasetAdapter {
  readonly id: SourceId;
  /** Downloader allow-list. */
  readonly hosts: readonly string[];
  resolve(scope: { states?: string[]; region?: string }, signal: AbortSignal): Promise<Artifact[]>;
  rows(artifact: Artifact, file: string, signal: AbortSignal): AsyncIterable<Record<string, string> | string[]>;
  /** Pure; `null` = filtered. */
  normalise(row: Record<string, string> | string[], artifact: Artifact): NormalisedRecord | null;
  /** EDGE, 990-N joins. */
  join?(store: RecordsRepo, runId: number, signal: AbortSignal): Promise<void>;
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
  /** Stored validators of a previous partial download (`If-Range`); without one no resume is attempted. */
  validator?: { etag?: string; lastModified?: string };
}

export interface CachedFile {
  path: string;
  bytes: number;
  sha256: string;
  /** e.g. "server does not support resume". */
  warnings?: string[];
}

export interface Downloader {
  head(url: string, signal: AbortSignal): Promise<HeadInfo>;
  fetchToCache(url: string, opts: FetchToCacheOptions): Promise<CachedFile>;
}

/** Contract suite: T-KIT-05. */
export interface TabularReader {
  rows(path: string, a: Artifact, signal: AbortSignal): AsyncIterable<Record<string, string> | string[]>;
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
export interface PbfImporter {
  run(path: string, sink: RecordSink, signal: AbortSignal): Promise<{ header: PbfHeader; counts: PbfCounts }>;
}
