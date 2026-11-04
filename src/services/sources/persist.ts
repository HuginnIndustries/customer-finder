// spec-M47 services/sources — persistence of merged record groups as prospects (spec-R204, R209…R211), shared by the
// sources-mode run, records-browser promotion and the CSV import (spec-M49). All functions run inside the caller's
// transaction (`UnitOfWork`). Source records are never modified here (spec-R254).
import { contactDedupeKey, prospectDedupeKey, resolveProspectKey } from "../../domain/dedupe/index.js";
import type { CreatedVia, NormalisedRecord, SourceId } from "../../domain/model/index.js";
import {
  type MergeInput,
  mergeGroup,
  type ProspectDraft,
  recordAddress,
  recordLocation,
} from "../../domain/records/index.js";
import type { ProspectRow, SourceRow, UnitOfWork } from "../../ports/store.js";

export interface GroupMember {
  recordId: number;
  record: NormalisedRecord;
}

/** Short source names used in prospect descriptions (`"<source>: <codes label>"`, spec §Source planner). */
export const SOURCE_SHORT_TITLES: Readonly<Record<SourceId, string>> = {
  csv_import: "Imported list",
  nces_ccd: "NCES CCD",
  nces_pss: "NCES PSS",
  ipeds_hd: "IPEDS",
  irs_bmf: "IRS EO BMF",
  usgs_structures: "USGS Structures",
  npi_registry: "NPI Registry",
  osm_extract: "OpenStreetMap",
  osm_overpass: "OpenStreetMap",
};

/** Field precedence per source (`sources.precedence`, lower wins; spec-R204). */
export function precedenceOf(sources: readonly SourceRow[]): Map<string, number> {
  return new Map(sources.map((s) => [s.id, s.precedence]));
}

/** The merged prospect draft of a group (primary = highest precedence, ties → lowest record id; review F20). */
export function draftOf(
  members: readonly GroupMember[],
  type: string,
  precedence: ReadonlyMap<string, number>,
): ProspectDraft {
  const inputs: MergeInput[] = members.map((m) => {
    const label = m.record.codesText.trim();
    const mi: MergeInput = {
      recordId: m.recordId,
      record: m.record,
      precedence: precedence.get(m.record.sourceId) ?? 50,
      sourceTitle: SOURCE_SHORT_TITLES[m.record.sourceId] ?? m.record.sourceId,
    };
    if (label) mi.codesLabel = label;
    return mi;
  });
  const d = mergeGroup(inputs, type);
  // a user list carries no code label: no description from it
  if (
    d.field_sources.description === "csv_import" &&
    !inputs.some((i) => i.record.sourceId === "csv_import" && i.codesLabel)
  ) {
    d.description = null;
    delete d.field_sources.description;
  }
  return d;
}

export type InsertOutcome =
  | { kind: "inserted"; prospectId: number; draft: ProspectDraft }
  | { kind: "duplicate"; prospectId: number; trashed: boolean; draft: ProspectDraft };

export function dedupeKeyOf(d: Pick<ProspectDraft, "website" | "name" | "location">): string {
  return prospectDedupeKey({ website: d.website, name: d.name, location: d.location });
}

/** `INSERT … ON CONFLICT(dedupe_key) DO NOTHING`, then the record links and dataset details (spec-R204, R210). */
export function insertGroup(
  tx: UnitOfWork,
  members: readonly GroupMember[],
  type: string,
  precedence: ReadonlyMap<string, number>,
  at: string,
  opts: { searchRunId?: number | null; dedupeKey?: string; createdVia?: CreatedVia } = {},
): InsertOutcome {
  const draft = draftOf(members, type, precedence);
  // D045: the website key is name-gated — a holder of another name is a different organisation on a shared host,
  // so the prospect is stored under its name key instead.
  let dedupeKey: string;
  if (opts.dedupeKey !== undefined) dedupeKey = opts.dedupeKey;
  else {
    const resolved = resolveProspectKey(draft, (k) => tx.prospects.findByDedupeKey(k));
    if (resolved.existing)
      return {
        kind: "duplicate",
        prospectId: resolved.existing.id,
        trashed: resolved.existing.deletedAt !== null,
        draft,
      };
    dedupeKey = resolved.key;
  }
  const id = tx.prospects.insertIfNew(
    {
      name: draft.name,
      type,
      location: draft.location,
      description: draft.description,
      eventName: null,
      eventDate: null,
      eventDateText: null,
      website: draft.website,
      calendarFeedUrl: null,
      mainEmail: draft.main_email,
      mainPhone: draft.main_phone,
      address: draft.address,
      provenance: draft.provenance,
      fieldSources: { ...draft.field_sources },
      searchRunId: opts.searchRunId ?? null,
      dedupeKey,
      // A05 review R4: rows an MCP-run CSV import creates are marked like any other agent-created row
      ...(opts.createdVia ? { createdVia: opts.createdVia } : {}),
    },
    at,
  );
  if (id === null) {
    const hit = tx.prospects.findByDedupeKey(dedupeKey);
    return { kind: "duplicate", prospectId: hit?.id ?? -1, trashed: hit?.deletedAt !== null, draft };
  }
  tx.prospects.linkRecords(id, draft.records, at);
  attachRecordDetails(tx, id, members, at, opts.createdVia ? { createdVia: opts.createdVia } : {});
  return { kind: "inserted", prospectId: id, draft };
}

