// spec-M28 services/export — CSV of prospects and contacts (RFC 4180, CRLF, optional BOM, formula guard) and the
// versioned JSON envelope for one or all prospects (spec-R097, R098, §Export formats). Trashed rows are excluded
// unless requested. A01: columns `sources` / `licence` and the `attribution` array from the linked source records;
// (MS18) the ODbL notice and the `<name>.ATTRIBUTION.txt` text for exports with OSM-derived values (spec-R253) and the
// `excludeOsmValues` option, which blanks every cell whose `field_sources` source is OSM while keeping the record
// references (spec-R254). Layer S0.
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
  // A05 §9.3 (spec-R277): appended last, so readers of the v1 column order keep working
  "created_via",
  // PR #2 review P2-2: who edited the row last (app / agent; empty = not edited), appended after created_via
  "updated_via",
] as const;

export const EXPORT_FORMAT = "customer-finder-export";
export const EXPORT_VERSION = 1;
const BOM = "\uFEFF";

export const ODBL_WARNING =
  "Sharing this file outside your organisation makes it an ODbL database: keep the licence notice and share alike";
export const ODBL_STATEMENT = "© OpenStreetMap contributors, ODbL 1.0, https://www.openstreetmap.org/copyright";
const OSM_SOURCE_IDS: ReadonlySet<string> = new Set(["osm_extract", "osm_overpass"]);

export interface ExportOptions {
  includeTrashed?: boolean;
  bom?: boolean;
  /** Blank every cell whose `field_sources` source is OSM; record references stay (spec-R254). */
  excludeOsmValues?: boolean;
}

/** What the caller shows / writes before an export (spec-R253): `null`s when the export carries no OSM value. */
export interface ExportNotice {
  containsOsm: boolean;
  warning: string | null;
  /** Content of `<name>.ATTRIBUTION.txt` (CLI writes it beside the file; the UI offers it with the download). */
  attributionFile: string | null;
}

/** Prospect fields `field_sources_json` names → export columns. */
const FIELD_COLUMNS: Readonly<Record<string, string>> = {
  name: "name",
  location: "location",
  website: "website",
  main_phone: "main_phone",
  main_email: "main_email",
  address: "address",
  description: "description",
};

function osmFields(p: ProspectRow): string[] {
  return Object.entries(p.fieldSources)
    .filter(([f, src]) => OSM_SOURCE_IDS.has(src) && FIELD_COLUMNS[f] !== undefined)
    .map(([f]) => FIELD_COLUMNS[f] as string);
}

function blankOsm<T extends Record<string, unknown>>(row: T, p: ProspectRow, on: boolean | undefined): T {
  if (!on) return row;
  const out: Record<string, unknown> = { ...row };
  for (const col of osmFields(p)) if (col in out) out[col] = col === "name" ? "" : null;
  return out as T;
}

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
    // JSON only: not in PROSPECT_CSV_COLUMNS (A05 §9.3 names contacts.csv and the JSON arrays)
    created_via: p.createdVia,
    updated_via: p.updatedVia,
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
    created_via: c.createdVia,
    updated_via: c.updatedVia,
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
    created_via: o.createdVia,
    updated_via: o.updatedVia,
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
  prospectsCsv(opts: ExportOptions = {}): string {
    const rows: (string | number | null)[][] = [[...PROSPECT_CSV_COLUMNS]];
    for (const p of this.prospects(opts.includeTrashed ?? false)) {
      const refs = this.recordRefs(p.id);
      const c = blankOsm(this.csvProspect(p, refs), p, opts.excludeOsmValues);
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
  prospectJson(id: number, opts: Omit<ExportOptions, "bom"> = {}): ExportEnvelope {
    const p = this.deps.store.repos.prospects.get(id, { includeTrashed: opts.includeTrashed ?? false });
    if (!p) throw new ServiceError("not_found", "Prospect not found");
    return this.envelope([p], opts.excludeOsmValues ?? false);
  }

  /** JSON envelope for every active prospect (all with `includeTrashed`). */
  allJson(opts: Omit<ExportOptions, "bom"> = {}): ExportEnvelope {
    return this.envelope(this.prospects(opts.includeTrashed ?? false), opts.excludeOsmValues ?? false);
  }

  /**
   * The spec-R253 notice of an export: when any exported prospect carries an OSM-derived value (a `field_sources`
   * entry naming an OSM source, not blanked by `excludeOsmValues`) → the warning and the attribution-file text with
   * the export date and the newest OSM data timestamp; otherwise nulls. `prospectId` limits it to one prospect.
   */
  notice(opts: Omit<ExportOptions, "bom"> & { prospectId?: number } = {}): ExportNotice {
    const ps =
      opts.prospectId !== undefined
        ? [
            this.deps.store.repos.prospects.get(opts.prospectId, { includeTrashed: opts.includeTrashed ?? false }),
          ].filter((p): p is ProspectRow => p !== null)
        : this.prospects(opts.includeTrashed ?? false);
    const containsOsm = !opts.excludeOsmValues && ps.some((p) => osmFields(p).length > 0);
    if (!containsOsm) return { containsOsm: false, warning: null, attributionFile: null };
    const osm = this.attribution(new Set(OSM_SOURCE_IDS));
    const newest =
      osm
        .map((a) => a.data_timestamp)
        .filter((x): x is string => !!x)
        .sort()
        .at(-1) ?? "unknown";
    const lines = [
      ODBL_STATEMENT,
      `Exported: ${this.deps.clock.nowIso()}`,
      `OpenStreetMap data as of: ${newest}`,
      ODBL_WARNING,
      "",
    ];
    return { containsOsm: true, warning: ODBL_WARNING, attributionFile: lines.join("\n") };
  }

  protected envelope(ps: readonly ProspectRow[], excludeOsmValues = false): ExportEnvelope {
    const repos = this.deps.store.repos;
    const usedSources = new Set<string>();
    const prospects = ps.map((p) => {
      const refs = this.recordRefs(p.id);
      for (const r of refs) usedSources.add(r.source);
      return {
        ...blankOsm(this.jsonProspect(p, refs), p, excludeOsmValues),
        field_sources: { ...p.fieldSources },
        records: refs.map((r) => ({ source: r.source, key: r.key, vintage: r.vintage })),
        contacts: repos.contacts.listFor(p.id).map(contactColumns),
        outreach: repos.outreach.listFor(p.id).map(outreachColumns),
        sources: repos.prospects.sourcesOf(p.id).map(sourceColumns),
      };
    });
    const attribution = this.attribution(usedSources);
    // spec-R253 (c): the ODbL statement and notice in the envelope when OSM values are exported
    const osmValues = !excludeOsmValues && ps.some((p) => osmFields(p).length > 0);
    for (const a of attribution) {
      if (OSM_SOURCE_IDS.has(a.source) && osmValues) a.text = `${ODBL_STATEMENT}. ${ODBL_WARNING}`;
    }
    return {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exported_at: this.deps.clock.nowIso(),
      app_version: this.deps.appVersion,
      attribution,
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
