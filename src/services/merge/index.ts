// spec-M52 services/merge — merge one prospect into another (A05 §9.4; spec-R278, D057): in one store transaction the
// loser's contacts move (a contact whose dedupe key the keeper already has only fills that contact's null fields, its
// drafts are re-pointed to it and it is deleted; the keeper's primary stays, else the loser's becomes it), every
// outreach row moves, sources move insert-or-ignore on `(prospect_id, url)`, record links move as `merged`, the
// keeper's null fields are filled from the loser with their `field_sources` entries (differing values are reported,
// never overwritten), the notes record the merge (refused beyond 10 000 characters) and the loser goes to the trash as
// an empty shell. `dryRun` computes the same report and writes nothing. Layer S0: store + domain only — the running
// operation check (`prospectLock`) arrives as the injected `busy` predicate (the container wires it to the
// OperationManager, which is S0 too and therefore not importable here). Review R5: a folded duplicate contact's notes
// are appended to the kept contact's (refused beyond 10 000 characters), its `verified` flag carries over only when
// the kept contact holds the same email / phone (a phone compared by its letters and digits, case-folded — PR #3 final
// review R3-1, the Q2-1 rule of ContactsService.update), and each fold is listed in the report's warnings. PR #2
// review P2-4: a field filled from a prospect an MCP client created (`created_via = agent`) is recorded as
// agent-written, so the "an agent chose this website" warning of `plan contacts_find` survives the merge (an
// OSM-derived value keeps its source for the ODbL licence). P2-2: the keeper, the loser and every folded-into contact
// record the editor's shell in `updated_via`.
import type { FieldEditor } from "../../domain/model/index.js";
import {
  editorShell,
  FIELD_EDITORS,
  FIELD_SOURCE_KEYS,
  ServiceError,
  type SourcedProspectField,
} from "../../domain/model/index.js";
import { appendNoteText, NOTE_MAX, phoneAlphanumerics } from "../../domain/text/index.js";
import type { Clock } from "../../ports/clock.js";
import type { ContactRow, ProspectRow, Store, UnitOfWork } from "../../ports/store.js";

export const MERGE_RESTORE_NOTICE =
  "The merged prospect goes to the trash as an empty shell: restoring it does not undo the merge";
export const MERGE_SAME_MESSAGE = "A prospect cannot be merged into itself";
export const MERGE_TRASHED_MESSAGE = "Both prospects must be active — restore the trashed one first";
export const MERGE_BUSY_MESSAGE = "An operation is running on this prospect — wait for it to finish or cancel it";
export const MERGE_NOTE_TOO_LONG_MESSAGE =
  "The merged note would be longer than 10 000 characters — shorten one of the notes first";
export const MERGE_CONTACT_NOTE_TOO_LONG_MESSAGE =
  "A folded contact's notes would make the kept contact's notes longer than 10 000 characters — shorten them first";

/** The contact fields a folded duplicate fills on the kept contact when they are null there. */
const CONTACT_FILL = ["title", "email", "phone", "sourceUrl"] as const;
type ContactFill = (typeof CONTACT_FILL)[number];

/** One duplicate contact folded into a keeper contact (A05 review R5): what it carries over, what it leaves behind. */
interface ContactFold {
  from: ContactRow;
  into: ContactRow;
  /** Keeper-contact fields that are null and take the duplicate's value. */
  filled: ContactFill[];
  /** The kept contact's notes after the duplicate's notes are appended (null: no notes to carry). */
  notes: string | null;
  /** The duplicate's `verified` flag carries over (the kept contact then holds the same email / phone). */
  verified: boolean;
  /** The duplicate was verified but the kept contact holds a different email / phone: the flag is not carried. */
  verifiedDropped: boolean;
}

/**
 * Review R5: a duplicate folded into a keeper contact loses neither its notes (appended, refused beyond 10 000
 * characters like §9.2) nor its `verified` flag — the flag carries over only when every email / phone the duplicate
 * holds is the value the kept contact ends up with (verification attests those values, spec-R075). A phone is the
 * same when its letters and digits are, case-folded (PR #3 final review R3-1, the Q2-1 rule of ContactsService.update):
 * spacing and punctuation are formatting, but a vanity number's letters are part of it — `1-800-FLOWERS` folded into
 * `1-800-ATTACKR` (both the digits `1800`) does not carry the flag.
 */
