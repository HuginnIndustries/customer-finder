// spec-M26 services/pipeline — list / filter / stats / get / patch / manual add of prospects (spec-R090…R094; SM1).
// Trashed prospects are invisible to every read path unless the caller asks for trash (spec-R094). A05 (MS21a): the
// patch edits email / phone / address and records the editor in `field_sources` (spec-R275), the atomic note append
// (spec-R276), `created_via` on manual prospects (spec-R277) and agent evidence URLs as `page` sources (spec-R282).
// Layer S0.
import { z } from "zod";
import { isRealIsoDate } from "../../domain/decode/index.js";
import { resolveProspectKey } from "../../domain/dedupe/index.js";
import type { CreatedVia, FieldEditor, ProspectStatus } from "../../domain/model/index.js";
import {
  CREATED_VIA,
  editorShell,
  FIELD_EDITORS,
  FIELD_SOURCE_KEYS,
  PROSPECT_STATUSES,
  prospectTransition,
  ServiceError,
} from "../../domain/model/index.js";
import { appendNoteText, NOTE_MAX, normaliseEmail } from "../../domain/text/index.js";
import { normaliseWebsite } from "../../domain/url/index.js";
import type { Clock } from "../../ports/clock.js";
import type {
  ContactRow,
  OutreachRow,
  ProspectRecordLink,
  ProspectRow,
  ProspectSourceRow,
  Store,
  UnitOfWork,
} from "../../ports/store.js";

export const WEBSITE_INVALID_MESSAGE = "Website is not a valid http(s) URL";
export const FEED_INVALID_MESSAGE = "Feed URL is not a valid http(s) URL";
export const EMAIL_INVALID_MESSAGE = "Not a valid email address";
export const EVIDENCE_INVALID_MESSAGE = "Evidence URL is not a valid http(s) URL of at most 2 000 characters";
export const TRASHED_FROZEN_MESSAGE = "This prospect is in the trash — restore it first";
export const NOT_FOUND_MESSAGE = "Prospect not found";
/** spec-R276: the longest appended text (the note itself is capped at `NOTE_MAX`, domain/text). */
export const NOTE_APPEND_MAX = 5_000;
export const NOTE_TOO_LONG_MESSAGE = "The note would be longer than 10 000 characters — nothing was appended";
export const EVIDENCE_URL_MAX = 2_000;

export interface PatchOptions {
  /**
   * Who edits (spec-R275): `manual` (CLI, web; default) or `agent` (MCP). Recorded in `field_sources` and, when the
   * patch changes the row, in `updated_via` (`app` / `agent`, PR #2 review P2-2); nothing else.
   */
  editor?: FieldEditor;
  /** spec-R282: stored as a `page` source titled with the changed fields, in the same transaction. */
  evidenceUrl?: string | null;
}

export interface CreateOptions {
  /** spec-R277: `app` (default) or `agent`. */
  createdVia?: CreatedVia;
  /**
   * A05 §8.2 (MS21c): who supplied the values. When set, every given sourced field gets `field_sources[field] =
   * editor` (spec-R275's rule at insert); the MCP shell passes `agent`, so an agent-planted website is flagged by
   * `plan` (§7.4, §11 T3) like an agent-edited one. Unset (CLI, web): `field_sources` stays empty, as before.
   */
  editor?: FieldEditor;
  /** spec-R282: stored as a `page` source titled with the given fields, in the same transaction. */
  evidenceUrl?: string | null;
}

export interface EvidenceResult {
  /** False when the prospect already had this URL (insert-or-ignore on `(prospect_id, url)`). */
  added: boolean;
  source: ProspectSourceRow;
}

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
  mainEmail: opt(300),
  mainPhone: opt(100),
  address: opt(500),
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

/** spec-R275: an email edit is normalised (`normaliseEmail`); blank clears; anything else invalid → 422. */
export function normaliseEmailField(v: string | null | undefined, field = "mainEmail"): string | null {
  const s = blank(v);
  if (s === null) return null;
  const e = normaliseEmail(s);
  if (e === null) {
    throw new ServiceError("validation", EMAIL_INVALID_MESSAGE, {
      fields: [{ path: field, message: "Invalid email" }],
    });
  }
  return e;
}

/** spec-R282: a valid http(s) URL of at most 2 000 characters (website normalisation), else 422 on `evidenceUrl`. */
export function normaliseEvidenceUrl(v: unknown): string {
  const invalid = () =>
    new ServiceError("validation", EVIDENCE_INVALID_MESSAGE, {
      fields: [{ path: "evidenceUrl", message: EVIDENCE_INVALID_MESSAGE }],
    });
  if (typeof v !== "string" || v.length > EVIDENCE_URL_MAX) throw invalid();
  const r = normaliseWebsite(v);
  if (!r.ok || r.url.href.length > EVIDENCE_URL_MAX) throw invalid();
  return r.url.href;
}

