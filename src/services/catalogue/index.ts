// spec-M22 services/catalogue — CRUD for organisation types and query templates with the invariants of spec-R032 /
// R033 (`other` required, a type used by a prospect cannot be deleted, id and label rules) and (A01, MS18) per-source
// mappings with selector validation (spec-R213), re-classification after mapping / type changes as `reclassify`
// operations — queued (never 409) while an import or another re-classification holds the import lock, the queue
// persisted for restarts (spec-R214, review F22) — and "Restore built-in types" (spec-R216). Layer S1.
import { z } from "zod";
import {
  classifyRecord,
  NAME_PATTERN_MESSAGE,
  NO_SELECTORS_MESSAGE,
  OSM_NOT_KEPT_MESSAGE,
  validateSelector,
} from "../../domain/catalogue/index.js";
import type { OperationReport, SourceId } from "../../domain/model/index.js";
import { isServiceError, ServiceError, TYPE_ID_RE } from "../../domain/model/index.js";
import type { CatalogueType } from "../../domain/planner/index.js";
import type { CatalogueTypeRef } from "../../domain/prompts/index.js";
import type { PendingReclassifyStore } from "../../ports/files.js";
import type { Logger } from "../../ports/logger.js";
import type { MappingRow, OrgTypeRow, Store, TemplateRow } from "../../ports/store.js";
import {
  LOCK_IMPORT,
  type OperationContext,
  type OperationManager,
  type OperationResult,
} from "../operations/index.js";

export const TYPE_IN_USE_MESSAGE = "Type in use — disable it instead";
export const OTHER_REQUIRED_MESSAGE = 'The type "other" is required and cannot be deleted';

export interface CatalogueTypeView extends OrgTypeRow {
  templates: TemplateRow[];
  mappings: MappingRow[];
}

const label = z.string().trim().min(1).max(60);
const note = z.string().trim().max(300).nullable();
export const TemplateTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !/[\r\n]/.test(v), "No line breaks")
  .refine((v) => !v.includes("{{"), "No {{ in a query template");

export const NewTypeSchema = z.strictObject({
  id: z.string().regex(TYPE_ID_RE, "Lower-case letters, digits and _ (start with a letter, at most 40)"),
  label,
  pluralLabel: label,
  description: note.optional(),
  coverageNote: note.optional(),
  sortOrder: z.number().int().optional(),
  enabled: z.boolean().optional(),
  templates: z.array(TemplateTextSchema).max(20).optional(),
});
export type NewType = z.input<typeof NewTypeSchema>;

export const TypePatchSchema = z.strictObject({
  label: label.optional(),
  pluralLabel: label.optional(),
  description: note.optional(),
  coverageNote: note.optional(),
  sortOrder: z.number().int().optional(),
  enabled: z.boolean().optional(),
});