function foldContact(from: ContactRow, into: ContactRow): ContactFold {
  const filled = CONTACT_FILL.filter((f) => into[f] === null && from[f] !== null && from[f] !== "");
  const email = into.email ?? from.email;
  const phone = into.phone ?? from.phone;
  let notes: string | null = null;
  if (from.notes !== null && from.notes.trim() !== "") {
    notes = appendNoteText(into.notes, from.notes);
    if (notes.length > NOTE_MAX) {
      throw new ServiceError("validation", MERGE_CONTACT_NOTE_TOO_LONG_MESSAGE, {
        fields: [{ path: "contacts", message: MERGE_CONTACT_NOTE_TOO_LONG_MESSAGE }],
        details: { contactId: into.id, foldedContactId: from.id, length: notes.length, max: NOTE_MAX },
      });
    }
  }
  const sameEmail = from.email === null || (email !== null && email.toLowerCase() === from.email.toLowerCase());
  const samePhone =
    from.phone === null || (phone !== null && phoneAlphanumerics(phone) === phoneAlphanumerics(from.phone));
  const attests = from.email !== null || from.phone !== null;
  const carry = from.verified && !into.verified && attests && sameEmail && samePhone;
  return { from, into, filled, notes, verified: carry, verifiedDropped: from.verified && !into.verified && !carry };
}

/** The merge report line of one fold (ids and field names only — no stored text). */
function foldWarning(f: ContactFold): string {
  const parts = [
    f.filled.length > 0 ? `filled ${f.filled.join(", ")}` : "no empty field to fill",
    f.notes !== null ? "its notes appended" : "no notes",
  ];
  if (f.verified) parts.push("verified flag carried over");
  else if (f.verifiedDropped)
    parts.push("verified flag dropped (the kept contact holds a different email or phone than the verified one)");
  return `Contact #${f.from.id} is the same person as #${f.into.id} and is folded into it: ${parts.join("; ")}`;
}

/** Sources whose per-field entry carries a licence (ODbL, spec-R253): a merge never rewrites them (P2-4). */
const LICENSED_FIELD_SOURCES: ReadonlySet<string> = new Set(["osm_extract", "osm_overpass"]);

/**
 * The `field_sources` entry a merge gives a keeper field filled from the loser: the loser's own entry — or `agent`
 * when an MCP client created the loser (PR #2 review P2-4: prospects_create, an MCP CSV import, an MCP promote), so
 * the R1 / R4 agent-website warning still fires on the keeper. A licensed (OSM) entry is kept as is: it names where
 * the value came from, not who chose it, and the export's ODbL notice depends on it.
 */
function filledEntry(loser: ProspectRow, key: string): string | undefined {
  const entry = loser.fieldSources[key];
  if (loser.createdVia !== "agent") return entry;
  return entry !== undefined && LICENSED_FIELD_SOURCES.has(entry) ? entry : "agent";
}

/** Fields compared and filled by a merge, in report order (status and notes are handled apart). */
export const MERGE_FIELDS = [
  "name",
  "type",
  "location",
  "description",
  "website",
  "calendarFeedUrl",
  "mainEmail",
  "mainPhone",
  "address",
  "eventName",
  "eventDate",
  "eventDateText",
] as const satisfies readonly SourcedProspectField[];
export type MergeField = (typeof MERGE_FIELDS)[number];

export interface MergeOptions {
  /** Compute the report, write nothing. */
  dryRun?: boolean;
  /** `manual` (CLI, web; default) or `agent` (MCP): the `field_sources.notes` value of the rewritten notes. */
  editor?: FieldEditor;
  /**
   * A further running-operation check besides the App's own (A05 review R16: an MCP dry run runs on a read App, whose
   * OperationManager is empty, so it also asks the write slot's App — the same refusal as the real merge).
   */
  busy?: (prospectId: number) => boolean;
}

export interface MergeReport {
  keepId: number;
  mergeId: number;
  dryRun: boolean;
  moved: {
    /** Contacts re-parented to the keeper. */
    contacts: number;
    /** Duplicates (same dedupe key) folded into a keeper contact and deleted. */
    contactsMergedInto: { from: number; into: number }[];
    outreach: number;
    sources: number;
    records: number;
  };
  /** Keeper fields that were null and now hold the loser's value. */
  filledFields: MergeField[];
  /** Fields where both had a different value: the keeper's is kept. */
  conflicts: { field: MergeField; kept: string; dropped: string }[];
  warnings: string[];
}

