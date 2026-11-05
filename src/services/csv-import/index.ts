// spec-M49 services/csv-import (A01) — CSV import of user lists (spec §CSV import protocol, spec-R247…R251): preview
// (encoding / delimiter sniff, first 20 rows, mapping suggested from header synonyms + value sniffing or a saved
// mapping applied by header fingerprint), dedupe review (within the file by name + ZIP5; against active prospects by
// website host, then phone digits, then name + ZIP5), commit as a `csv_import` operation (records insert-only with
// keys `csv:<run>:row:<n>`, prospects with provenance `user_list`), undo of one import (review F03). The uploaded file
// is read through the `TabularReader` port (services never touch the file system). Layer S3.
import {
  CSV_MAX_BYTES,
  CSV_MAX_ROWS,
  CSV_PREVIEW_ROWS,
  CSV_SNIFF_BYTES,
  CSV_TARGETS,
  type CsvMapping,
  type CsvTarget,
  dedupeWithinFile,
  FILE_TOO_LARGE_MESSAGE,
  headerFingerprint,
  MAP_NAME_MESSAGE,
  mapTypeValue,
  normaliseHeader,
  rowToRecord,
  sniffDelimiter,
  suggestMapping,
} from "../../domain/csv-import/index.js";
import { isWebsiteKey, namesMatch, prospectDedupeKey, recordMergeKeys } from "../../domain/dedupe/index.js";
import type { CreatedVia, NormalisedRecord, OperationReport } from "../../domain/model/index.js";
import { CREATED_VIA, ServiceError } from "../../domain/model/index.js";
import type { Clock } from "../../ports/clock.js";
import type { Logger } from "../../ports/logger.js";
import type { TabularReader } from "../../ports/sources.js";
import type { Store, UnitOfWork } from "../../ports/store.js";
import type { CatalogueService } from "../catalogue/index.js";
import {
  LOCK_IMPORT,
  type OperationContext,
  type OperationManager,
  type OperationResult,
} from "../operations/index.js";
import { RunFinaliser } from "../operations/run-finaliser.js";
import { type GroupMember, insertGroup, mergeIntoExisting, precedenceOf } from "../sources/persist.js";

export type DuplicateDecision = "skip" | "merge" | "keep";
export const DUPLICATE_DECISIONS: readonly DuplicateDecision[] = ["skip", "merge", "keep"];
export const TOO_MANY_ROWS_MESSAGE = `File has more than ${CSV_MAX_ROWS} rows`;

/** target → header name (what the user confirms; saved by header fingerprint). */
export type HeaderMapping = Partial<Record<CsvTarget, string>>;

export interface CsvFile {
  /** Local path of the uploaded file (the shell streams uploads to `<data dir>/imports/`). */
  path: string;
  fileName: string;
  /**
   * The file's bytes, already read by the shell (D081, PR #2 second review Q2-2: MCP `csv_import` reads its file once
   * from a checked descriptor). When set, every read — the inspection, the preview, the dedupe review and the import —
   * parses these bytes and `path` is never opened.
   */
  content?: Uint8Array;
}

export interface CsvPreview {
  fileName: string;
  bytes: number;
  sha256: string;
  encoding: "utf-8" | "windows-1252";
  delimiter: string;
  headers: string[];
  rows: string[][];
  fingerprint: string;
  mapping: HeaderMapping;
  savedMapping: { id: number; name: string } | null;
  previousImport: { runId: number; date: string } | null;
}

export interface DbMatch {
  row: number;
  name: string;
  prospectId: number;
  by: "website" | "phone" | "name_zip";
}

export interface CommitRequest extends CsvFile {
  mapping: HeaderMapping;
  /** Value → type id for the type column (`Gym → fitness`); values not given go through the label step. */
  typeValues?: Record<string, string>;
  /** One type for the whole file when no type column is mapped. */
  fixedType?: string;
  /** Default decision for DB matches (CLI `--on-duplicate`, default `skip`). */
  onDuplicate?: DuplicateDecision;
  /** Per data-row decisions from the dedupe review. */
  decisions?: Record<number, DuplicateDecision>;
  saveMappingAs?: string;
  /** Confirms the import of a file whose SHA-256 equals an earlier, not-undone import. */
  confirmReimport?: boolean;
  /**
   * Which shell started the import (A05 review R4; default `app`). `agent` (MCP): the prospects and dataset contacts it
   * creates are `created_via = agent`, and a value it fills into an existing prospect has `field_sources[f] = agent`.
   */
  createdVia?: CreatedVia;
}

