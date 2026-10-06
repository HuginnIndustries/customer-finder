// spec-M50 services/type-suggest (A01) — "Suggest types from my business profile" (spec-R217…R219): requires the
// profile (spec-R030), one metered `suggest_types@1` call as a `suggest_types` operation (3 min), decoded into at most 8
// suggestions for review; nothing is saved until the user approves (as-is or edited). Approved new types get
// `origin = 'suggested'` with their web templates and OSM mappings (extract when the tag is kept by the import, and
// Overpass); an approved existing type is enabled and its approved queries added. Dataset codes are never taken from
// the model (spec-R218). Layer S2.
import { z } from "zod";
import { osmSelectorKept } from "../../domain/catalogue/index.js";
import { decodeSuggestTypes, outcomeMessage, type Suggestion, type SuggestStats } from "../../domain/decode/index.js";
import type { OperationReport } from "../../domain/model/index.js";
import { ServiceError, TYPE_ID_RE } from "../../domain/model/index.js";
import { deriveSlots, suggestTypesPrompt } from "../../domain/prompts/index.js";
import { type Redactor, redactAndTruncate } from "../../domain/redact/index.js";
import type { Clock } from "../../ports/clock.js";
import type { LlmClient } from "../../ports/llm.js";
import type { Logger } from "../../ports/logger.js";
import type { CatalogueService, ReclassifyState } from "../catalogue/index.js";
import type { OperationContext, OperationManager, OperationResult } from "../operations/index.js";
import type { SettingsService } from "../settings/index.js";

export const NO_NEW_TYPES_MESSAGE = "No new types suggested";

export interface SuggestValue {
  suggestions: Suggestion[];
  rejected: number;
  stats: SuggestStats | null;
}

const QuerySchema = z
  .string()
  .trim()
  .min(1)
  .refine((q) => [...q].length <= 200, "At most 200 characters")
  .refine((q) => !q.includes("{{"), "No {{ in a query")
  .refine((q) => !/[\r\n\u2028\u2029]/.test(q), "No line breaks");
const OsmTagSchema = z.strictObject({
  key: z.string().regex(/^[a-z_:]+$/),
  values: z.array(z.string().regex(/^[a-z0-9_;:-]+$/)).length(1),
});

/** One approved suggestion as the user confirmed it (possibly edited); validated again here. */
export const ApprovalSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("new_type"),
    type_id: z.string().regex(TYPE_ID_RE),
    label: z.string().trim().min(1).max(60),
    plural_label: z.string().trim().min(1).max(60),
    rationale: z.string().nullable().optional(),
    web_queries: z.array(QuerySchema).max(4),
    osm_tags: z.array(OsmTagSchema).max(4),
  }),
  z.strictObject({
    action: z.literal("enable_existing"),
    type_id: z.string().regex(TYPE_ID_RE),
    rationale: z.string().nullable().optional(),
    web_queries: z.array(QuerySchema).max(4),
  }),
]);
export type Approval = z.input<typeof ApprovalSchema>;

export interface ApproveResult {
  created: string[];
  enabled: string[];
  templatesAdded: number;
  mappingsAdded: number;
  reclassify: ReclassifyState;
}

export interface TypeSuggestDeps {
  clock: Clock;
  ops: OperationManager;
  settings: SettingsService;
  catalogue: CatalogueService;
  redactor: Redactor;
  logger?: Logger;
}

export class TypeSuggestService {
  constructor(protected readonly deps: TypeSuggestDeps) {}