function editorOf(v: unknown): FieldEditor {
  if (v === undefined) return "manual";
  if (!(FIELD_EDITORS as readonly unknown[]).includes(v)) {
    throw new ServiceError("validation", "editor must be manual or agent", {
      fields: [{ path: "editor", message: "Invalid" }],
    });
  }
  return v as FieldEditor;
}

function createdViaOf(v: unknown): CreatedVia {
  if (v === undefined) return "app";
  if (!(CREATED_VIA as readonly unknown[]).includes(v)) {
    throw new ServiceError("validation", "createdVia must be app or agent", {
      fields: [{ path: "createdVia", message: "Invalid" }],
    });
  }
  return v as CreatedVia;
}

/**
 * spec-R275: each changed field's `field_sources` entry becomes the editor; a field cleared to null loses its entry.
 * Returns null when no sourced field changed.
 */
export function editedFieldSources(
  current: Record<string, string>,
  changed: readonly (readonly [string, unknown])[],
  editor: FieldEditor,
): Record<string, string> | null {
  const out = { ...current };
  let touched = false;
  for (const [field, value] of changed) {
    const key = (FIELD_SOURCE_KEYS as Readonly<Record<string, string>>)[field];
    if (key === undefined) continue;
    touched = true;
    if (value === null) delete out[key];
    else out[key] = editor;
  }
  return touched ? out : null;
}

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

  /**
   * SM1 (spec-R090): any → any while active; a trashed row is frozen (409); same status is a no-op. A05 spec-R275: the
   * email / phone / address fields, `field_sources[field] = editor` for every changed field (removed when cleared),
   * the dedupe key never recomputed; spec-R282: an optional evidence URL stored in the same transaction.
   */
  patch(id: number, input: unknown, opts: PatchOptions = {}): ProspectRow {
    const parsed = PatchSchema.safeParse(input);
    if (!parsed.success)
      throw new ServiceError("validation", "Invalid prospect fields", { fields: fieldsOf(parsed.error) });
    const p = parsed.data;
    const editor = editorOf(opts.editor);
    const evidence =
      opts.evidenceUrl === undefined || opts.evidenceUrl === null ? null : normaliseEvidenceUrl(opts.evidenceUrl);
    return this.deps.store.transaction((tx) => {
      const current = tx.prospects.get(id, { includeTrashed: true });
      if (!current) throw new ServiceError("not_found", NOT_FOUND_MESSAGE);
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
        if (!tx.catalogue.listTypes().some((t) => t.id === p.type)) {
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
      if (p.mainEmail !== undefined) patch.mainEmail = normaliseEmailField(p.mainEmail);
      if (p.name !== undefined) patch.name = p.name.trim();
      for (const k of [
        "notes",
        "location",
        "description",
        "eventName",
        "eventDateText",
        "mainPhone",
        "address",
      ] as const) {
        if (p[k] !== undefined) patch[k] = k === "notes" ? (p[k] ?? null) : blank(p[k]);
      }
      const changed = Object.entries(patch).filter(
        ([k, v]) => (current as unknown as Record<string, unknown>)[k] !== v,
      );
      const at = this.deps.clock.nowIso();
      if (changed.length > 0) {
        const update: Partial<ProspectRow> = Object.fromEntries(changed);
        const sources = editedFieldSources(current.fieldSources, changed, editor);
        if (sources !== null) update.fieldSources = sources;
        // PR #2 review P2-2: the row records which shell edited it last ("Edited by an agent")
        update.updatedVia = editorShell(editor);
        tx.prospects.update(id, update, at);
      }
      if (evidence !== null) {
        this.#addEvidence(
          tx,
          id,
          evidence,
          changed.map(([k]) => k),
          at,
        );
      }
      return tx.prospects.get(id) as ProspectRow;
    });
  }

  /**
   * spec-R276: appends `text` to the prospect's note in one store transaction (read-modify-write), separated by a
   * blank line (none when the note is empty). The text is 1…5 000 characters; a result over 10 000 characters is
   * refused (422), never truncated; a trashed prospect is frozen (409). `field_sources.notes` becomes the editor and
   * `updated_via` its shell (PR #2 review P2-2).
   */
  appendNote(id: number, text: string, editor: FieldEditor = "manual"): ProspectRow {
    const who = editorOf(editor);
    if (typeof text !== "string" || text.trim() === "" || text.length > NOTE_APPEND_MAX) {
      throw new ServiceError("validation", `The text must be 1 to ${NOTE_APPEND_MAX} characters`, {
        fields: [{ path: "text", message: `1 to ${NOTE_APPEND_MAX} characters` }],
      });
    }
    return this.deps.store.transaction((tx) => {
      const current = tx.prospects.get(id, { includeTrashed: true });
      if (!current) throw new ServiceError("not_found", NOT_FOUND_MESSAGE);
      if (current.deletedAt !== null) throw new ServiceError("conflict", TRASHED_FROZEN_MESSAGE);
      const next = appendNoteText(current.notes, text);
      if (next.length > NOTE_MAX) {
        throw new ServiceError("validation", NOTE_TOO_LONG_MESSAGE, {
          fields: [{ path: "text", message: NOTE_TOO_LONG_MESSAGE }],
          details: { current: current.notes?.length ?? 0, max: NOTE_MAX },
        });
      }
      tx.prospects.update(
        id,
        { notes: next, fieldSources: { ...current.fieldSources, notes: who }, updatedVia: editorShell(who) },
        this.deps.clock.nowIso(),
      );
      return tx.prospects.get(id) as ProspectRow;
    });
  }

  /**
   * spec-R282: an evidence URL behind edited fields, stored as a `prospect_sources` row (`kind 'page'`, `provider
   * 'agent'`, `title` = the field names) with insert-or-ignore on `(prospect_id, url)`. Invalid URL → 422; unknown
   * prospect → 404; trashed → 409.
   */
  addEvidence(prospectId: number, url: string, fields: readonly string[] = []): EvidenceResult {
    const href = normaliseEvidenceUrl(url);
    return this.deps.store.transaction((tx) => {
      const p = tx.prospects.get(prospectId, { includeTrashed: true });
      if (!p) throw new ServiceError("not_found", NOT_FOUND_MESSAGE);
      if (p.deletedAt !== null) throw new ServiceError("conflict", TRASHED_FROZEN_MESSAGE);
      return this.#addEvidence(tx, prospectId, href, fields, this.deps.clock.nowIso());
    });
  }

  #addEvidence(
    tx: UnitOfWork,
    prospectId: number,
    href: string,
    fields: readonly string[],
    at: string,
  ): EvidenceResult {
    const existing = tx.prospects.sourcesOf(prospectId).find((s) => s.url === href);
    if (existing) return { added: false, source: existing };
    const names = fields.filter((f) => typeof f === "string" && f.trim() !== "").map((f) => f.trim());
    tx.prospects.addSources(prospectId, null, [
      {
        url: href,
        title: names.length > 0 ? names.join(", ").slice(0, 500) : null,
        snippet: null,
        kind: "page",
        provider: "agent",
        retrievedAt: at,
      },
    ]);
    return { added: true, source: tx.prospects.sourcesOf(prospectId).find((s) => s.url === href) as ProspectSourceRow };
  }

  /**
   * Manual prospect (spec-R092): provenance `manual`; an existing dedupe key → 409 `{existingId}`. A05: `createdVia`
   * (spec-R277), the email normalised as in the patch (spec-R275) and an optional evidence URL (spec-R282).
   */
  create(input: unknown, opts: CreateOptions = {}): ProspectRow {
    const parsed = ManualSchema.safeParse(input);
    if (!parsed.success) throw new ServiceError("validation", "Invalid prospect", { fields: fieldsOf(parsed.error) });
    const p = parsed.data;
    const createdVia = createdViaOf(opts.createdVia);
    const evidence =
      opts.evidenceUrl === undefined || opts.evidenceUrl === null ? null : normaliseEvidenceUrl(opts.evidenceUrl);
    const mainEmail = normaliseEmailField(p.mainEmail);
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
    const at = this.deps.clock.nowIso();
    const values = {
      name: p.name.trim(),
      type: p.type,
      location,
      description: blank(p.description),
      eventName: blank(p.eventName),
      eventDate,
      eventDateText: blank(p.eventDateText),
      website,
      calendarFeedUrl: normaliseUrlField(p.calendarFeedUrl, "calendarFeedUrl", FEED_INVALID_MESSAGE),
      mainEmail,
      mainPhone: blank(p.mainPhone),
      address: blank(p.address),
      notes: p.notes ?? null,
    };
    // the given fields (a defaulted `type` is not given) carry the editor, when the shell names one (MS21c)
    const given = Object.keys(input as Record<string, unknown>);
    const fieldSources =
      opts.editor === undefined
        ? {}
        : (editedFieldSources(
            {},
            Object.entries(values).filter(([k, v]) => v !== null && given.includes(k)),
            editorOf(opts.editor),
          ) ?? {});
    const id = this.deps.store.transaction((tx) => {
      const newId = tx.prospects.insertIfNew(
        {
          ...values,
          provenance: "manual",
          fieldSources,
          searchRunId: null,
          dedupeKey,
          createdVia,
        },
        at,
      );
      if (newId !== null && evidence !== null) {
        const given = Object.entries(input as Record<string, unknown>)
          .filter(([, v]) => v !== null && v !== undefined && v !== "")
          .map(([k]) => k);
        this.#addEvidence(tx, newId, evidence, given, at);
      }
      return newId;
    });
    if (id === null) {
      const existing = this.deps.store.repos.prospects.findByDedupeKey(dedupeKey);
      throw new ServiceError("duplicate", "A prospect with the same website or name already exists", {
        details: { existingId: existing?.id ?? null },
      });
    }
    return this.getRow(id);
  }
}