export const TemplatePatchSchema = z.strictObject({
  template: TemplateTextSchema.optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

export function parseOr422<T>(schema: z.ZodType<T>, input: unknown, message = "Invalid input"): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  throw new ServiceError("validation", message, {
    fields: r.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
  });
}

const isUniqueViolation = (e: unknown) => e instanceof Error && /UNIQUE constraint failed/i.test(e.message);

export const OPT_IN_SOURCE_MESSAGE = "Unknown source";
export const CLASSIFICATION_PENDING = "classification pending";

export type ReclassifyState = "started" | "queued" | "none";
export interface MappingChange {
  saved: MappingRow | null;
  reclassify: ReclassifyState;
  operationId?: string;
}

export const MappingInputSchema = z.strictObject({
  sourceId: z.string().min(1).max(40),
  selector: z.unknown(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});
export const MappingPatchSchema = z.strictObject({
  selector: z.unknown().optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

export interface CatalogueDeps {
  store: Store;
  /** Re-classification runs as `reclassify` operations (spec-R258); without it, inline (unit tests). */
  ops?: OperationManager;
  pending?: PendingReclassifyStore;
  logger?: Logger;
}

export interface ReclassifyValue {
  sourceId: string;
  records: number;
  classified: number;
}

export class CatalogueService {
  readonly #pending = new Set<string>();
  #current: Promise<unknown> | null = null;
  #waitingOn: string | null = null;
  #stopped = false;

  constructor(protected readonly deps: CatalogueDeps) {}

  /** Every type (sort order) with its templates and mappings. */
  list(): CatalogueTypeView[] {
    const r = this.deps.store.repos.catalogue;
    const templates = r.listTemplates();
    const mappings = r.listMappings();
    return r
      .listTypes()
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
      .map((t) => ({
        ...t,
        templates: templates
          .filter((x) => x.orgTypeId === t.id)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id),
        mappings: mappings.filter((m) => m.orgTypeId === t.id).sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id),
      }));
  }

  getType(id: string): CatalogueTypeView {
    const t = this.list().find((x) => x.id === id);
    if (!t) throw new ServiceError("not_found", `Unknown type ${id}`);
    return t;
  }

  /** The catalogue as the planner (M07) reads it. */
  plannerCatalogue(): CatalogueType[] {
    return this.list().map((t) => ({
      id: t.id,
      label: t.label,
      pluralLabel: t.pluralLabel,
      sortOrder: t.sortOrder,
      enabled: t.enabled,
      coverageNote: t.coverageNote,
      templates: t.templates.map((x) => ({ template: x.template, sortOrder: x.sortOrder, enabled: x.enabled })),
    }));
  }

  /** The catalogue as the prompts (M10) read it: `org_types.quoted_list` = enabled types + `other` (spec-R034). */
  promptCatalogue(): CatalogueTypeRef[] {
    return this.deps.store.repos.catalogue.listTypes().map((t) => ({
      id: t.id,
      label: t.label,
      pluralLabel: t.pluralLabel,
      sortOrder: t.sortOrder,
      enabled: t.enabled,
    }));
  }

  /** Ids the LLM may answer with (enabled types + `other`); anything else decodes to `other`. */
  offeredTypeIds(): Set<string> {
    const ids = new Set(
      this.promptCatalogue()
        .filter((t) => t.enabled)
        .map((t) => t.id),
    );
    ids.add("other");
    return ids;
  }

  addType(input: unknown, origin: "user" | "suggested" = "user"): CatalogueTypeView {
    const t = parseOr422(NewTypeSchema, input, "Invalid type");
    const repo = this.deps.store.repos.catalogue;
    if (repo.listTypes().some((x) => x.id === t.id)) {
      throw new ServiceError("conflict", `Type ${t.id} already exists`, { details: { existingId: t.id } });
    }
    const maxOrder = Math.max(
      0,
      ...repo
        .listTypes()
        .filter((x) => x.id !== "other")
        .map((x) => x.sortOrder),
    );
    try {
      this.deps.store.transaction((tx) => {
        tx.catalogue.insertType({
          id: t.id,
          label: t.label,
          pluralLabel: t.pluralLabel,
          description: t.description ?? null,
          coverageNote: t.coverageNote ?? null,
          sortOrder: t.sortOrder ?? maxOrder + 10,
          enabled: t.enabled ?? true,
          origin,
        });
        (t.templates ?? []).forEach((text, i) => {
          tx.catalogue.insertTemplate({ orgTypeId: t.id, template: text, sortOrder: i + 1, enabled: true });
        });
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ServiceError("conflict", "Duplicate template for this type");
      throw e;
    }
    return this.getType(t.id);
  }

  updateType(id: string, patch: unknown): CatalogueTypeView {
    const p = parseOr422(TypePatchSchema, patch, "Invalid type");
    this.getType(id);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) if (v !== undefined) clean[k] = v;
    this.deps.store.repos.catalogue.updateType(id, clean);
    return this.getType(id);
  }

  /**
   * spec-R032: `other` cannot be deleted; a type referenced by any prospect → 409 "Type in use — disable it instead".
   * Its mappings go with it (cascade) and the affected sources are re-classified (spec-R214).
   */
  deleteType(id: string): { reclassify: ReclassifyState; operationId?: string } {
    if (id === "other") throw new ServiceError("conflict", OTHER_REQUIRED_MESSAGE);
    const t = this.getType(id);
    const repo = this.deps.store.repos.catalogue;
    if (repo.typeInUse(id)) throw new ServiceError("conflict", TYPE_IN_USE_MESSAGE);
    this.deps.store.transaction((tx) => {
      if (tx.catalogue.typeInUse(id)) throw new ServiceError("conflict", TYPE_IN_USE_MESSAGE);
      tx.catalogue.deleteType(id);
    });
    return this.requestReclassify([...new Set(t.mappings.map((m) => m.sourceId))]);
  }

  // ---------------------------------------------------------------- mappings (A01, spec-R213)

  /** Mappings, optionally of one type or source, in type then sort order. */
  mappings(filter: { orgTypeId?: string; sourceId?: string } = {}): MappingRow[] {
    return this.deps.store.repos.catalogue.listMappings(filter);
  }

  #mapping(id: number): MappingRow {
    const m = this.deps.store.repos.catalogue.listMappings().find((x) => x.id === id);
    if (!m) throw new ServiceError("not_found", `Unknown mapping ${id}`);
    return m;
  }

  /** zod selector grammar per source (422 with field errors); `web_search`, `ai_knowledge`, `csv_import` take none. */
  validate(sourceId: string, selector: unknown): Record<string, unknown> {
    if (!this.deps.store.repos.sources.get(sourceId)) {
      throw new ServiceError("validation", OPT_IN_SOURCE_MESSAGE, {
        fields: [{ path: "sourceId", message: OPT_IN_SOURCE_MESSAGE }],
      });
    }
    const v = validateSelector(sourceId, selector);
    if (v.ok) return v.selector;
    const special = v.errors.find((e) =>
      [OSM_NOT_KEPT_MESSAGE, NAME_PATTERN_MESSAGE, NO_SELECTORS_MESSAGE].includes(e.message),
    );
    throw new ServiceError("validation", special?.message ?? "Invalid selector", {
      fields: v.errors.map((e) => ({ path: `selector.${e.path}`, message: e.message })),
    });
  }

  /**
   * Adds a mapping. With `{ reclassify: false }` the re-classification request is left to the caller (a batch that
   * saves several mappings in one transaction requests it once, after the commit — review A02 F8).
   */
  addMapping(typeId: string, input: unknown, opts: { reclassify?: boolean } = {}): MappingChange {
    const p = parseOr422(MappingInputSchema, input, "Invalid mapping");
    const t = this.getType(typeId);
    const selector = this.validate(p.sourceId, p.selector);
    let id: number;
    try {
      id = this.deps.store.repos.catalogue.insertMapping({
        orgTypeId: typeId,
        sourceId: p.sourceId,
        selector,
        enabled: p.enabled ?? true,
        sortOrder: p.sortOrder ?? Math.max(0, ...t.mappings.map((m) => m.sortOrder)) + 1,
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ServiceError("conflict", "This type already has that mapping");
      throw e;
    }
    if (opts.reclassify === false) return { saved: this.#mapping(id), reclassify: "none" };
    return { saved: this.#mapping(id), ...this.requestReclassify([p.sourceId]) };
  }

  /** Edit / enable / disable a mapping: saved even while an import runs; re-classification queued (review F22). */
  updateMapping(id: number, patch: unknown): MappingChange {
    const p = parseOr422(MappingPatchSchema, patch, "Invalid mapping");
    const cur = this.#mapping(id);
    const clean: Partial<Pick<MappingRow, "selector" | "enabled" | "sortOrder">> = {};
    if (p.selector !== undefined) clean.selector = this.validate(cur.sourceId, p.selector);
    if (p.enabled !== undefined) clean.enabled = p.enabled;
    if (p.sortOrder !== undefined) clean.sortOrder = p.sortOrder;
    try {
      this.deps.store.repos.catalogue.updateMapping(id, clean);
    } catch (e) {
      if (isUniqueViolation(e)) throw new ServiceError("conflict", "This type already has that mapping");
      throw e;
    }
    const changed = clean.selector !== undefined || clean.enabled !== undefined;
    return { saved: this.#mapping(id), ...(changed ? this.requestReclassify([cur.sourceId]) : { reclassify: "none" }) };
  }

  deleteMapping(id: number): MappingChange {
    const cur = this.#mapping(id);
    this.deps.store.repos.catalogue.deleteMapping(id);
    return { saved: null, ...this.requestReclassify([cur.sourceId]) };
  }

  /** Runs catalogue edits as one transaction: all of them are saved, or none (review A02 F8). */
  atomically<T>(fn: () => T): T {
    return this.deps.store.transaction(() => fn());
  }

  /** "Restore built-in types" (spec-R216): missing seeded rows come back; edited and user rows are unchanged. */
  restoreBuiltins(): {
    types: string[];
    templates: number;
    mappings: number;
    reclassify: ReclassifyState;
    operationId?: string;
  } {
    const r = this.deps.store.transaction((tx) => tx.catalogue.restoreBuiltins());
    return {
      types: r.types,
      templates: r.templates,
      mappings: r.mappings,
      ...this.requestReclassify(r.mappingSources),
    };
  }

  // ---------------------------------------------------------------- re-classification queue (spec-R214, review F22)

  /** Sources whose re-classification is queued or running ("classification pending"). */
  pendingSources(): ReadonlySet<string> {
    return new Set(this.#pending);
  }

  /** At startup: re-queue the persisted pending sources (a restart during an import, T-CAT-11). */
  resumePending(): { reclassify: ReclassifyState; operationId?: string } {
    for (const id of this.deps.pending?.load() ?? []) this.#pending.add(id);
    return this.#drain();
  }

  /** Queues re-classification of `sourceIds`; starts it now unless an import / re-classification holds the lock. */
  requestReclassify(sourceIds: readonly string[]): { reclassify: ReclassifyState; operationId?: string } {
    const ids = sourceIds.filter((s) => s !== "web_search" && s !== "ai_knowledge");
    if (ids.length === 0) return { reclassify: "none" };
    for (const id of ids) this.#pending.add(id);
    this.#persist();
    if (!this.deps.ops) {
      for (const id of [...this.#pending]) this.#reclassifyNow(id);
      return { reclassify: "none" };
    }
    return this.#drain();
  }

  /** Resolves when nothing is queued or running (tests and shutdown). */
  async idle(): Promise<void> {
    for (let i = 0; i < 1_000; i++) {
      if (this.#current) await this.#current.catch(() => undefined);
      else if (this.#pending.size === 0 || this.#waitingOn) return;
      else await new Promise((r) => setTimeout(r, 0));
    }
  }

  #persist(): void {
    this.deps.pending?.save([...this.#pending]);
  }

  /** Shutdown: nothing new starts; the pending queue stays persisted for the next start (review F22). */
  stop(): void {
    this.#stopped = true;
  }

  #drain(): { reclassify: ReclassifyState; operationId?: string } {
    const ops = this.deps.ops;
    if (!ops || this.#pending.size === 0) return { reclassify: "none" };
    if (this.#stopped) return { reclassify: "queued" };
    if (this.#current) return { reclassify: "queued" };
    const holder = ops.lockHolder(LOCK_IMPORT);
    if (holder) {
      if (this.#waitingOn !== holder) {
        this.#waitingOn = holder;
        const off = ops.subscribe(holder, (ev) => {
          if (ev.event !== "done" && ev.event !== "failed" && ev.event !== "cancelled") return;
          off();
          this.#waitingOn = null;
          queueMicrotask(() => this.#drain());
        });
      }
      return { reclassify: "queued" };
    }
    const sourceId = [...this.#pending][0] as string;
    let started: { operationId: string; done: Promise<OperationResult<ReclassifyValue>> };
    try {
      started = ops.start("reclassify", (ctx) => this.#reclassifyOp(ctx, sourceId), { locks: [LOCK_IMPORT] });
    } catch (e) {
      if (isServiceError(e, "operation_busy")) return { reclassify: "queued" };
      throw e;
    }
    const cur = started.done.then((r) => {
      if (this.#current === cur) this.#current = null;
      if (r.report.status === "failed") {
        // a failing source is dropped from the queue (logged) instead of being retried forever
        this.#pending.delete(sourceId);
        this.#persist();
        this.deps.logger?.warn("catalogue.reclassify_failed", { sourceId, message: r.report.error?.message ?? "" });
      }
      // a cancelled run (shutdown) stays pending for the next start
      if (r.report.status !== "cancelled") this.#drain();
    });
    this.#current = cur;
    return { reclassify: "started", operationId: started.operationId };
  }

  /** One `reclassify` operation per source: rebuilds its `via = 'mapping'` rows in one transaction. */
  async #reclassifyOp(ctx: OperationContext, sourceId: string): Promise<OperationResult<ReclassifyValue>> {
    ctx.progress("reclassifying", { sourceId });
    const value = this.#reclassifyNow(sourceId, ctx.signal);
    const report: OperationReport = {
      status: "succeeded",
      counts: { records: value.records, classified: value.classified },
      steps: [{ step: `reclassify ${sourceId}`, outcome: "ok", message: `${value.records} records re-classified` }],
      warnings: [],
    };
    return { report, value };
  }

  #reclassifyNow(sourceId: string, signal?: AbortSignal): ReclassifyValue {
    const value = this.deps.store.transaction((tx) => {
      const maps = tx.catalogue.listMappings({ sourceId });
      const rows: { recordId: number; orgTypeId: string }[] = [];
      const inputs = tx.records.classificationInputs(sourceId as SourceId);
      for (const r of inputs) {
        for (const t of classifyRecord(sourceId as SourceId, r.codes, r.name, maps))
          rows.push({ recordId: r.id, orgTypeId: t });
      }
      tx.records.replaceClassification(sourceId as SourceId, rows);
      return { sourceId, records: inputs.length, classified: rows.length };
    }, signal);
    this.#pending.delete(sourceId);
    this.#persist();
    return value;
  }

  addTemplate(typeId: string, input: unknown): TemplateRow {
    const p = parseOr422(
      z.strictObject({
        template: TemplateTextSchema,
        sortOrder: z.number().int().optional(),
        enabled: z.boolean().optional(),
      }),
      typeof input === "string" ? { template: input } : input,
      "Invalid template",
    );
    const t = this.getType(typeId);
    const sortOrder = p.sortOrder ?? Math.max(0, ...t.templates.map((x) => x.sortOrder)) + 1;
    let id: number;
    try {
      id = this.deps.store.repos.catalogue.insertTemplate({
        orgTypeId: typeId,
        template: p.template,
        sortOrder,
        enabled: p.enabled ?? true,
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ServiceError("conflict", "This type already has that template");
      throw e;
    }
    return this.#template(id);
  }

  updateTemplate(templateId: number, patch: unknown): TemplateRow {
    const p = parseOr422(TemplatePatchSchema, patch, "Invalid template");
    this.#template(templateId);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) if (v !== undefined) clean[k] = v;
    try {
      this.deps.store.repos.catalogue.updateTemplate(templateId, clean);
    } catch (e) {
      if (isUniqueViolation(e)) throw new ServiceError("conflict", "This type already has that template");
      throw e;
    }
    return this.#template(templateId);
  }

  deleteTemplate(templateId: number): void {
    this.#template(templateId);
    this.deps.store.repos.catalogue.deleteTemplate(templateId);
  }

  #template(id: number): TemplateRow {
    const t = this.deps.store.repos.catalogue.listTemplates().find((x) => x.id === id);
    if (!t) throw new ServiceError("not_found", `Unknown template ${id}`);
    return t;
  }
}
