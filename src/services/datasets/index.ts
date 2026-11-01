// spec-M48 services/datasets (A01) — import / update / remove public datasets per US state (SM7, spec-R234…R245,
// R258): resolve → (HEAD size check) → download through the `Downloader` port → stream-parse through the adapter →
// normalise → upsert in transactions of 10 000 rows → joins (EDGE, 990-N) → classify by mapping → mark stale (only
// after success) → succeeded. The import run is inserted at start and finalised exactly once in every outcome; a
// failed or cancelled run marks nothing stale (partial batches stay: upserts are idempotent). One import or
// re-classification at a time (LOCK_IMPORT, 409). Layer S1: config values are injected (no same-layer import).
import { createHash } from "node:crypto";
import { classifyRecord, stateCode } from "../../domain/catalogue/index.js";
import type { NormalisedRecord, OperationReport, OperationStep, SourceId } from "../../domain/model/index.js";
import { ServiceError } from "../../domain/model/index.js";
import {
  extractUrl,
  OSM_IMPORT_REFERENCE,
  osmImportEstimateSeconds,
  usStateRegionPath,
  validateRegionPath,
} from "../../domain/osm/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { redactAndTruncate } from "../../domain/redact/index.js";
import type { Clock } from "../../ports/clock.js";
import type { Logger } from "../../ports/logger.js";
import type {
  Artifact,
  CachedFile,
  DatasetAdapter,
  DownloadContext,
  Downloader,
  DownloadFailure,
  HeadInfo,
  PbfFailure,
  PbfImporter,
  RecordPatch,
  TabularFailure,
} from "../../ports/sources.js";
import type { ImportRunRow, Store, StoredRecord, UnitOfWork } from "../../ports/store.js";
import {
  LOCK_IMPORT,
  type OperationContext,
  type OperationManager,
  type OperationResult,
} from "../operations/index.js";
import { RunFinaliser } from "../operations/run-finaliser.js";

export const UPSERT_BATCH = 10_000;
export const NOT_A_DATASET_MESSAGE = "Not an importable dataset";
export const PICK_STATE_MESSAGE = "Pick at least one US state";
export const UP_TO_DATE_MESSAGE = "Up to date";
export const UP_TO_DATE_UNCHANGED_MESSAGE = "Up to date (content unchanged)";

export interface DatasetsConfig {
  maxDownloadBytes: number;
  keepDownloads: boolean;
}

export interface DatasetsDeps {
  store: Store;
  clock: Clock;
  ops: OperationManager;
  downloader: Downloader;
  adapters: ReadonlyMap<SourceId, DatasetAdapter>;
  config: () => DatasetsConfig;
  /**
   * MS20: the OSM offline extract (spec-R220…R225): the importer, the extract base URL (`osm.extract.baseUrl`, hot)
   * and the class-2 Downloader for that base (allow-list exactly its host).
   */
  osm?: { importer: PbfImporter; baseUrl: () => string; downloader: (baseUrl: string) => Downloader };
  /** MS19: one Downloader per adapter (its host allow-list and cache directory); default `downloader`. */
  downloaderFor?: (adapter: DatasetAdapter) => Downloader;
  redactor?: Redactor;
  logger?: Logger;
}

export interface ImportRequest {
  states: string[];
  /** Confirms a download above `datasets.maxDownloadBytes` (spec-R236, R189). */
  confirm?: boolean;
}

export interface StateImportResult {
  state: string;
  runId: number;
  status: "succeeded" | "failed" | "cancelled" | "needs_confirmation";
  rowsIn: number;
  rowsUpserted: number;
  rowsRejected: number;
  rowsStale: number;
  errorKind?: string;
  message?: string;
}

export interface ImportValue {
  sourceId: SourceId;
  runs: StateImportResult[];
}

export type RemoveResult =
  | { kind: "needs_confirmation"; message: string }
  | { kind: "removed"; removed: number; keptLinked: number };

/** Typed failure inside one state's run. */
class RunFailure extends Error {
  constructor(
    readonly errorKind: string,
    message: string,
    readonly status: "failed" | "cancelled" | "needs_confirmation" = "failed",
  ) {
    super(message);
  }
}

function causeOf(e: unknown): DownloadFailure | TabularFailure | PbfFailure | null {
  const c = (e as Error | undefined)?.cause as { kind?: unknown; message?: unknown } | undefined;
  return c && typeof c.kind === "string" && typeof c.message === "string"
    ? (c as DownloadFailure | TabularFailure | PbfFailure)
    : null;
}

const baseName = (url: string) => decodeURIComponent(new URL(url).pathname.split("/").pop() ?? url);

