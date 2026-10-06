// spec-M22 services/catalogue — CRUD for organisation types and query templates with the invariants of spec-R032 /
// R033 (`other` required, a type used by a prospect cannot be deleted, id and label rules). The A01 parts (source
// mappings with selector validation, re-classification, restore built-ins) extend this module at MS18.
// Layer S1.
import { z } from "zod";
import { ServiceError, TYPE_ID_RE } from "../../domain/model/index.js";
import type { CatalogueType } from "../../domain/planner/index.js";
import type { CatalogueTypeRef } from "../../domain/prompts/index.js";
import type { MappingRow, OrgTypeRow, Store, TemplateRow } from "../../ports/store.js";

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

export class CatalogueService {
  constructor(protected readonly deps: { store: Store }) {}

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
        mappings: mappings.filter((m) => m.orgTypeId === t.id),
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

  /** spec-R032: `other` cannot be deleted; a type referenced by any prospect → 409 "Type in use — disable it instead". */
  deleteType(id: string): void {
    if (id === "other") throw new ServiceError("conflict", OTHER_REQUIRED_MESSAGE);
    this.getType(id);
    const repo = this.deps.store.repos.catalogue;
    if (repo.typeInUse(id)) throw new ServiceError("conflict", TYPE_IN_USE_MESSAGE);
    this.deps.store.transaction((tx) => {
      if (tx.catalogue.typeInUse(id)) throw new ServiceError("conflict", TYPE_IN_USE_MESSAGE);
      tx.catalogue.deleteType(id);
    });
    this.afterTypeDeleted(id);
  }

  /** Hook for the A01 re-classification (MS18). */
  protected afterTypeDeleted(_id: string): void {}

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
