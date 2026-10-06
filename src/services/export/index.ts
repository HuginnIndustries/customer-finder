// spec-M28 services/export — CSV of prospects and contacts (RFC 4180, CRLF, optional BOM, formula guard) and the
// versioned JSON envelope for one or all prospects (spec-R097, R098, §Export formats). Trashed rows are excluded
// unless requested. A01 columns `sources` / `licence` and the `attribution` array are filled from the linked source
// records; the OSM share-alike notice and `excludeOsmValues` are completed at MS18. Layer S0.
import { z } from "zod";
import { ServiceError } from "../../domain/model/index.js";
import { csvWrite } from "../../domain/text/index.js";
import type { Clock } from "../../ports/clock.js";
import type { ContactRow, OutreachRow, ProspectRow, ProspectSourceRow, Store } from "../../ports/store.js";

export const PROSPECT_CSV_COLUMNS = [
  "id",
  "name",
  "type",
  "status",
  "location",
  "website",
  "calendar_feed_url",
  "main_email",
  "main_phone",
  "address",
  "description",
  "event_name",
  "event_date",
  "event_date_text",
  "provenance",
  "notes",
  "created_at",
  "updated_at",
  "trashed_at",
  "sources",
  "licence",
] as const;

export const CONTACT_CSV_COLUMNS = [
  "id",
  "prospect_id",
  "prospect_name",
  "name",
  "title",
  "email",
  "phone",
  "provenance",
  "verified",
  "is_primary",
  "source_url",
  "notes",
  "created_at",
  "updated_at",
] as const;

export const EXPORT_FORMAT = "customer-finder-export";
export const EXPORT_VERSION = 1;
const BOM = "\uFEFF";

export interface RecordRef {
  source: string;
  key: string;
  vintage: string | null;
  licence: string;
}

export interface AttributionEntry {
  source: string;
  text: string;
  url: string | null;
  licence: string;
  data_timestamp: string | null;
}

const nul = <T extends z.ZodType>(t: T) => t.nullable();
export const ExportEnvelopeSchema = z.strictObject({
  format: z.literal(EXPORT_FORMAT),
  version: z.literal(EXPORT_VERSION),
  exported_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  app_version: z.string(),
  attribution: z.array(
    z.strictObject({
      source: z.string(),
      text: z.string(),
      url: nul(z.string()),
      licence: z.string(),
      data_timestamp: nul(z.string()),
    }),
  ),
  prospects: z.array(
    z
      .object({
        id: z.number().int(),
        name: z.string(),
        type: z.string(),
        status: z.string(),
        provenance: z.string(),
        field_sources: z.record(z.string(), z.string()),
        records: z.array(z.strictObject({ source: z.string(), key: z.string(), vintage: nul(z.string()) })),
        contacts: z.array(z.object({ id: z.number().int(), name: z.string() }).loose()),
        outreach: z.array(z.object({ id: z.number().int(), status: z.string() }).loose()),
        sources: z.array(z.object({ url: z.string() }).loose()),
      })
      .loose(),
  ),
});
export type ExportEnvelope = z.infer<typeof ExportEnvelopeSchema>;

function prospectColumns(p: ProspectRow) {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    status: p.status,
    location: p.location,
    website: p.website,
    calendar_feed_url: p.calendarFeedUrl,
    main_email: p.mainEmail,
    main_phone: p.mainPhone,
    address: p.address,
    description: p.description,
    event_name: p.eventName,
    event_date: p.eventDate,
    event_date_text: p.eventDateText,
    provenance: p.provenance,
    notes: p.notes,
    created_at: p.createdAt,
    updated_at: p.updatedAt,
    trashed_at: p.deletedAt,
  };
}

function contactColumns(c: ContactRow) {
  return {
    id: c.id,
    prospect_id: c.prospectId,
    name: c.name,
    title: c.title,
    email: c.email,
    phone: c.phone,
    provenance: c.provenance,
    verified: c.verified ? 1 : 0,
    is_primary: c.isPrimary ? 1 : 0,
    source_url: c.sourceUrl,
    notes: c.notes,
    created_at: c.createdAt,
    updated_at: c.updatedAt,
  };
}

function outreachColumns(o: OutreachRow) {
  return {
    id: o.id,
    prospect_id: o.prospectId,
    contact_id: o.contactId,
    recipient_name: o.recipientName,
    recipient_email: o.recipientEmail,
    subject: o.subject,
    body: o.body,
    status: o.status,
    origin: o.origin,
    prompt_version: o.promptVersion,
    sent_at: o.sentAt,
    notes: o.notes,
    created_at: o.createdAt,
    updated_at: o.updatedAt,
  };
}

function sourceColumns(s: ProspectSourceRow) {
  return {
    url: s.url,
    title: s.title,
    snippet: s.snippet,
    kind: s.kind,
    provider: s.provider,
    search_run_id: s.searchRunId,
    retrieved_at: s.retrievedAt,
  };
}

export class ExportService {
  constructor(protected readonly deps: { store: Store; clock: Clock; appVersion: string }) {}

  protected prospects(includeTrashed: boolean): ProspectRow[] {
    const out: ProspectRow[] = [];
    let before: { createdAt: string; id: number } | undefined;
    for (;;) {
      const page = this.deps.store.repos.prospects.list({
        trashed: includeTrashed ? "include" : "exclude",
        limit: 500,
        ...(before ? { before } : {}),
      });
      out.push(...page);
      if (page.length < 500) return out;
      const last = page[page.length - 1] as ProspectRow;
      before = { createdAt: last.createdAt, id: last.id };
    }
  }