/** HTTP date → YYYY-MM-DD (vintage fallback when the publisher names no edition). */
function dateOf(httpDate: string | undefined): string | null {
  if (!httpDate) return null;
  const t = Date.parse(httpDate);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

function toNormalised(r: StoredRecord): NormalisedRecord {
  const { id: _i, importRunId: _r, geoPrecision: _g, firstSeenAt: _f, lastSeenAt: _l, staleSince: _s, ...rest } = r;
  return rest;
}

export function applyPatch(r: NormalisedRecord, p: RecordPatch): NormalisedRecord {
  const out: NormalisedRecord = { ...r, ...(p.set ?? {}) };
  for (const [k, v] of Object.entries(p.fill ?? {}) as [keyof NonNullable<RecordPatch["fill"]>, string][]) {
    if (v && !out[k]) out[k] = v;
  }
  return out;
}

export class DatasetsService {
  constructor(protected readonly deps: DatasetsDeps) {}

  /** The importable sources (spec-R234). */
  sourceIds(): SourceId[] {
    return [...this.deps.adapters.keys()];
  }

  adapter(sourceId: string): DatasetAdapter {
    const a = this.deps.adapters.get(sourceId as SourceId);
    if (!a)
      throw new ServiceError("validation", NOT_A_DATASET_MESSAGE, {
        fields: [{ path: "source", message: NOT_A_DATASET_MESSAGE }],
      });
    return a;
  }

  static states(input: readonly string[] | undefined): string[] {
    const out: string[] = [];
    for (const s of input ?? []) {
      const c = stateCode(s);
      if (!c)
        throw new ServiceError("validation", `Unknown US state ${s}`, {
          fields: [{ path: "states", message: "Unknown US state" }],
        });
      if (!out.includes(c)) out.push(c);
    }
    if (out.length === 0)
      throw new ServiceError("validation", PICK_STATE_MESSAGE, {
        fields: [{ path: "states", message: PICK_STATE_MESSAGE }],
      });
    return out;
  }

  /** Import / update a dataset for US states as a `dataset_import` operation (2 h, spec-R258); 409 while busy. */
  importDataset(
    sourceId: string,
    req: ImportRequest,
  ): { operationId: string; done: Promise<OperationResult<ImportValue>> } {
    const adapter = this.adapter(sourceId);
    const states = DatasetsService.states(req.states);
    return this.deps.ops.start("dataset_import", (ctx) => this.#run(ctx, adapter, states, req.confirm === true), {
      locks: [LOCK_IMPORT],
    });
  }

  // ---------------------------------------------------------------- OSM offline extract (spec-R220…R225, MS20)

  #osm(): NonNullable<DatasetsDeps["osm"]> {
    if (!this.deps.osm) throw new ServiceError("internal", "The OSM extract importer is not configured");
    return this.deps.osm;
  }

  /** A region path or a US state code / name → the Geofabrik path; whole countries / continents → 422 "Choose a state". */
  static regionPath(input: string): string {
    const code = stateCode(input);
    const viaState = code ? usStateRegionPath(code) : null;
    if (viaState) return viaState;
    const v = validateRegionPath(input);
    if (!v.ok) throw new ServiceError("validation", v.error, { fields: [{ path: "region", message: v.error }] });
    return v.path;
  }

  /**
   * What an import of `region` will download (spec-R224): URL, size from HEAD, the measured reference and a
   * size-proportional time labelled *estimate*, and whether the size needs confirmation (above `maxDownloadBytes`).
   */
  async planOsmRegion(
    region: string,
    signal: AbortSignal,
  ): Promise<{
    region: string;
    url: string;
    bytes: number | null;
    reference: typeof OSM_IMPORT_REFERENCE;
    estimate: { seconds: number; label: "estimate" } | null;
    needsConfirmation: boolean;
  }> {
    const osm = this.#osm();
    const path = DatasetsService.regionPath(region);
    const base = osm.baseUrl();
    const url = extractUrl(base, path);
    const head = await osm.downloader(base).head(url, signal);
    const bytes = head.contentLength ?? null;
    return {
      region: path,
      url,
      bytes,
      reference: OSM_IMPORT_REFERENCE,
      estimate: bytes !== null ? { seconds: osmImportEstimateSeconds(bytes), label: "estimate" } : null,
      needsConfirmation: bytes !== null && bytes > this.deps.config().maxDownloadBytes,
    };
  }

  /** Import / update one OSM region (SM7) as a `dataset_import` operation under the import lock (409 while busy). */
  importOsmRegion(
    region: string,
    opts: { confirm?: boolean } = {},
  ): { operationId: string; done: Promise<OperationResult<ImportValue>> } {
    this.#osm();
    const path = DatasetsService.regionPath(region);
    return this.deps.ops.start(
      "dataset_import",
      async (ctx) => {
        const warnings: string[] = [];
        const files = new Map<string, CachedFile & { lastModified?: string }>();
        let r: StateImportResult;
        try {
          r = await this.#osmRun(ctx, path, opts.confirm === true, files, warnings);
        } finally {
          // a cancelled body may finish after a new import started on the same cache path: it never deletes files
          if (!this.deps.config().keepDownloads && !ctx.signal.aborted) {
            for (const f of files.values())
              await this.#osm()
                .downloader(this.#osm().baseUrl())
                .discard?.(f.path)
                .catch(() => undefined);
          }
        }
        const step: OperationStep = {
          step: `osm_extract ${path}`,
          outcome: r.status === "succeeded" ? "ok" : r.status === "cancelled" ? "cancelled" : "error",
          message:
            r.status === "succeeded"
              ? r.errorKind === "up_to_date"
                ? (r.message ?? UP_TO_DATE_MESSAGE)
                : `${r.rowsUpserted} records, ${r.rowsStale} marked stale`
              : (r.message ?? r.status),
        };
        const report: OperationReport = {
          status: r.status,
          counts: {
            rowsIn: r.rowsIn,
            rowsUpserted: r.rowsUpserted,
            rowsRejected: r.rowsRejected,
            rowsStale: r.rowsStale,
          },
          steps: [step],
          warnings,
        };
        if (r.status === "failed" || r.status === "cancelled") {
          report.error = {
            // the run row keeps the SM7 kind (`unsupported_pbf`, …); the report uses the operation error kinds
            kind:
              r.status === "cancelled"
                ? "cancelled"
                : r.errorKind === "unsupported_pbf" || r.errorKind === "schema_drift"
                  ? "schema_drift"
                  : r.errorKind === "internal"
                    ? "internal"
                    : "network",
            message: r.message ?? r.status,
          };
        }
        return { report, value: { sourceId: "osm_extract", runs: [r] } };
      },
      { locks: [LOCK_IMPORT] },
    );
  }

  async #osmRun(
    ctx: OperationContext,
    region: string,
    confirm: boolean,
    files: Map<string, CachedFile & { lastModified?: string }>,
    warnings: string[],
  ): Promise<StateImportResult> {
    const { store, clock } = this.deps;
    const osm = this.#osm();
    const signal = ctx.signal;
    const dctx: DownloadContext = { operationId: ctx.id, operationKind: "dataset_import" };
    const base = osm.baseUrl();
    const downloader = osm.downloader(base);
    const art: Artifact = { url: extractUrl(base, region), kind: "pbf", role: "records" };
    const scope = { region };
    const last = this.#lastForUpToDate("osm_extract", scope);
    const heads = new Map<string, HeadInfo>();
    const empty = { rowsIn: 0, rowsUpserted: 0, rowsRejected: 0, rowsStale: 0 };
    try {
      heads.set(art.url, await downloader.head(art.url, signal, dctx));
    } catch (e) {
      const f = signal.aborted
        ? { status: "cancelled" as const, errorKind: "cancelled", message: "Cancelled" }
        : this.#failure(e);
      return {
        state: region,
        runId: last?.id ?? -1,
        status: f.status,
        ...empty,
        errorKind: f.errorKind,
        message: f.message,
      };
    }
    const v = validatorsOf([art], heads);
    if (
      last &&
      v.complete &&
      last.url === art.url &&
      last.etag === v.etag &&
      last.lastModified === v.lastModified &&
      (v.contentLength === null || last.bytes === v.contentLength)
    ) {
      return {
        state: region,
        runId: last.id,
        status: "succeeded",
        ...empty,
        errorKind: "up_to_date",
        message: UP_TO_DATE_MESSAGE,
      };
    }
    const runId = store.repos.importRuns.start({
      operationId: ctx.id,
      sourceId: "osm_extract",
      kind: "download",
      scope,
      requestHash: null,
      url: art.url,
      fileName: baseName(art.url),
      bytes: null,
      sha256: null,
      etag: v.etag,
      lastModified: v.lastModified,
      vintage: null,
      dataTimestamp: null,
      mapping: null,
      expiresAt: null,
    });
    const res: StateImportResult = { state: region, runId, status: "succeeded", ...empty };
    const run = new RunFinaliser();
    const finish = (status: "failed" | "cancelled", errorKind: string, message: string) =>
      run.now(() =>
        store.repos.importRuns.finish(
          runId,
          { status, errorKind, errorMessage: message, rowsIn: res.rowsIn, rowsUpserted: res.rowsUpserted },
          clock.nowIso(),
        ),
      );
    const onAbort = () => finish("cancelled", "cancelled", "Cancelled");
    signal.addEventListener("abort", onAbort, { once: true });
    const seenAt = clock.nowIso();
    try {
      const file = await this.#download(art, confirm, files, signal, heads, downloader, dctx, warnings);
      // the run is final only once this transaction has committed (review A02 F2)
      const commit = (build: (tx: UnitOfWork) => Parameters<typeof store.repos.importRuns.finish>[1]) => {
        try {
          store.transaction((tx) => {
            const fields = build(tx);
            const wrote = run.inTransaction(() => tx.importRuns.finish(runId, fields, clock.nowIso()));
            if (!wrote) throw new RunFailure("cancelled", "Cancelled", "cancelled");
          }, signal);
          run.committed();
        } catch (e) {
          run.rolledBack();
          throw e;
        }
      };
      if (last?.vintage && last.sha256 === file.sha256) {
        commit(() => ({
          status: "succeeded",
          errorKind: "up_to_date",
          errorMessage: UP_TO_DATE_UNCHANGED_MESSAGE,
          rowsIn: 0,
          rowsUpserted: 0,
          rowsStale: 0,
          vintage: last.vintage,
          dataTimestamp: last.dataTimestamp,
          bytes: file.bytes,
          sha256: file.sha256,
        }));
        res.errorKind = "up_to_date";
        res.message = UP_TO_DATE_UNCHANGED_MESSAGE;
        return res;
      }
      const out = await osm.importer.run(
        file.path,
        {
          write: async (batch) => {
            // run membership too (A04 F8): a later removal of an overlapping region keeps what this region contains
            store.transaction(
              (tx) => tx.records.linkRunRecords(runId, tx.records.upsertBatch(runId, batch, seenAt)),
              signal,
            );
            res.rowsIn += batch.length;
            res.rowsUpserted += batch.length;
            ctx.progress("rows", { region, upserted: res.rowsUpserted });
          },
          progress: (p) => ctx.progress("parsing", { region, pass: p.pass, elements: p.elements }),
        },
        signal,
      );
      ctx.progress("classifying", { region });
      // vintage: the PBF header timestamp, else HTTP Last-Modified, else the import date (spec-R223)
      const vintage = out.header.replicationTimestamp ?? dateOf(file.lastModified) ?? clock.nowIso().slice(0, 10);
      commit((tx) => {
        const maps = tx.catalogue.listMappings({ sourceId: "osm_extract" });
        const rows: { recordId: number; orgTypeId: string }[] = [];
        for (const r of tx.records.classificationInputs("osm_extract")) {
          for (const t of classifyRecord("osm_extract", r.codes, r.name, maps))
            rows.push({ recordId: r.id, orgTypeId: t });
        }
        tx.records.replaceClassification("osm_extract", rows);
        // stale marking only after success, in the same transaction (spec-R223, R239)
        res.rowsStale = tx.records.markStaleNotInRun("osm_extract", scope, runId, clock.nowIso());
        tx.records.pruneRegionRunRecords("osm_extract", region, runId);
        return {
          status: "succeeded",
          rowsIn: res.rowsIn,
          rowsUpserted: res.rowsUpserted,
          rowsRejected: 0,
          rowsStale: res.rowsStale,
          vintage,
          dataTimestamp: out.header.replicationTimestamp ?? null,
          bytes: file.bytes,
          sha256: file.sha256,
        };
      });
      return res;
    } catch (e) {
      const f = signal.aborted
        ? { status: "cancelled" as const, errorKind: "cancelled", message: "Cancelled" }
        : this.#failure(e);
      res.rowsStale = 0;
      finish(f.status === "cancelled" ? "cancelled" : "failed", f.errorKind, f.message);
      res.status = f.status;
      res.errorKind = f.errorKind;
      res.message = f.message;
      return res;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Import history, newest first (runs are kept; only CSV undo deletes a run, spec-R239). */
  /** Scopes with a succeeded import — the targets of "update" (states of a dataset, regions of the OSM extract). */
  importedScopes(sourceId: string): { states: string[]; regions: string[] } {
    const states = new Set<string>();
    const regions = new Set<string>();
    for (const r of this.deps.store.repos.importRuns.list({ sourceId, limit: 500 })) {
      if (r.status !== "succeeded") continue;
      if (typeof r.scope.state === "string") states.add(r.scope.state);
      if (typeof r.scope.region === "string") regions.add(r.scope.region);
    }
    return { states: [...states].sort(), regions: [...regions].sort() };
  }

  history(filter: { sourceId?: string; limit?: number; beforeId?: number } = {}): ImportRunRow[] {
    const f: { sourceId?: string; limit: number; beforeId?: number } = {
      limit: Math.min(Math.max(filter.limit ?? 50, 1), 500),
    };
    if (filter.sourceId) f.sourceId = filter.sourceId;
    if (filter.beforeId !== undefined) f.beforeId = filter.beforeId;
    return this.deps.store.repos.importRuns.list(f);
  }

  /**
   * Removal of a dataset scope or an OSM region (spec-R239, review F21): records no prospect links are deleted, linked
   * ones are marked stale (kept, excluded from discovery); import runs stay as history. Needs confirmation (R189).
   */
  remove(
    sourceId: string,
    scope: { states?: string[]; region?: string },
    opts: { confirm?: boolean } = {},
  ): RemoveResult {
    const isOsm = sourceId === "osm_extract";
    if (!isOsm) this.adapter(sourceId);
    if (isOsm && !scope.region)
      throw new ServiceError("validation", "Give the region to remove", {
        fields: [{ path: "region", message: "Required" }],
      });
    const states = isOsm ? [] : DatasetsService.states(scope.states);
    const what = isOsm ? `region ${scope.region}` : states.join(", ");
    if (opts.confirm !== true) {
      return {
        kind: "needs_confirmation",
        message: `Remove the ${sourceId} records for ${what}? Records linked to prospects are kept and marked stale.`,
      };
    }
    if (this.deps.ops.isLocked(LOCK_IMPORT)) {
      throw new ServiceError("operation_busy", "An import or re-classification is running — try again when it ends");
    }
    const at = this.deps.clock.nowIso();
    return this.deps.store.transaction((tx) => {
      const out = { kind: "removed" as const, removed: 0, keptLinked: 0 };
      const scopes = isOsm ? [{ region: scope.region as string }] : states.map((state) => ({ state }));
      for (const sc of scopes) {
        const r = tx.records.removeScope(sourceId as SourceId, sc, at);
        out.removed += r.removed;
        out.keptLinked += r.keptLinked;
      }
      return out;
    });
  }

  /**
   * The last succeeded run of a scope as the baseline of the up-to-date checks (spec-R235) — null once the scope has
   * no live records (removed with `datasets remove` / `osm remove`): unchanged files must then be imported again, not
   * answered "Up to date" over an empty scope (live smoke 2026-10-06).
   */
  #lastForUpToDate(sourceId: SourceId, scope: { state?: string; region?: string }) {
    const { store } = this.deps;
    if (store.repos.records.countLive(sourceId, scope) === 0) return null;
    return store.repos.importRuns.lastSucceeded(sourceId, scope);
  }

  async #run(
    ctx: OperationContext,
    adapter: DatasetAdapter,
    states: string[],
    confirm: boolean,
  ): Promise<OperationResult<ImportValue>> {
    const files = new Map<string, CachedFile & { lastModified?: string }>();
    const steps: OperationStep[] = [];
    const warnings: string[] = [];
    const runs: StateImportResult[] = [];
    try {
      for (const st of states) {
        const r = await this.#state(ctx, adapter, st, confirm, files, warnings);
        runs.push(r);
        steps.push({
          step: `${adapter.id} ${st}`,
          outcome: r.status === "succeeded" ? "ok" : r.status === "cancelled" ? "cancelled" : "error",
          message:
            r.status === "succeeded" && r.errorKind === "up_to_date"
              ? (r.message ?? UP_TO_DATE_MESSAGE)
              : r.status === "succeeded"
                ? `${r.rowsUpserted} records, ${r.rowsStale} marked stale${r.rowsRejected ? `, ${r.rowsRejected} skipped` : ""}`
                : (r.message ?? r.status),
        });
        if (r.status !== "succeeded") break;
      }
    } finally {
      // a cancelled body may finish after a new import started on the same cache path: it never deletes files
      if (!this.deps.config().keepDownloads && !ctx.signal.aborted) {
        for (const f of files.values())
          await this.#downloader(adapter)
            .discard?.(f.path)
            .catch(() => undefined);
      }
    }
    const last = runs.at(-1);
    const status: OperationReport["status"] = !last || last.status === "succeeded" ? "succeeded" : last.status;
    const counts: Record<string, number> = { rowsIn: 0, rowsUpserted: 0, rowsRejected: 0, rowsStale: 0 };
    for (const r of runs) {
      counts.rowsIn = (counts.rowsIn ?? 0) + r.rowsIn;
      counts.rowsUpserted = (counts.rowsUpserted ?? 0) + r.rowsUpserted;
      counts.rowsRejected = (counts.rowsRejected ?? 0) + r.rowsRejected;
      counts.rowsStale = (counts.rowsStale ?? 0) + r.rowsStale;
    }
    const report: OperationReport = { status, counts, steps, warnings };
    if (last && last.status !== "succeeded" && last.status !== "needs_confirmation") {
      const kind =
        last.status === "cancelled"
          ? "cancelled"
          : last.errorKind === "schema_drift" || last.errorKind === "internal"
            ? last.errorKind
            : "network";
      report.error = { kind, message: last.message ?? last.status };
    }
    return { report, value: { sourceId: adapter.id, runs } };
  }

  async #state(
    ctx: OperationContext,
    adapter: DatasetAdapter,
    st: string,
    confirm: boolean,
    files: Map<string, CachedFile & { lastModified?: string }>,
    warnings: string[],
  ): Promise<StateImportResult> {
    const { store, clock } = this.deps;
    const sourceId = adapter.id;
    const signal = ctx.signal;
    const dctx: DownloadContext = { operationId: ctx.id, operationKind: "dataset_import" };
    const downloader = this.#downloader(adapter);
    const artifacts = await adapter.resolve({ states: [st] }, signal, dctx);
    for (const a of artifacts) if (a.warning && !warnings.includes(a.warning)) warnings.push(a.warning);
    const recordArts = artifacts.filter((a) => (a.role ?? "records") === "records");
    const joinArts = artifacts.filter((a) => a.role === "join");
    const first = recordArts[0];
    if (!first) throw new ServiceError("internal", `${sourceId}: no artefact to import`);
    const rest = first.kind === "rest";

    // ---- HEAD every artefact (spec-R235): validators + announced sizes. REST queries have no HEAD (always imported).
    const heads = new Map<string, HeadInfo>();
    const scope = { state: st };
    const last = this.#lastForUpToDate(sourceId, scope);
    if (!rest) {
      try {
        for (const a of artifacts) {
          try {
            heads.set(a.url, await downloader.head(a.url, signal, dctx));
          } catch (e) {
            // a soft join that cannot even be HEAD-ed is skipped later with its own warning
            if ((a.role ?? "records") === "records" || a.required) throw e;
          }
        }
      } catch (e) {
        const f = signal.aborted
          ? { status: "cancelled" as const, errorKind: "cancelled", message: "Cancelled" }
          : this.#failure(e);
        return {
          state: st,
          runId: last?.id ?? -1,
          status: f.status,
          rowsIn: 0,
          rowsUpserted: 0,
          rowsRejected: 0,
          rowsStale: 0,
          errorKind: f.errorKind,
          message: f.message,
        };
      }
      const v = validatorsOf(artifacts, heads);
      if (
        last &&
        v.complete &&
        last.url === first.url &&
        last.etag === v.etag &&
        last.lastModified === v.lastModified &&
        (v.contentLength === null || last.bytes === v.contentLength)
      ) {
        // Up to date by the validators the servers sent: no download, no run (spec-R235, T-DS-02 / T-DS-16 b)
        return {
          state: st,
          runId: last.id,
          status: "succeeded",
          rowsIn: 0,
          rowsUpserted: 0,
          rowsRejected: 0,
          rowsStale: 0,
          errorKind: "up_to_date",
          message: UP_TO_DATE_MESSAGE,
        };
      }
    }
    const v = validatorsOf(artifacts, heads);
    const runId = store.repos.importRuns.start({
      operationId: ctx.id,
      sourceId,
      kind: rest ? "rest" : "download",
      scope,
      requestHash: null,
      url: first.url,
      fileName: baseName(first.url),
      bytes: null,
      sha256: null,
      etag: v.etag,
      lastModified: v.lastModified,
      vintage: null,
      dataTimestamp: null,
      mapping: null,
      expiresAt: null,
    });
    const res: StateImportResult = {
      state: st,
      runId,
      status: "succeeded",
      rowsIn: 0,
      rowsUpserted: 0,
      rowsRejected: 0,
      rowsStale: 0,
    };
    const run = new RunFinaliser();
    const finish = (status: "failed" | "cancelled", errorKind: string, message: string) =>
      run.now(() =>
        store.repos.importRuns.finish(
          runId,
          {
            status,
            errorKind,
            errorMessage: message,
            rowsIn: res.rowsIn,
            rowsUpserted: res.rowsUpserted,
            rowsRejected: res.rowsRejected,
          },
          clock.nowIso(),
        ),
      );
    // an abort finalises at once (a hung adapter cannot leave the run `running`); later writes are fenced
    const onAbort = () => finish("cancelled", "cancelled", "Cancelled");
    signal.addEventListener("abort", onAbort, { once: true });
    const seenAt = clock.nowIso();
    const keys = new Set<string>();
    let vintage: string | null = null;
    const extraVintages: string[] = [];
    let bytes = 0;
    try {
      // ---- download every artefact first (records: hard; joins: soft unless required), then the SHA-256 check
      const recordFiles: (CachedFile & { lastModified?: string })[] = [];
      for (const a of recordArts)
        recordFiles.push(await this.#download(a, confirm, files, signal, heads, downloader, dctx, warnings));
      const joinFiles = new Map<Artifact, CachedFile & { lastModified?: string }>();
      for (const a of joinArts) {
        if (!adapter.join) break;
        try {
          joinFiles.set(a, await this.#download(a, confirm, files, signal, heads, downloader, dctx, warnings));
        } catch (e) {
          if (signal.aborted || a.required) throw e;
          const f = this.#failure(e);
          if (f.status === "cancelled") throw e;
          if (f.status === "needs_confirmation") throw e;
          const msg = `${baseName(a.url)}: join skipped (${f.message}); the base records are usable`;
          warnings.push(msg);
          this.deps.logger?.warn("datasets.join_failed", { sourceId, state: st, message: f.message });
        }
      }
      for (const f of [...recordFiles, ...joinFiles.values()]) bytes += f.bytes;
      const digest = compositeSha(
        artifacts.map((a) =>
          (a.role ?? "records") === "records" ? (files.get(a.url)?.sha256 ?? null) : (joinFiles.get(a)?.sha256 ?? null),
        ),
      );
      if (!rest && last && last.sha256 === digest && last.vintage) {
        // Up to date (content unchanged): not parsed, nothing marked stale (spec-R235, T-DS-16 c/d)
        try {
          store.transaction((tx) => {
            run.inTransaction(() =>
              tx.importRuns.finish(
                runId,
                {
                  status: "succeeded",
                  errorKind: "up_to_date",
                  errorMessage: UP_TO_DATE_UNCHANGED_MESSAGE,
                  rowsIn: 0,
                  rowsUpserted: 0,
                  rowsRejected: 0,
                  rowsStale: 0,
                  vintage: last.vintage,
                  bytes,
                  sha256: digest,
                },
                clock.nowIso(),
              ),
            );
          }, signal);
          run.committed();
        } catch (e) {
          run.rolledBack();
          throw e;
        }
        res.errorKind = "up_to_date";
        res.message = UP_TO_DATE_UNCHANGED_MESSAGE;
        return res;
      }
      for (const [i, a] of recordArts.entries()) {
        const file = recordFiles[i] as CachedFile & { lastModified?: string };
        vintage ??= a.vintage ?? null;
        vintage ??= dateOf(file.lastModified);
        let batch: NormalisedRecord[] = [];
        const flush = () => {
          if (batch.length === 0) return;
          const b = batch;
          batch = [];
          store.transaction((tx) => tx.records.upsertBatch(runId, b, seenAt), signal);
          res.rowsUpserted += b.length;
          ctx.progress("rows", { state: st, upserted: res.rowsUpserted });
        };
        for await (const row of adapter.rows(a, file.path, signal, dctx)) {
          // national file: rows of other states / territories are out of scope (raw code first, then the record's)
          if (adapter.rowState && adapter.rowState(row, a) !== st) continue;
          const rec = adapter.normalise(row, a);
          if (rec && rec.state !== undefined && rec.state !== st) continue;
          res.rowsIn++;
          if (!rec) {
            res.rowsRejected++;
            continue;
          }
          if (keys.has(rec.sourceKey)) continue;
          keys.add(rec.sourceKey);
          const v = rec.extra?.vintage;
          if (typeof v === "string") extraVintages.push(v);
          batch.push(rec);
          if (batch.length >= UPSERT_BATCH) flush();
        }
        flush();
      }
      for (const [a, file] of joinFiles) {
        if (!adapter.join) break;
        try {
          const patches: RecordPatch[] = [];
          for await (const p of adapter.join({ artifact: a, path: file.path }, keys, signal)) patches.push(p);
          for (let i = 0; i < patches.length; i += UPSERT_BATCH) {
            const chunk = patches.slice(i, i + UPSERT_BATCH);
            store.transaction((tx) => {
              const merged: NormalisedRecord[] = [];
              for (const p of chunk) {
                const cur = tx.records.findByKey(sourceId, p.sourceKey);
                if (cur) merged.push(applyPatch(toNormalised(cur), p));
              }
              tx.records.upsertBatch(runId, merged, seenAt);
            }, signal);
          }
          ctx.progress("joined", { state: st, file: baseName(a.url), patched: patches.length });
        } catch (e) {
          if (signal.aborted || a.required) throw e;
          const f = this.#failure(e);
          if (f.status === "cancelled") throw e;
          const msg = `${baseName(a.url)}: join skipped (${f.message}); the base records are usable`;
          warnings.push(msg);
          this.deps.logger?.warn("datasets.join_failed", { sourceId, state: st, message: f.message });
        }
      }
      ctx.progress("classifying", { state: st });
      const finalVintage = vintage ?? extraVintages.sort().at(-1) ?? clock.nowIso().slice(0, 10);
      try {
        store.transaction((tx) => {
          const maps = tx.catalogue.listMappings({ sourceId });
          const rows: { recordId: number; orgTypeId: string }[] = [];
          for (const r of tx.records.classificationInputs(sourceId)) {
            for (const t of classifyRecord(sourceId, r.codes, r.name, maps))
              rows.push({ recordId: r.id, orgTypeId: t });
          }
          tx.records.replaceClassification(sourceId, rows);
          // stale marking only after success (spec-R239), committed together with the run's success
          res.rowsStale = tx.records.markStaleNotInRun(sourceId, { state: st }, runId, clock.nowIso());
          // the run counts as finalised only once this transaction has committed (review A02 F2)
          const wrote = run.inTransaction(() =>
            tx.importRuns.finish(
              runId,
              {
                status: "succeeded",
                rowsIn: res.rowsIn,
                rowsUpserted: res.rowsUpserted,
                rowsRejected: res.rowsRejected,
                rowsStale: res.rowsStale,
                vintage: finalVintage,
                bytes,
                sha256: rest ? null : digest,
              },
              clock.nowIso(),
            ),
          );
          if (!wrote) throw new RunFailure("cancelled", "Cancelled", "cancelled");
        }, signal);
        run.committed();
      } catch (e) {
        run.rolledBack();
        throw e;
      }
      return res;
    } catch (e) {
      const f = signal.aborted
        ? { status: "cancelled" as const, errorKind: "cancelled", message: "Cancelled" }
        : this.#failure(e);
      // the stale count of a rolled-back transaction never applied
      res.rowsStale = 0;
      finish(f.status === "cancelled" ? "cancelled" : "failed", f.errorKind, f.message);
      res.status = f.status;
      res.errorKind = f.errorKind;
      res.message = f.message;
      return res;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  #downloader(adapter: DatasetAdapter): Downloader {
    return this.deps.downloaderFor?.(adapter) ?? this.deps.downloader;
  }

  #failure(e: unknown): { status: StateImportResult["status"]; errorKind: string; message: string } {
    if (e instanceof RunFailure) return { status: e.status, errorKind: e.errorKind, message: e.message };
    const clean = (m: string) => (this.deps.redactor ? redactAndTruncate(this.deps.redactor, m) : m);
    const c = causeOf(e);
    if (c) {
      switch (c.kind) {
        case "needs_confirmation":
          return { status: "needs_confirmation", errorKind: "too_large_unconfirmed", message: clean(c.message) };
        case "cancelled":
          return { status: "cancelled", errorKind: "cancelled", message: "Cancelled" };
        case "schema_drift":
        case "unsupported":
          return { status: "failed", errorKind: "schema_drift", message: clean(c.message) };
        case "unsupported_pbf":
          return { status: "failed", errorKind: "unsupported_pbf", message: clean(c.message) };
        case "checksum_mismatch":
          return { status: "failed", errorKind: "checksum_mismatch", message: clean(c.message) };
        default:
          return { status: "failed", errorKind: "network", message: clean(c.message) };
      }
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { status: "failed", errorKind: "internal", message: clean(msg) };
  }

  /**
   * Download after the HEAD (spec-R236): an announced size above `maxDownloadBytes` needs confirmation before any GET;
   * an unannounced size is capped while streaming (the Downloader answers `needs_confirmation`); a confirmed retry
   * uses 10 × the cap. One download per URL per operation.
   */
  async #download(
    a: Artifact,
    confirm: boolean,
    files: Map<string, CachedFile & { lastModified?: string }>,
    signal: AbortSignal,
    heads: ReadonlyMap<string, HeadInfo>,
    downloader: Downloader,
    ctx: DownloadContext,
    warnings: string[],
  ): Promise<CachedFile & { lastModified?: string }> {
    const hit = files.get(a.url);
    if (hit) return hit;
    const max = this.deps.config().maxDownloadBytes;
    const head = heads.get(a.url);
    const announced = head?.contentLength;
    if (announced !== undefined && announced > max && !confirm) {
      throw new RunFailure(
        "too_large_unconfirmed",
        `${baseName(a.url)} is ${announced} bytes, above the ${max}-byte limit — confirm to download`,
        "needs_confirmation",
      );
    }
    const cap = confirm ? Math.max(10 * max, announced ?? 0) : max;
    const validator: { etag?: string; lastModified?: string } = {};
    if (head?.etag) validator.etag = head.etag;
    if (head?.lastModified) validator.lastModified = head.lastModified;
    const got = await downloader.fetchToCache(a.url, { maxBytes: cap, signal, validator, ctx });
    for (const w of got.warnings ?? []) {
      const msg = `${baseName(a.url)}: ${w}`;
      if (!warnings.includes(msg)) warnings.push(msg);
    }
    const out: CachedFile & { lastModified?: string } = { ...got };
    if (head?.lastModified) out.lastModified = head.lastModified;
    files.set(a.url, out);
    return out;
  }
}

/**
 * The validators of a run's artefacts in resolve order (spec-R235): one artefact → its values as sent; several → a
 * JSON array per field (null where absent). `complete` = every artefact sent at least one of ETag / Last-Modified
 * (otherwise nothing can be called up to date by validators); `contentLength` = the sum when every artefact sent one.
 */
export function validatorsOf(
  artifacts: readonly Artifact[],
  heads: ReadonlyMap<string, HeadInfo>,
): { etag: string | null; lastModified: string | null; contentLength: number | null; complete: boolean } {
  const hs = artifacts.map((a) => heads.get(a.url));
  const enc = (vals: (string | null)[]): string | null =>
    vals.length === 1 ? (vals[0] ?? null) : vals.every((x) => x === null) ? null : JSON.stringify(vals);
  const lens = hs.map((h) => h?.contentLength);
  return {
    etag: enc(hs.map((h) => h?.etag ?? null)),
    lastModified: enc(hs.map((h) => h?.lastModified ?? null)),
    contentLength: lens.every((n) => typeof n === "number") ? (lens as number[]).reduce((x, y) => x + y, 0) : null,
    complete:
      hs.length > 0 && hs.every((h) => h !== undefined && (h.etag !== undefined || h.lastModified !== undefined)),
  };
}

/** One artefact → its SHA-256; several → SHA-256 of their hex digests joined by newlines (null → "-"). */
export function compositeSha(shas: readonly (string | null)[]): string {
  if (shas.length === 1 && shas[0]) return shas[0];
  return createHash("sha256")
    .update(shas.map((x) => x ?? "-").join("\n"))
    .digest("hex");
}