export interface CsvImportValue {
  runId: number;
  records: number;
  created: number[];
  merged: number[];
  kept: number;
  skipped: number;
  duplicatesInFile: number;
  rejected: number;
  duplicateKeys: number;
}

export type CommitStart =
  | { kind: "needs_confirmation"; message: string; previousRunId: number }
  | { kind: "started"; operationId: string; done: Promise<OperationResult<CsvImportValue>> };

export interface UndoResult {
  runId: number;
  removedRecords: number;
  removedProspects: number[];
  keptProspects: { id: number; name: string; reason: string }[];
}

export interface CsvImportDeps {
  store: Store;
  clock: Clock;
  ops: OperationManager;
  reader: TabularReader;
  catalogue: CatalogueService;
  logger?: Logger;
}

interface ParsedFile {
  bytes: number;
  sha256: string;
  encoding: "utf-8" | "windows-1252";
  delimiter: string;
}

interface Candidate {
  row: number;
  record: NormalisedRecord;
  typeValue: string | null;
  withinFileKey: string | null;
}

const reimportMessage = (date: string, runId: number) =>
  `This file was imported on ${date.slice(0, 10)} (run ${runId}) — confirm to import it again`;

export class CsvImportService {
  constructor(protected readonly deps: CsvImportDeps) {}