/** Public page of a record when the source has one (dataset contact `source_url`, spec-R210). */
export function publicPageOf(r: NormalisedRecord): string | null {
  const p = r.extra?.publicPage;
  return typeof p === "string" && /^https:\/\//.test(p) ? p : null;
}

/**
 * Dataset contacts (spec-R210): every record that names a person (IPEDS chief executive, NPI authorized official,
 * Form 990-N principal officer, a CSV contact column) gives a contact with provenance `dataset`, `verified = 0`,
 * inserted only when its dedupe key is new — an existing (e.g. manual) contact is never touched. Record phone / email
 * go to `main_phone` / `main_email` only where null (spec-R076/R078).
 */
export function attachRecordDetails(
  tx: UnitOfWork,
  prospectId: number,
  members: readonly GroupMember[],
  at: string,
  opts: { createdVia?: CreatedVia } = {},
): number {
  let inserted = 0;
  for (const m of members) {
    const name = m.record.contactName?.trim();
    if (!name) continue;
    const title = m.record.contactTitle?.trim() || null;
    const key = contactDedupeKey({ email: null, name, title });
    if (tx.contacts.findByKey(prospectId, key)) continue;
    tx.contacts.insert(
      {
        prospectId,
        name,
        title,
        email: null,
        phone: null,
        provenance: "dataset",
        sourceUrl: publicPageOf(m.record),
        verified: false,
        isPrimary: false,
        notes: null,
        dedupeKey: key,
        ...(opts.createdVia ? { createdVia: opts.createdVia } : {}),
      },
      at,
    );
    inserted++;
  }
  const p = tx.prospects.get(prospectId, { includeTrashed: true });
  if (p) fillNullFields(tx, p, members, at, ["main_phone", "main_email"], opts);
  return inserted;
}

type Fillable = "website" | "main_phone" | "main_email" | "address" | "location";
const COLUMN: Record<Fillable, keyof ProspectRow> = {
  website: "website",
  main_phone: "mainPhone",
  main_email: "mainEmail",
  address: "address",
  location: "location",
};

/** Fills only null prospect fields from records (best precedence first); records the winning source per field. */
export function fillNullFields(
  tx: UnitOfWork,
  p: ProspectRow,
  members: readonly GroupMember[],
  at: string,
  fields: readonly Fillable[] = ["website", "main_phone", "main_email", "address", "location"],
  opts: { createdVia?: CreatedVia } = {},
): string[] {
  const value = (r: NormalisedRecord, f: Fillable): string | null => {
    switch (f) {
      case "website":
        return r.website ?? null;
      case "main_phone":
        return r.phone ?? null;
      case "main_email":
        return r.email ?? null;
      case "address":
        return recordAddress(r);
      case "location":
        return recordLocation(r);
    }
  };
  const patch: Partial<ProspectRow> = {};
  const sources = { ...p.fieldSources };
  const filled: string[] = [];
  for (const f of fields) {
    if (p[COLUMN[f]] !== null) continue;
    for (const m of members) {
      const v = value(m.record, f);
      if (v) {
        (patch as Record<string, unknown>)[COLUMN[f]] = v;
        // A05 review R4: a value an MCP-run import fills in is agent-written (`field_sources[f] = "agent"`), so the
        // `plan` warning about agent-set websites sees it on a prospect the app created
        sources[f] = opts.createdVia === "agent" ? "agent" : m.record.sourceId;
        filled.push(f);
        break;
      }
    }
  }
  if (filled.length === 0) return filled;
  patch.fieldSources = sources;
  // PR #2 review P2-2: an MCP-run import that fills a prospect's fields is an agent edit of that row
  if (opts.createdVia === "agent") patch.updatedVia = "agent";
  tx.prospects.update(p.id, patch, at);
  return filled;
}

/**
 * An existing active prospect behind a merge key: its records are linked (`merged`; `primary` only when it has none),
 * null fields filled, dataset contacts added (spec-R204, R076). Nothing is overwritten.
 */
export function mergeIntoExisting(
  tx: UnitOfWork,
  prospectId: number,
  members: readonly GroupMember[],
  at: string,
  opts: { createdVia?: CreatedVia } = {},
): string[] {
  const p = tx.prospects.get(prospectId);
  if (!p) return [];
  const hasPrimary = tx.prospects.recordsOf(prospectId).some((l) => l.role === "primary");
  tx.prospects.linkRecords(
    prospectId,
    members.map((m, i) => ({
      recordId: m.recordId,
      role: !hasPrimary && i === 0 ? ("primary" as const) : ("merged" as const),
    })),
    at,
  );
  const filled = fillNullFields(tx, p, members, at, undefined, opts);
  attachRecordDetails(tx, prospectId, members, at, opts);
  return filled;
}