  /** Starts the suggestion call; refused before any call without a profile or a ready AI provider. */
  async suggest(): Promise<{ operationId: string; done: Promise<OperationResult<SuggestValue>> }> {
    this.deps.settings.requireProfile();
    const llm = await this.deps.settings.llm();
    if (!llm.ok) throw new ServiceError("config_error", llm.message);
    return this.deps.ops.start("suggest_types", (ctx) => this.#run(ctx, llm.client, llm.provider));
  }

  async #run(ctx: OperationContext, client: LlmClient, provider: string): Promise<OperationResult<SuggestValue>> {
    const cfg = this.deps.settings.current();
    const catalogue = this.deps.catalogue.promptCatalogue();
    const prompt = suggestTypesPrompt(deriveSlots(cfg.business, catalogue), cfg.business);
    const started = this.deps.clock.now().getTime();
    const base = {
      promptId: prompt.promptId,
      system: prompt.system,
      user: prompt.user,
      signal: ctx.signal,
      timeoutMs: cfg.llm.timeoutMs,
      maxOutputTokens: cfg.llm.maxOutputTokens,
    };
    const call = await client.complete(
      cfg.llm.temperature === null ? base : { ...base, temperature: cfg.llm.temperature },
    );
    const decoded = decodeSuggestTypes(call, {
      provider,
      aborted: ctx.signal.aborted,
      existingTypeIds: new Set(catalogue.map((t) => t.id)),
    });
    this.deps.settings.recordLlmUsage(
      ctx.id,
      "suggest_types",
      provider,
      call,
      decoded.kind === "ok" || decoded.kind === "empty",
      started,
      ctx.signal.aborted,
    );
    const stats = "stats" in decoded ? (decoded.stats ?? null) : null;
    const report = (
      status: OperationReport["status"],
      message: string,
      error?: OperationReport["error"],
    ): OperationReport => {
      const r: OperationReport = {
        status,
        counts: decoded.kind === "ok" ? { suggested: decoded.items.length, rejected: decoded.rejected } : {},
        steps: [
          { step: "suggest", outcome: status === "succeeded" ? "ok" : status === "empty" ? "empty" : "error", message },
        ],
        warnings: [],
      };
      if (error) r.error = error;
      return r;
    };
    if (decoded.kind === "ok") {
      return {
        report: report("succeeded", `${decoded.items.length} suggested, ${decoded.rejected} skipped (invalid)`),
        value: { suggestions: decoded.items, rejected: decoded.rejected, stats },
      };
    }
    if (decoded.kind === "empty") {
      return {
        report: report("empty", NO_NEW_TYPES_MESSAGE),
        value: { suggestions: [], rejected: decoded.rejected, stats },
      };
    }
    // provider texts may echo a key or a `?key=` URL: redacted and cut at 500 characters (spec-R117, review A02 F3)
    const message = redactAndTruncate(this.deps.redactor, outcomeMessage(decoded, "new types"));
    const kind =
      decoded.kind === "cancelled"
        ? "cancelled"
        : decoded.kind === "config_error"
          ? "config_error"
          : decoded.kind === "provider_error"
            ? "provider_error"
            : "unparseable";
    return { report: report(kind === "cancelled" ? "cancelled" : "failed", message, { kind, message }) };
  }

  /**
   * Saves the approved suggestions (spec-R217): new types (origin `suggested`) with their queries as templates and
   * their OSM tags as `osm_overpass` mappings (+ `osm_extract` when the import keeps the tag); existing types enabled
   * with the approved queries added. Rejected suggestions are simply not passed. Re-classification follows.
   */
  approve(items: readonly unknown[]): ApproveResult {
    const approvals = items.map((x, i) => {
      const p = ApprovalSchema.safeParse(x);
      if (!p.success) {
        throw new ServiceError("validation", "Invalid suggestion", {
          fields: p.error.issues.map((iss) => ({ path: `items.${i}.${iss.path.join(".")}`, message: iss.message })),
        });
      }
      return p.data;
    });
    const out: ApproveResult = { created: [], enabled: [], templatesAdded: 0, mappingsAdded: 0, reclassify: "none" };
    const note = (r: ReclassifyState) => {
      if (r === "started" || (r === "queued" && out.reclassify === "none")) out.reclassify = r;
    };
    const cat = this.deps.catalogue;
    // all approved items are saved in one transaction, or none (review A02 F8); the sources whose mappings changed
    // are re-classified once, after the commit
    const sources = new Set<string>();
    try {
      cat.atomically(() => {
        for (const a of approvals) {
          if (a.action === "new_type") {
            cat.addType(
              { id: a.type_id, label: a.label, pluralLabel: a.plural_label, templates: [...new Set(a.web_queries)] },
              "suggested",
            );
            out.created.push(a.type_id);
            out.templatesAdded += new Set(a.web_queries).size;
            for (const tag of a.osm_tags) {
              cat.addMapping(a.type_id, { sourceId: "osm_overpass", selector: tag }, { reclassify: false });
              sources.add("osm_overpass");
              out.mappingsAdded++;
              if (osmSelectorKept(tag)) {
                cat.addMapping(a.type_id, { sourceId: "osm_extract", selector: tag }, { reclassify: false });
                sources.add("osm_extract");
                out.mappingsAdded++;
              }
            }
          } else {
            const t = cat.getType(a.type_id);
            if (!t.enabled) cat.updateType(a.type_id, { enabled: true });
            out.enabled.push(a.type_id);
            const have = new Set(t.templates.map((x) => x.template.toLowerCase()));
            for (const q of a.web_queries) {
              if (have.has(q.toLowerCase())) continue;
              cat.addTemplate(a.type_id, { template: q });
              have.add(q.toLowerCase());
              out.templatesAdded++;
            }
          }
        }
      });
    } catch (e) {
      // nothing was saved: say so, with the item that failed
      const failed = out.created.length + out.enabled.length;
      if (e instanceof ServiceError) {
        throw new ServiceError(e.kind, `${e.message} — nothing was saved`, {
          ...(e.fields ? { fields: e.fields } : {}),
          details: { ...(e.details ?? {}), failedItem: failed, saved: [] },
        });
      }
      throw e;
    }
    if (sources.size > 0) note(cat.requestReclassify([...sources]).reclassify);
    return out;
  }
}