  async #inspect(file: CsvFile, signal: AbortSignal): Promise<ParsedFile> {
    const info = await this.deps.reader.inspect(
      file.content ?? file.path,
      { maxBytes: CSV_MAX_BYTES, headBytes: CSV_SNIFF_BYTES },
      signal,
    );
    if (info.tooLarge || info.sha256 === null) {
      throw new ServiceError("validation", FILE_TOO_LARGE_MESSAGE, {
        fields: [{ path: "file", message: FILE_TOO_LARGE_MESSAGE }],
      });
    }
    const encoding = info.utf8 ? "utf-8" : "windows-1252";
    const text = new TextDecoder(encoding).decode(info.head, { stream: true });
    return { bytes: info.bytes, sha256: info.sha256, encoding, delimiter: sniffDelimiter(text) };
  }

  async *#rows(file: CsvFile, p: ParsedFile, signal: AbortSignal): AsyncGenerator<string[]> {
    for await (const r of this.deps.reader.rows(
      file.content ?? file.path,
      {
        url: `file:///${encodeURIComponent(file.fileName)}`,
        kind: "csv",
        raw: true,
        delimiter: p.delimiter,
        encoding: p.encoding,
      },
      signal,
    )) {
      if (Array.isArray(r)) yield r;
    }
  }

  /** Upload preview (spec §CSV import steps 2–3): first 20 rows, suggested or saved mapping, re-import warning. */
  async preview(file: CsvFile, signal: AbortSignal = new AbortController().signal): Promise<CsvPreview> {
    const p = await this.#inspect(file, signal);
    let headers: string[] | null = null;
    const rows: string[][] = [];
    for await (const r of this.#rows(file, p, signal)) {
      if (headers === null) headers = r.map((h) => h.replace(/^\uFEFF/, "").trim());
      else rows.push(r);
      if (rows.length >= CSV_PREVIEW_ROWS) break;
    }
    headers ??= [];
    const fingerprint = await headerFingerprint(headers);
    const saved = this.deps.store.repos.csvMappings.get(fingerprint);
    const mapping = saved
      ? this.#applySaved(saved.mapping, headers)
      : toHeaderMapping(suggestMapping(headers, rows), headers);
    const prev = this.deps.store.repos.importRuns.latestBySha256("csv_import", p.sha256);
    return {
      fileName: file.fileName,
      bytes: p.bytes,
      sha256: p.sha256,
      encoding: p.encoding,
      delimiter: p.delimiter,
      headers,
      rows,
      fingerprint,
      mapping,
      savedMapping: saved ? { id: saved.id, name: saved.name } : null,
      previousImport: prev ? { runId: prev.id, date: prev.startedAt } : null,
    };
  }

  /** Saved mapping → this file's header spelling (the fingerprint is order- and case-insensitive). */
  #applySaved(saved: Record<string, string>, headers: readonly string[]): HeaderMapping {
    const out: HeaderMapping = {};
    for (const [t, h] of Object.entries(saved)) {
      const hit = headers.find((x) => x.trim().toLowerCase() === h.trim().toLowerCase());
      if (hit && (CSV_TARGETS as readonly string[]).includes(t)) out[t as CsvTarget] = hit;
    }
    return out;
  }

  /** A saved mapping chosen by name (CLI `--mapping <name>`), applied to this file's headers. */
  mappingByName(name: string, headers: readonly string[]): HeaderMapping {
    const row = this.deps.store.repos.csvMappings.list().find((m) => m.name === name.trim());
    if (!row) {
      throw new ServiceError("not_found", `No saved mapping named ${JSON.stringify(name)}`, {
        fields: [{ path: "mapping", message: "Unknown mapping" }],
      });
    }
    return this.#applySaved(row.mapping, headers);
  }

  /** Saves a mapping by header fingerprint (spec-R248). */
  async saveMapping(name: string, headers: readonly string[], mapping: HeaderMapping): Promise<number> {
    const n = name.trim();
    if (n.length < 1 || n.length > 60) {
      throw new ServiceError("validation", "Name the mapping (1–60 characters)", {
        fields: [{ path: "name", message: "1–60 characters" }],
      });
    }
    validateMapping(mapping, headers);
    return this.deps.store.repos.csvMappings.save(n, await headerFingerprint(headers), clean(mapping));
  }

  /** Dedupe review (spec-R249): rows of the file that match an active prospect, after within-file dedupe. */
  async matches(file: CsvFile & { mapping: HeaderMapping }, signal = new AbortController().signal): Promise<DbMatch[]> {
    const p = await this.#inspect(file, signal);
    const parsed = await this.#parse(file, p, file.mapping, 0, signal);
    const index = this.#matchIndex(this.deps.store.repos);
    const out: DbMatch[] = [];
    for (const c of dedupeWithinFile(parsed.candidates).kept) {
      const m = matchOf(c.record, index);
      if (m) out.push({ row: c.row, name: c.record.name, ...m });
    }
    return out;
  }

  /**
   * Commit (spec §CSV import step 4): the `csv` run is inserted first; rows → records → within-file and DB dedupe with
   * the user's decisions → prospects (`user_list`) → run finalised. A mapping without `name` is refused (422); a file
   * already imported (same SHA-256, not undone) needs confirmation (review F03). One import at a time (409).
   */
  async commit(req: CommitRequest): Promise<CommitStart> {
    const probe = new AbortController().signal;
    const p = await this.#inspect(req, probe);
    let headers: string[] = [];
    for await (const r of this.#rows(req, p, probe)) {
      headers = r.map((h) => h.replace(/^\uFEFF/, "").trim());
      break;
    }
    validateMapping(req.mapping, headers);
    if (req.createdVia !== undefined && !(CREATED_VIA as readonly string[]).includes(req.createdVia)) {
      throw new ServiceError("validation", "createdVia must be app or agent", {
        fields: [{ path: "createdVia", message: "app | agent" }],
      });
    }
    if (req.fixedType !== undefined && !this.deps.catalogue.list().some((t) => t.id === req.fixedType)) {
      throw new ServiceError("validation", `Unknown type ${req.fixedType}`, {
        fields: [{ path: "fixedType", message: "Unknown type" }],
      });
    }
    for (const [d, v] of [["onDuplicate", req.onDuplicate], ...Object.entries(req.decisions ?? {})] as [
      string,
      unknown,
    ][]) {
      if (v !== undefined && !DUPLICATE_DECISIONS.includes(v as DuplicateDecision)) {
        throw new ServiceError("validation", "Decide merge, keep or skip", {
          fields: [{ path: d, message: "merge | keep | skip" }],
        });
      }
    }
    const prev = this.deps.store.repos.importRuns.latestBySha256("csv_import", p.sha256);
    if (prev && req.confirmReimport !== true) {
      return { kind: "needs_confirmation", message: reimportMessage(prev.startedAt, prev.id), previousRunId: prev.id };
    }
    const { operationId, done } = this.deps.ops.start("csv_import", (ctx) => this.#commit(ctx, req, p, headers), {
      locks: [LOCK_IMPORT],
    });
    return { kind: "started", operationId, done };
  }

  async #parse(
    file: CsvFile,
    p: ParsedFile,
    mapping: HeaderMapping,
    runId: number,
    signal: AbortSignal,
  ): Promise<{ headers: string[]; candidates: Candidate[]; rejected: number; rows: number }> {
    let headers: string[] | null = null;
    let idx: CsvMapping = {};
    const candidates: Candidate[] = [];
    let rejected = 0;
    let n = 0;
    for await (const r of this.#rows(file, p, signal)) {
      if (headers === null) {
        headers = r.map((h) => h.replace(/^\uFEFF/, "").trim());
        idx = toIndexMapping(mapping, headers);
        continue;
      }
      if (r.every((c) => c.trim() === "")) continue;
      n++;
      if (n > CSV_MAX_ROWS) throw new ServiceError("validation", TOO_MANY_ROWS_MESSAGE);
      const res = rowToRecord(r, headers, idx, Math.max(runId, 1), n);
      if (!res.ok) {
        rejected++;
        continue;
      }
      candidates.push({ row: n, record: res.record, typeValue: res.typeValue, withinFileKey: res.withinFileKey });
    }
    return { headers: headers ?? [], candidates, rejected, rows: n };
  }

  async #commit(
    ctx: OperationContext,
    req: CommitRequest,
    p: ParsedFile,
    headers: string[],
  ): Promise<OperationResult<CsvImportValue>> {
    const { store, clock } = this.deps;
    const mapping = clean(req.mapping);
    const runId = store.repos.importRuns.start({
      operationId: ctx.id,
      sourceId: "csv_import",
      kind: "csv",
      scope: {},
      requestHash: null,
      url: null,
      fileName: req.fileName,
      bytes: p.bytes,
      sha256: p.sha256,
      etag: null,
      lastModified: null,
      vintage: null,
      dataTimestamp: null,
      mapping,
      expiresAt: null,
    });
    const value: CsvImportValue = {
      runId,
      records: 0,
      created: [],
      merged: [],
      kept: 0,
      skipped: 0,
      duplicatesInFile: 0,
      rejected: 0,
      duplicateKeys: 0,
    };
    const run = new RunFinaliser();
    const fail = (kind: "cancelled" | "validation" | "internal", message: string): OperationResult<CsvImportValue> => {
      run.now(() =>
        store.repos.importRuns.finish(
          runId,
          {
            status: kind === "cancelled" ? "cancelled" : "failed",
            errorKind: kind,
            errorMessage: message,
            rowsRejected: value.rejected,
          },
          clock.nowIso(),
        ),
      );
      const report: OperationReport = {
        status: kind === "cancelled" ? "cancelled" : "failed",
        counts: {},
        steps: [{ step: "import", outcome: kind === "cancelled" ? "cancelled" : "error", message }],
        warnings: [],
        error: { kind, message },
      };
      return { report, value };
    };
    const onAbort = () => fail("cancelled", "Cancelled");
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const parsed = await this.#parse(req, p, req.mapping, runId, ctx.signal);
      value.rejected = parsed.rejected;
      const { kept, duplicates } = dedupeWithinFile(parsed.candidates);
      value.duplicatesInFile = duplicates.length;
      const catalogue = this.deps.catalogue
        .list()
        .map((t) => ({ id: t.id, label: t.label, pluralLabel: t.pluralLabel }));
      const typeOf = (c: Candidate) =>
        mapping.type !== undefined
          ? mapTypeValue(c.typeValue, catalogue, req.typeValues ?? {})
          : (req.fixedType ?? "other");
      ctx.checkpoint();
      const at = clock.nowIso();
      try {
        store.transaction((tx) => {
          const index = this.#matchIndex(tx);
          const precedence = precedenceOf(tx.sources.list());
          const toInsert: { c: Candidate; decision: DuplicateDecision | null; match: ReturnType<typeof matchOf> }[] =
            [];
          for (const c of kept) {
            const match = matchOf(c.record, index);
            const decision = match ? (req.decisions?.[c.row] ?? req.onDuplicate ?? "skip") : null;
            if (decision === "skip") {
              value.skipped++;
              continue;
            }
            toInsert.push({ c, decision, match });
          }
          const ids = tx.records.insertBatch(
            runId,
            toInsert.map((x) => x.c.record),
          );
          value.records = ids.length;
          tx.records.setImportTypes(toInsert.map((x, i) => ({ recordId: ids[i] as number, orgTypeId: typeOf(x.c) })));
          const via = req.createdVia === "agent" ? { createdVia: "agent" as const } : {};
          toInsert.forEach((x, i) => {
            const member: GroupMember = { recordId: ids[i] as number, record: x.c.record };
            if (x.match && x.decision === "merge") {
              mergeIntoExisting(tx, x.match.prospectId, [member], at, via);
              if (!value.merged.includes(x.match.prospectId)) value.merged.push(x.match.prospectId);
              return;
            }
            if (x.decision === "keep") value.kept++;
            let out = insertGroup(tx, [member], typeOf(x.c), precedence, at, via);
            if (out.kind === "duplicate" && x.decision === "keep") {
              // "keep separate" with a colliding website key: the separate prospect is keyed by name + location
              const key = prospectDedupeKey({ website: null, name: out.draft.name, location: out.draft.location });
              out = insertGroup(tx, [member], typeOf(x.c), precedence, at, { dedupeKey: key, ...via });
            }
            if (out.kind === "inserted") value.created.push(out.prospectId);
            else value.duplicateKeys++;
          });
          // the run counts as finalised only once this transaction has committed (review A02 F2)
          const wrote = run.inTransaction(() =>
            tx.importRuns.finish(
              runId,
              { status: "succeeded", rowsIn: parsed.rows, rowsUpserted: ids.length, rowsRejected: parsed.rejected },
              clock.nowIso(),
            ),
          );
          if (!wrote) throw new ServiceError("cancelled", "Cancelled");
        }, ctx.signal);
        run.committed();
      } catch (e) {
        run.rolledBack();
        throw e;
      }
      if (req.saveMappingAs) await this.saveMapping(req.saveMappingAs, headers, req.mapping);
      const report: OperationReport = {
        status: "succeeded",
        counts: {
          rows: parsed.rows,
          records: value.records,
          created: value.created.length,
          merged: value.merged.length,
          skipped: value.skipped,
          duplicatesInFile: value.duplicatesInFile,
          rejected: value.rejected,
        },
        steps: [
          {
            step: "import",
            outcome: value.rejected > 0 ? "warning" : "ok",
            message: `${value.created.length} new, ${value.merged.length} merged, ${value.skipped} skipped, ${value.duplicatesInFile} duplicate rows, ${value.rejected} rejected (no name)`,
          },
        ],
        warnings: value.rejected > 0 ? [`${value.rejected} row(s) without a name were rejected`] : [],
      };
      return { report, value };
    } catch (e) {
      if (ctx.signal.aborted) return fail("cancelled", "Cancelled");
      const msg = e instanceof Error ? e.message : String(e);
      return fail(e instanceof ServiceError && e.kind === "validation" ? "validation" : "internal", msg);
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Undo import (spec-R250, review F03): deletes that run's records only (cascade) and, with `removeProspects`, the
   * prospects it created that are still untouched — status `new`, no notes, no outreach, no contacts other than the
   * ones taken from the list, never edited; every other prospect stays and is reported. Other imports are untouched.
   */
  undo(runId: number, opts: { removeProspects?: boolean } = {}): UndoResult {
    const run = this.deps.store.repos.importRuns.get(runId);
    if (run?.kind !== "csv") throw new ServiceError("not_found", "Unknown CSV import");
    if (this.deps.ops.isLocked(LOCK_IMPORT)) {
      throw new ServiceError("operation_busy", "An import or re-classification is running — try again when it ends");
    }
    return this.deps.store.transaction((tx) => {
      const out: UndoResult = { runId, removedRecords: run.rowsUpserted, removedProspects: [], keptProspects: [] };
      for (const id of tx.prospects.createdByImportRun(runId)) {
        const p = tx.prospects.get(id, { includeTrashed: true });
        if (!p) continue;
        const reason = !opts.removeProspects
          ? "kept (removal not requested)"
          : p.status !== "new"
            ? `status ${p.status}`
            : p.notes !== null && p.notes.trim() !== ""
              ? "has notes"
              : tx.outreach.listFor(id).length > 0
                ? "has outreach"
                : tx.contacts.listFor(id).some((c) => c.provenance !== "dataset")
                  ? "has contacts"
                  : p.updatedAt !== p.createdAt
                    ? "edited"
                    : null;
        if (reason === null) {
          tx.prospects.remove(id);
          out.removedProspects.push(id);
        } else out.keptProspects.push({ id, name: p.name, reason });
      }
      tx.importRuns.delete(runId);
      return out;
    });
  }

  #matchIndex(tx: Pick<UnitOfWork, "prospects" | "records">): MatchIndex {
    const index: MatchIndex = new Map();
    // every holder is kept: a website key matches only a holder with the same name (D045 b)
    const add = (k: string, id: number, name: string) => {
      const holders = index.get(k);
      if (!holders) index.set(k, [{ id, name }]);
      else if (!holders.some((h) => h.id === id)) holders.push({ id, name });
    };
    let before: { createdAt: string; id: number } | undefined;
    for (;;) {
      const page = tx.prospects.list({ trashed: "exclude", limit: 500, ...(before ? { before } : {}) });
      for (const p of page) {
        const zipM = /\b(\d{5})(?:-\d{4})?\s*$/.exec(p.address ?? "");
        for (const k of recordMergeKeys({
          website: p.website,
          phone: p.mainPhone,
          name: p.name,
          postcode: zipM?.[1] ?? null,
        }))
          add(k, p.id, p.name);
        for (const l of tx.prospects.recordsOf(p.id)) {
          const r = tx.records.get(l.recordId);
          if (r) for (const k of recordMergeKeys(r)) add(k, p.id, r.name);
        }
      }
      if (page.length < 500) break;
      const last = page[page.length - 1];
      if (!last) break;
      before = { createdAt: last.createdAt, id: last.id };
    }
    return index;
  }
}

