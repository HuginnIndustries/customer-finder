// spec-M26 services/pipeline — list / filter / stats / get / patch / manual add of prospects (spec-R090…R094; SM1).
// Trashed prospects are invisible to every read path unless the caller asks for trash (spec-R094). Layer S0.
import { z } from "zod";
import { isRealIsoDate } from "../../domain/decode/index.js";
import { resolveProspectKey } from "../../domain/dedupe/index.js";
import type { ProspectStatus } from "../../domain/model/index.js";
import { PROSPECT_STATUSES, prospectTransition, ServiceError } from "../../domain/model/index.js";
import { normaliseWebsite } from "../../domain/url/index.js";
import type { Clock } from "../../ports/clock.js";
import type {
  ContactRow,
  OutreachRow,
  ProspectRecordLink,
  ProspectRow,
  ProspectSourceRow,
  Store,
} from "../../ports/store.js";

export const WEBSITE_INVALID_MESSAGE = "Website is not a valid http(s) URL";
export const FEED_INVALID_MESSAGE = "Feed URL is not a valid http(s) URL";
export const TRASHED_FROZEN_MESSAGE = "This prospect is in the trash — restore it first";
export const NOT_FOUND_MESSAGE = "Prospect not found";

export interface ProspectDetail {
  prospect: ProspectRow;
  contacts: ContactRow[];
  outreach: OutreachRow[];
  sources: ProspectSourceRow[];
  records: ProspectRecordLink[];
}

export interface ListFilter {
  status?: ProspectStatus;
  type?: string;
  q?: string;
  trashed?: "exclude" | "only" | "include";
  limit?: number;
  before?: { createdAt: string; id: number };
}

const opt = (max: number) => z.string().max(max).nullable().optional();
const PatchSchema = z.strictObject({
  status: z.enum(PROSPECT_STATUSES).optional(),
  notes: opt(10_000),
  website: opt(2_000),
  calendarFeedUrl: opt(2_000),
  name: z.string().trim().min(1).max(300).optional(),
  type: z.string().min(1).max(40).optional(),
  location: opt(300),
  description: opt(5_000),
  eventName: opt(300),
  eventDate: opt(10),
  eventDateText: opt(300),
});
export type ProspectPatch = z.input<typeof PatchSchema>;

const ManualSchema = z.strictObject({
  name: z.string().trim().min(1).max(300),
  type: z.string().min(1).max(40).default("other"),
  location: opt(300),
  description: opt(5_000),
  website: opt(2_000),
  calendarFeedUrl: opt(2_000),
  mainEmail: opt(300),
  mainPhone: opt(100),
  address: opt(500),
  notes: opt(10_000),
  eventName: opt(300),
  eventDate: opt(10),
  eventDateText: opt(300),
});

function fieldsOf(e: z.ZodError) {
  return e.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
}

const blank = (v: string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  const t = v.trim();
  return t === "" ? null : t;
};

/** spec-R093: website / feed edits are normalised (scheme and host lower-cased) and validated before writing. */
export function normaliseUrlField(v: string | null | undefined, field: string, message: string): string | null {
  const s = blank(v);
  if (s === null) return null;
  const r = normaliseWebsite(s);
  if (!r.ok) throw new ServiceError("validation", message, { fields: [{ path: field, message }] });
  return r.url.href;
}

export class PipelineService {
  constructor(private readonly deps: { store: Store; clock: Clock }) {}

  list(f: ListFilter = {}): ProspectRow[] {
    const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
    const q: Parameters<Store["repos"]["prospects"]["list"]>[0] = { limit, trashed: f.trashed ?? "exclude" };
    if (f.status) q.status = f.status;
    if (f.type) q.type = f.type;
    if (f.q) q.q = f.q;
    if (f.before) q.before = f.before;
    return this.deps.store.repos.prospects.list(q);
  }

  /** Counts per status over active rows (spec-R091). */
  stats(): Record<ProspectStatus, number> {
    return this.deps.store.repos.prospects.stats();
  }

  /** 404 when unknown or trashed (unless `includeTrashed`). */
  getRow(id: number, opts: { includeTrashed?: boolean } = {}): ProspectRow {
    const p = this.deps.store.repos.prospects.get(id, { includeTrashed: opts.includeTrashed ?? false });
    if (!p) throw new ServiceError("not_found", NOT_FOUND_MESSAGE);
    return p;
  }

  get(id: number, opts: { includeTrashed?: boolean } = {}): ProspectDetail {
    const r = this.deps.store.repos;
    const prospect = this.getRow(id, opts);
    return {
      prospect,
      contacts: r.contacts.listFor(id),
      outreach: r.outreach.listFor(id),
      sources: r.prospects.sourcesOf(id),
      records: r.prospects.recordsOf(id),
    };
  }