export interface MergeDeps {
  store: Store;
  clock: Clock;
  /** True while an operation holds the prospect's lock (`prospectLock`); absent = never busy. */
  busy?: (prospectId: number) => boolean;
}

interface Plan {
  report: MergeReport;
  keeper: ProspectRow;
  loser: ProspectRow;
  dups: ContactFold[];
  moves: { id: number; isPrimary: boolean }[];
  promote: number | null;
  keeperPatch: Partial<ProspectRow>;
  loserNotes: string;
  editor: FieldEditor;
}

function idOf(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new ServiceError("validation", `${path} must be a prospect id`, {
      fields: [{ path, message: "Invalid id" }],
    });
  }
  return v;
}

export class MergeService {
  constructor(private readonly deps: MergeDeps) {}

  /** spec-R278: merges `mergeId` into `keepId` (see the module comment); returns what moved, was filled or differs. */
  merge(keepId: number, mergeId: number, opts: MergeOptions = {}): MergeReport {
    const keep = idOf(keepId, "keepId");
    const drop = idOf(mergeId, "mergeId");
    const editor = opts.editor ?? "manual";
    if (!(FIELD_EDITORS as readonly unknown[]).includes(editor)) {
      throw new ServiceError("validation", "editor must be manual or agent", {
        fields: [{ path: "editor", message: "Invalid" }],
      });
    }
    if (keep === drop) {
      throw new ServiceError("validation", MERGE_SAME_MESSAGE, {
        fields: [{ path: "mergeId", message: MERGE_SAME_MESSAGE }],
      });
    }
    const dryRun = opts.dryRun === true;
    const busy = (id: number) => this.deps.busy?.(id) === true || opts.busy?.(id) === true;
    const run = (tx: UnitOfWork): MergeReport => {
      const plan = this.#plan(tx, keep, drop, editor, dryRun, busy);
      if (!dryRun) this.#apply(tx, plan);
      return plan.report;
    };
    // a dry run only reads (it also works on a read-only store); a merge is one BEGIN IMMEDIATE transaction
    return dryRun ? run(this.deps.store.repos) : this.deps.store.transaction(run);
  }