  /** Record references behind a prospect, with vintage and licence (A01). */
  recordRefs(prospectId: number): RecordRef[] {
    const repos = this.deps.store.repos;
    const licences = new Map(repos.sources.list().map((s) => [s.id, s.licence]));
    return repos.prospects.recordsOf(prospectId).map((l) => {
      const rec = repos.records.get(l.recordId);
      const run = rec ? repos.importRuns.get(rec.importRunId) : null;
      return {
        source: l.sourceId,
        key: l.sourceKey,
        vintage: run?.vintage ?? null,
        licence: licences.get(l.sourceId) ?? "",
      };
    });
  }

  protected sourcesCell(refs: readonly RecordRef[]): string {
    return refs.map((r) => `${r.source}:${r.key}`).join("; ");
  }

  protected licenceCell(refs: readonly RecordRef[]): string {
    return [...new Set(refs.map((r) => r.licence).filter((l) => l !== ""))].join("; ");
  }

  /** `prospects.csv` (§Export formats). */
  prospectsCsv(opts: { includeTrashed?: boolean; bom?: boolean } = {}): string {
    const rows: (string | number | null)[][] = [[...PROSPECT_CSV_COLUMNS]];
    for (const p of this.prospects(opts.includeTrashed ?? false)) {
      const refs = this.recordRefs(p.id);
      const c = this.csvProspect(p, refs);
      rows.push(PROSPECT_CSV_COLUMNS.map((k) => (c as Record<string, string | number | null>)[k] ?? null));
    }
    return (opts.bom ? BOM : "") + csvWrite(rows);
  }

  protected csvProspect(p: ProspectRow, refs: readonly RecordRef[]): Record<string, string | number | null> {
    return { ...prospectColumns(p), sources: this.sourcesCell(refs), licence: this.licenceCell(refs) };
  }

  /** `contacts.csv` (§Export formats): contacts of active prospects (all with `includeTrashed`). */
  contactsCsv(opts: { includeTrashed?: boolean; bom?: boolean } = {}): string {
    const rows: (string | number | null)[][] = [[...CONTACT_CSV_COLUMNS]];
    for (const p of this.prospects(opts.includeTrashed ?? false)) {
      for (const c of this.deps.store.repos.contacts.listFor(p.id)) {
        const cc: Record<string, string | number | null> = { ...contactColumns(c), prospect_name: p.name };
        rows.push(CONTACT_CSV_COLUMNS.map((k) => cc[k] ?? null));
      }
    }
    return (opts.bom ? BOM : "") + csvWrite(rows);
  }

  /** JSON envelope for one prospect (404 when unknown or trashed unless `includeTrashed`). */
  prospectJson(id: number, opts: { includeTrashed?: boolean } = {}): ExportEnvelope {
    const p = this.deps.store.repos.prospects.get(id, { includeTrashed: opts.includeTrashed ?? false });
    if (!p) throw new ServiceError("not_found", "Prospect not found");
    return this.envelope([p]);
  }

  /** JSON envelope for every active prospect (all with `includeTrashed`). */
  allJson(opts: { includeTrashed?: boolean } = {}): ExportEnvelope {
    return this.envelope(this.prospects(opts.includeTrashed ?? false));
  }

  protected envelope(ps: readonly ProspectRow[]): ExportEnvelope {
    const repos = this.deps.store.repos;
    const usedSources = new Set<string>();
    const prospects = ps.map((p) => {
      const refs = this.recordRefs(p.id);
      for (const r of refs) usedSources.add(r.source);
      return {
        ...this.jsonProspect(p, refs),
        field_sources: { ...p.fieldSources },
        records: refs.map((r) => ({ source: r.source, key: r.key, vintage: r.vintage })),
        contacts: repos.contacts.listFor(p.id).map(contactColumns),
        outreach: repos.outreach.listFor(p.id).map(outreachColumns),
        sources: repos.prospects.sourcesOf(p.id).map(sourceColumns),
      };
    });
    return {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exported_at: this.deps.clock.nowIso(),
      app_version: this.deps.appVersion,
      attribution: this.attribution(usedSources),
      prospects: prospects as unknown as ExportEnvelope["prospects"],
    };
  }

  protected jsonProspect(p: ProspectRow, _refs: readonly RecordRef[]): Record<string, unknown> {
    return prospectColumns(p);
  }

  /** One attribution entry per source with data in the export, with its newest data timestamp. */
  attribution(sourceIds: ReadonlySet<string>): AttributionEntry[] {
    const repos = this.deps.store.repos;
    return repos.sources
      .list()
      .filter((s) => sourceIds.has(s.id))
      .map((s) => {
        const runs = repos.importRuns.list({ sourceId: s.id, limit: 200 }).filter((r) => r.status === "succeeded");
        const ts =
          runs
            .map((r) => r.dataTimestamp ?? r.vintage)
            .filter((x): x is string => !!x)
            .sort()
            .at(-1) ?? null;
        return {
          source: s.id,
          text: s.attributionText ?? s.title,
          url: s.attributionUrl,
          licence: s.licence,
          data_timestamp: ts,
        };
      });
  }
}