  /** SM1 (spec-R090): any → any while active; a trashed row is frozen (409); same status is a no-op. */
  patch(id: number, input: unknown): ProspectRow {
    const parsed = PatchSchema.safeParse(input);
    if (!parsed.success)
      throw new ServiceError("validation", "Invalid prospect fields", { fields: fieldsOf(parsed.error) });
    const p = parsed.data;
    const current = this.getRow(id, { includeTrashed: true });
    if (current.deletedAt !== null) throw new ServiceError("conflict", TRASHED_FROZEN_MESSAGE);
    const patch: Partial<ProspectRow> = {};
    if (p.status !== undefined) {
      const t = prospectTransition(current.status, p.status, false);
      if (!t.ok) throw new ServiceError("validation", `Unknown status ${p.status}`);
      if (!t.noop) patch.status = p.status;
    }
    if (p.website !== undefined) patch.website = normaliseUrlField(p.website, "website", WEBSITE_INVALID_MESSAGE);
    if (p.calendarFeedUrl !== undefined) {
      patch.calendarFeedUrl = normaliseUrlField(p.calendarFeedUrl, "calendarFeedUrl", FEED_INVALID_MESSAGE);
    }
    if (p.type !== undefined) {
      if (!this.deps.store.repos.catalogue.listTypes().some((t) => t.id === p.type)) {
        throw new ServiceError("validation", `Unknown type ${p.type}`, {
          fields: [{ path: "type", message: "Unknown type" }],
        });
      }
      patch.type = p.type;
    }
    if (p.eventDate !== undefined) {
      const d = blank(p.eventDate);
      if (d !== null && !isRealIsoDate(d)) {
        throw new ServiceError("validation", "Event date must be YYYY-MM-DD", {
          fields: [{ path: "eventDate", message: "Use YYYY-MM-DD" }],
        });
      }
      patch.eventDate = d;
    }
    if (p.name !== undefined) patch.name = p.name.trim();
    for (const k of ["notes", "location", "description", "eventName", "eventDateText"] as const) {
      if (p[k] !== undefined) patch[k] = k === "notes" ? (p[k] ?? null) : blank(p[k]);
    }
    const changed = Object.entries(patch).filter(([k, v]) => (current as unknown as Record<string, unknown>)[k] !== v);
    if (changed.length === 0) return current;
    this.deps.store.repos.prospects.update(id, Object.fromEntries(changed), this.deps.clock.nowIso());
    return this.getRow(id);
  }

  /** Manual prospect (spec-R092): provenance `manual`; an existing dedupe key → 409 `{existingId}`. */
  create(input: unknown): ProspectRow {
    const parsed = ManualSchema.safeParse(input);
    if (!parsed.success) throw new ServiceError("validation", "Invalid prospect", { fields: fieldsOf(parsed.error) });
    const p = parsed.data;
    if (!this.deps.store.repos.catalogue.listTypes().some((t) => t.id === p.type)) {
      throw new ServiceError("validation", `Unknown type ${p.type}`, {
        fields: [{ path: "type", message: "Unknown type" }],
      });
    }
    const website = normaliseUrlField(p.website, "website", WEBSITE_INVALID_MESSAGE);
    const eventDate = blank(p.eventDate);
    if (eventDate !== null && !isRealIsoDate(eventDate)) {
      throw new ServiceError("validation", "Event date must be YYYY-MM-DD", {
        fields: [{ path: "eventDate", message: "Use YYYY-MM-DD" }],
      });
    }
    const location = blank(p.location);
    const prospects = this.deps.store.repos.prospects;
    const resolved = resolveProspectKey({ website, name: p.name, location }, (k) => prospects.findByDedupeKey(k));
    if (resolved.existing) {
      throw new ServiceError("duplicate", "A prospect with the same website or name already exists", {
        details: { existingId: resolved.existing.id },
      });
    }
    const dedupeKey = resolved.key;
    const id = this.deps.store.repos.prospects.insertIfNew(
      {
        name: p.name.trim(),
        type: p.type,
        location,
        description: blank(p.description),
        eventName: blank(p.eventName),
        eventDate,
        eventDateText: blank(p.eventDateText),
        website,
        calendarFeedUrl: normaliseUrlField(p.calendarFeedUrl, "calendarFeedUrl", FEED_INVALID_MESSAGE),
        mainEmail: blank(p.mainEmail),
        mainPhone: blank(p.mainPhone),
        address: blank(p.address),
        provenance: "manual",
        fieldSources: {},
        searchRunId: null,
        notes: p.notes ?? null,
        dedupeKey,
      },
      this.deps.clock.nowIso(),
    );
    if (id === null) {
      const existing = this.deps.store.repos.prospects.findByDedupeKey(dedupeKey);
      throw new ServiceError("duplicate", "A prospect with the same website or name already exists", {
        details: { existingId: existing?.id ?? null },
      });
    }
    return this.getRow(id);
  }
}