type MatchIndex = Map<string, { id: number; name: string }[]>;

function matchOf(r: NormalisedRecord, index: MatchIndex): Omit<DbMatch, "row" | "name"> | null {
  // priority: website key, then phone digits, then normalised name + ZIP5 (spec-R249); a website key matches only
  // a holder whose name matches (D045 b)
  for (const k of recordMergeKeys(r)) {
    const holders = index.get(k);
    if (!holders) continue;
    const hit = isWebsiteKey(k) ? holders.find((h) => namesMatch(h.name, r.name)) : holders[0];
    if (hit !== undefined) {
      const by = isWebsiteKey(k) ? "website" : k.startsWith("tel:") ? "phone" : "name_zip";
      return { prospectId: hit.id, by };
    }
  }
  return null;
}

function clean(m: HeaderMapping): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m)) if (typeof v === "string" && v.trim() !== "") out[k] = v;
  return out;
}

/** 422 "Map a column to name" when `name` is unmapped; unknown targets / headers are field errors. */
export function validateMapping(m: HeaderMapping, headers: readonly string[]): void {
  const fields: { path: string; message: string }[] = [];
  for (const [t, h] of Object.entries(m)) {
    if (!(CSV_TARGETS as readonly string[]).includes(t))
      fields.push({ path: `mapping.${t}`, message: "Unknown field" });
    else if (h !== undefined && h !== "" && !headers.includes(h))
      fields.push({ path: `mapping.${t}`, message: "No such column" });
  }
  if (!m.name) {
    throw new ServiceError("validation", MAP_NAME_MESSAGE, {
      fields: [{ path: "mapping.name", message: MAP_NAME_MESSAGE }, ...fields],
    });
  }
  if (fields.length > 0) throw new ServiceError("validation", "Invalid column mapping", { fields });
}

function toHeaderMapping(m: CsvMapping, headers: readonly string[]): HeaderMapping {
  const out: HeaderMapping = {};
  for (const [t, i] of Object.entries(m) as [CsvTarget, number][]) {
    const h = headers[i];
    if (h !== undefined) out[t] = h;
  }
  return out;
}

function toIndexMapping(m: HeaderMapping, headers: readonly string[]): CsvMapping {
  const out: CsvMapping = {};
  const norm = headers.map(normaliseHeader);
  for (const [t, h] of Object.entries(m) as [CsvTarget, string | undefined][]) {
    if (!h) continue;
    let i = headers.indexOf(h);
    if (i < 0) i = norm.indexOf(normaliseHeader(h));
    if (i >= 0) out[t] = i;
  }
  return out;
}