  #active(tx: UnitOfWork, id: number): ProspectRow {
    const p = tx.prospects.get(id, { includeTrashed: true });
    if (!p) throw new ServiceError("not_found", `Prospect #${id} not found`);
    if (p.deletedAt !== null)
      throw new ServiceError("conflict", MERGE_TRASHED_MESSAGE, { details: { prospectId: id } });
    return p;
  }

  #plan(
    tx: UnitOfWork,
    keepId: number,
    mergeId: number,
    editor: FieldEditor,
    dryRun: boolean,
    busy: (id: number) => boolean,
  ): Plan {
    const keeper = this.#active(tx, keepId);
    const loser = this.#active(tx, mergeId);
    for (const id of [keepId, mergeId]) {
      if (busy(id)) throw new ServiceError("operation_busy", MERGE_BUSY_MESSAGE, { details: { prospectId: id } });
    }

    // 1. contacts: dedupe by the stored contactDedupeKey (the upsertContacts rule), primary rule
    const kc = tx.contacts.listFor(keeper.id);
    const lc = tx.contacts.listFor(loser.id);
    const byKey = new Map(kc.map((c) => [c.dedupeKey, c]));
    const keeperHasPrimary = kc.some((c) => c.isPrimary);
    const dups: Plan["dups"] = [];
    const moves: Plan["moves"] = [];
    for (const c of lc) {
      const into = byKey.get(c.dedupeKey);
      if (into) dups.push(foldContact(c, into));
      else moves.push({ id: c.id, isPrimary: !keeperHasPrimary && c.isPrimary });
    }
    // a keeper without a primary takes the loser's — also when that person was folded into a keeper contact
    const loserPrimary = lc.find((c) => c.isPrimary);
    const promote =
      !keeperHasPrimary && loserPrimary ? (dups.find((d) => d.from.id === loserPrimary.id)?.into.id ?? null) : null;

    // 2.–4. outreach, sources, records: counted as they will move
    const outreach = tx.outreach.listFor(loser.id).length;
    const keeperUrls = new Set(tx.prospects.sourcesOf(keeper.id).map((s) => s.url));
    const sources = tx.prospects.sourcesOf(loser.id).filter((s) => !keeperUrls.has(s.url)).length;
    const keeperRecords = new Set(tx.prospects.recordsOf(keeper.id).map((l) => l.recordId));
    const records = tx.prospects.recordsOf(loser.id).filter((l) => !keeperRecords.has(l.recordId)).length;

    // 5. fields: the keeper's non-null values win; nulls filled with the loser's value and field_sources entry
    const keeperPatch: Partial<ProspectRow> = {};
    const fieldSources = { ...keeper.fieldSources };
    const filledFields: MergeField[] = [];
    const conflicts: MergeReport["conflicts"] = [];
    for (const f of MERGE_FIELDS) {
      const kept = keeper[f];
      const dropped = loser[f];
      if (dropped === null || dropped === "") continue;
      const key = FIELD_SOURCE_KEYS[f];
      if (kept === null) {
        (keeperPatch as Record<string, unknown>)[f] = dropped;
        const entry = filledEntry(loser, key);
        if (entry !== undefined) fieldSources[key] = entry;
        else delete fieldSources[key];
        filledFields.push(f);
      } else if (kept !== dropped) conflicts.push({ field: f, kept, dropped });
    }

    // 6. notes: the merge is recorded on the keeper (refused beyond 10 000 characters, never truncated)
    const line = `Merged from #${loser.id} (${loser.name})`;
    const block = loser.notes !== null && loser.notes.trim() !== "" ? `${line}:\n${loser.notes}` : line;
    const notes = appendNoteText(keeper.notes, block);
    if (notes.length > NOTE_MAX) {
      throw new ServiceError("validation", MERGE_NOTE_TOO_LONG_MESSAGE, {
        fields: [{ path: "notes", message: MERGE_NOTE_TOO_LONG_MESSAGE }],
        details: { length: notes.length, max: NOTE_MAX },
      });
    }
    keeperPatch.notes = notes;
    fieldSources[FIELD_SOURCE_KEYS.notes] = editor;
    keeperPatch.fieldSources = fieldSources;
    keeperPatch.updatedVia = editorShell(editor);

    return {
      report: {
        keepId: keeper.id,
        mergeId: loser.id,
        dryRun,
        moved: {
          contacts: moves.length,
          contactsMergedInto: dups.map((d) => ({ from: d.from.id, into: d.into.id })),
          outreach,
          sources,
          records,
        },
        filledFields,
        conflicts,
        warnings: [...dups.map(foldWarning), MERGE_RESTORE_NOTICE],
      },
      keeper,
      loser,
      dups,
      moves,
      promote,
      keeperPatch,
      loserNotes: `Merged into #${keeper.id}`,
      editor,
    };
  }

  #apply(tx: UnitOfWork, plan: Plan): void {
    const at = this.deps.clock.nowIso();
    const { keeper, loser } = plan;
    // drafts follow the person before a duplicate is deleted (a delete would detach them, spec-R079)
    for (const fold of plan.dups) {
      const { from, into } = fold;
      tx.contacts.fillNulls(
        into.id,
        { title: from.title, email: from.email, phone: from.phone, sourceUrl: from.sourceUrl },
        at,
      );
      // review R5: the duplicate's notes and (when it attests the same values) its verified flag are kept
      // P2-2: the kept contact's values may change (filled fields, appended notes): it records the editor's shell
      const patch: Partial<ContactRow> = { updatedVia: editorShell(plan.editor) };
      if (fold.notes !== null) patch.notes = fold.notes;
      if (fold.verified) patch.verified = true;
      tx.contacts.update(into.id, patch, at);
      tx.outreach.repointContact(from.id, into.id, at);
    }
    tx.outreach.moveAll(loser.id, keeper.id, at);
    for (const { from } of plan.dups) tx.contacts.delete(from.id);
    for (const m of plan.moves) tx.contacts.move(m.id, keeper.id, m.isPrimary, at);
    if (plan.promote !== null) tx.contacts.setPrimary(keeper.id, plan.promote, at);
    tx.prospects.moveSources(loser.id, keeper.id);
    tx.prospects.moveRecords(loser.id, keeper.id, at);
    tx.prospects.update(keeper.id, plan.keeperPatch, at);
    tx.prospects.update(
      loser.id,
      {
        notes: plan.loserNotes,
        fieldSources: { ...loser.fieldSources, [FIELD_SOURCE_KEYS.notes]: plan.editor },
        updatedVia: editorShell(plan.editor),
      },
      at,
    );
    // 7. the loser goes to the trash; it keeps its dedupe key there (alias keys deferred, D061)
    if (!tx.prospects.trash(loser.id, at)) throw new ServiceError("conflict", MERGE_TRASHED_MESSAGE);
  }
}
