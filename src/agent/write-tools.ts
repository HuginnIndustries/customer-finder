// A06 D066 agent/write-tools — the 19 local write tools of A05 §8.2 (MS21c; moved from mcp/write-tools in MS22a),
// listed after the read tools in this order:
// prospects_set_status, prospects_create, prospects_update, notes_append, notes_replace, contacts_add,
// contacts_update, contacts_remove, contacts_set_primary, outreach_save, outreach_update, outreach_mark,
// prospects_merge, prospects_trash, prospects_restore, records_promote, csv_import, export, operation_cancel.
// - **No network** (T-MCP-13): every tool is a local service call; `openWorldHint` false, `readOnlyHint` false;
//   `destructiveHint` on notes_replace, contacts_remove, prospects_merge, prospects_trash and (PR #2 review P2-3) on
//   prospects_update, contacts_update, outreach_update and export, which can clear or overwrite stored values;
//   `idempotentHint` per §8.2.
// - **Access** (§4, D051): `ctx.access.write` (MCP: the shared write slot — lock per call, shared by parallel calls of
//   the process; another holder → `operation_busy`, exit 4) — except `export` (a read App; it writes a file only), a
//   merge `dryRun` (read App, like the CLI's `merge --dry-run`), the `csv_import` dry run (read App, like
//   `import csv --dry-run`) and `operation_cancel` (no App: the host's operation handles).
// - **Batches** (§5, D053): `{items: [...]}` (or an id list) up to the §8.2 cap; one service call — its own
//   transaction — per item; per-item results `{index, ok, value | error}` + `succeeded` / `failed`. Only a failure of
//   the whole call is `isError`: invalid arguments (any item failing the schema), over the cap, a rolling limit, a busy
//   lock, an internal error outside the items.
// - **Agent marking** (§9.1, §9.3): every write passes editor `ctx.editor` (`agent`; field_sources, and `updated_via`
//   on the rows it edits — PR #2 review P2-2) and createdVia `ctx.editor` (rows it creates, records_promote included —
//   P2-8); evidence URLs per item on prospects_update / prospects_create (§9.6).
// - **Rolling destructive cap** (§11 T4, D058): trash, merge (not dry runs), contacts_remove and notes_replace reserve
//   their items in `ctx.limits` before the write access is touched; failed items are given back. PR #2 review P2-3: an
//   item of prospects_update / contacts_update / outreach_update that would clear (null) or overwrite a stored
//   non-empty value is reserved too — on the write access's App, from the current rows, before any item is written —
//   and kept only when it really did (a pure addition, setting an empty field, never counts); an `export` with
//   `overwrite: true` that replaces an existing non-empty file counts one item. The host's `ctx.limits` is the MCP
//   process's per-process cap locally and serve's per-token cap on the agent route (A06 §5, D067).
// - Results that echo stored rows list their free-text fields in `untrusted` and carry the export's `attribution`.
import { z } from "zod";
import type { App } from "../app/container.js";
import { CSV_TARGETS } from "../domain/csv-import/index.js";
import { PROSPECT_STATUSES, ServiceError } from "../domain/model/index.js";
import type { ProspectRow } from "../ports/store.js";
import { type HeaderMapping, validateMapping } from "../services/csv-import/index.js";
import type { ExportNotice } from "../services/export/index.js";
import { prospectLock } from "../services/operations/index.js";
import type { AgentContext, DestructiveReservation } from "./context.js";
import { BATCH_ERROR_UNTRUSTED, errorBody } from "./envelope.js";
import {
  csvImportContents,
  csvImportFile,
  EXPORT_FILENAME,
  exportReplaces,
  readCsvImportFile,
  writeExportFile,
} from "./files.js";
import { OPERATION_UNTRUSTED, operationOutcome, UNKNOWN_OPERATION_MESSAGE, WaitMsSchema } from "./operations.js";
import { CONTACT_TEXT, OUTREACH_TEXT, prospectsAttribution, under } from "./read-tools.js";
import {
  type Attribution,
  type BatchData,
  type BatchItemResult,
  batchSchema,
  ContactRowSchema,
  CsvMatchSchema,
  CsvPreviewSchema,
  contactRow,
  csvPreview,
  ExportResultSchema,
  headerMapping,
  IdSchema,
  MergeReportSchema,
  mergeReport,
  OperationStateSchema,
  OutreachRowSchema,
  outreachRow,
  ProspectSummarySchema,
  prospectSummary,
} from "./schemas.js";
import { type ToolAnnotationFlags, type ToolOutput, type ToolSpec, tool } from "./tool.js";

// ---------------------------------------------------------------- annotations (§8.2)

const W: ToolAnnotationFlags = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const W_I: ToolAnnotationFlags = { ...W, idempotentHint: true };
const W_D: ToolAnnotationFlags = { ...W, destructiveHint: true };
const W_DI: ToolAnnotationFlags = { ...W, destructiveHint: true, idempotentHint: true };

// ---------------------------------------------------------------- the batch runner (§5)

/**
 * PR #2 review P2-3: how a batch item edits one stored row, so the items that clear (null) or overwrite a stored
 * non-empty value count against the rolling destructive cap (§11 T4) and pure additions do not.
 */
interface Overwrites<T> {
  /** The stored row the item edits (null: none — the item fails without writing). */
  row(app: App, item: T): Readonly<Record<string, unknown>> | null;
  /** The values the item gives, by row key (`undefined` = not given). */
  given(item: T): Readonly<Record<string, unknown>>;
}

const filled = (v: unknown): boolean => v !== null && v !== undefined && v !== "";

/** An upper bound, before the write: a given value differs from a stored non-empty one. */
function mayOverwrite(
  row: Readonly<Record<string, unknown>> | null,
  given: Readonly<Record<string, unknown>>,
): boolean {
  if (row === null) return false;
  return Object.entries(given).some(([k, v]) => v !== undefined && filled(row[k]) && v !== row[k]);
}

/** After the write: a stored non-empty value the item gave a value for is gone or different. */
function overwrote(
  before: Readonly<Record<string, unknown>> | null,
  after: Readonly<Record<string, unknown>> | null,
  given: Readonly<Record<string, unknown>>,
): boolean {
  if (before === null || after === null) return false;
  return Object.entries(given).some(([k, v]) => v !== undefined && filled(before[k]) && after[k] !== before[k]);
}

type StoredRow = Readonly<Record<string, unknown>> | null;

/** P2-3: the stored row each edit tool's item changes (the batch reservation, and `overwriteItems` for the route). */
const PROSPECT_EDITS: Overwrites<{ id: number; fields: Readonly<Record<string, unknown>> }> = {
  row: (app, it) => app.store.repos.prospects.get(it.id, { includeTrashed: true }) as StoredRow,
  given: (it) => it.fields,
};
const CONTACT_EDITS: Overwrites<{ contactId: number }> = {
  row: (app, it) => app.store.repos.contacts.get(it.contactId) as StoredRow,
  given: ({ contactId: _c, ...patch }) => patch,
};
const OUTREACH_EDITS: Overwrites<{ outreachId: number }> = {
  row: (app, it) => app.store.repos.outreach.get(it.outreachId) as StoredRow,
  given: ({ outreachId: _o, ...patch }) => patch,
};
const EDITS: ReadonlyMap<string, Overwrites<never>> = new Map<string, Overwrites<never>>([
  ["prospects_update", PROSPECT_EDITS],
  ["contacts_update", CONTACT_EDITS],
  ["outreach_update", OUTREACH_EDITS],
]);

interface BatchOptions<T, V> {
  /** `write` (default): the write access; `read`: a read-only App (dry runs). */
  access?: "write" | "read";
  /** Counts every item against the rolling destructive cap (§11 T4). */
  destructive?: boolean;
  /** Counts the items that clear or overwrite a stored non-empty value (PR #2 review P2-3). */
  overwrites?: Overwrites<NoInfer<T>>;
  /** One item: its own service call (and transaction). A throw is that item's error. */
  each(app: App, item: T): V;
  attribution?(app: App, values: readonly V[]): Attribution[];
}

async function batch<T, V>(
  ctx: AgentContext,
  items: readonly T[],
  o: BatchOptions<T, V>,
): Promise<ToolOutput<BatchData<V>>> {
  // the destructive budget is reserved before the slot is touched (a refusal takes no lock), failures given back
  const reservation = o.destructive ? ctx.limits.reserveDestructive(items.length) : null;
  let kept = 0;
  // P2-3: edits are judged on the current rows, so their reservation is made on the slot's App — synchronously,
  // before any item is written (a refusal writes nothing; parallel calls cannot interleave inside this exec)
  let edits: DestructiveReservation | null = null;
  let destroyed = 0;
  try {
    const exec = (app: App): ToolOutput<BatchData<V>> => {
      const ow = o.overwrites;
      const before = ow ? items.map((it) => ow.row(app, it)) : [];
      const may = ow ? items.map((it, i) => mayOverwrite(before[i] ?? null, ow.given(it))) : [];
      if (ow) edits = ctx.limits.reserveDestructive(may.filter(Boolean).length);
      const results: BatchItemResult<V>[] = [];
      const values: V[] = [];
      items.forEach((item, index) => {
        try {
          const value = o.each(app, item);
          values.push(value);
          results.push({ index, ok: true, value });
          if (ow && may[index] && overwrote(before[index] ?? null, ow.row(app, item), ow.given(item))) destroyed++;
        } catch (e) {
          results.push({ index, ok: false, error: errorBody(e) });
        }
      });
      kept = values.length;
      return {
        data: { results, succeeded: values.length, failed: items.length - values.length },
        attribution: o.attribution && values.length > 0 ? o.attribution(app, values) : [],
      };
    };
    return o.access === "read" ? await ctx.access.read(exec) : await ctx.access.write(exec);
  } finally {
    reservation?.settle(kept);
    (edits as DestructiveReservation | null)?.settle(destroyed);
  }
}

/** The export's attribution rule (spec-R253) over the prospects behind a result (trashed ones included). */
function attributionOf(app: App, ids: Iterable<number>): Attribution[] {
  const rows = [...new Set(ids)]
    .map((id) => app.store.repos.prospects.get(id, { includeTrashed: true }))
    .filter((p): p is ProspectRow => p !== null);
  return prospectsAttribution(app, rows);
}

/** A list argument of ids (positive integers) of 1…max entries. */
const ids = (max: number) => z.array(IdSchema).min(1).max(max);
const items = <T extends z.ZodType>(item: T, max: number) => z.strictObject({ items: z.array(item).min(1).max(max) });
const ostr = (max: number) => z.string().max(max).nullable().optional();
const int = z.number().int();

/** Item objects that need at least one of `keys` (an empty edit is an argument error, not a silent no-op). */
function someOf<T extends z.ZodObject>(schema: T, keys: readonly string[], what: string) {
  return schema.refine((v) => keys.some((k) => (v as Record<string, unknown>)[k] !== undefined), {
    message: `Give at least one ${what}`,
  });
}

const SUMMARY_TEXT = ["name", "location", "website", "mainEmail", "mainPhone"] as const;

/** A batch tool's `untrusted` pointers plus those of its per-item errors (review R18). */
const withBatchErrors = (ptrs: readonly string[]): string[] => [...ptrs, ...BATCH_ERROR_UNTRUSTED];

// ---------------------------------------------------------------- prospects_set_status

const prospectsSetStatus = tool({
  name: "prospects_set_status",
  title: "Set prospect status",
  description: "Moves up to 100 prospects to a pipeline status. Per-item results; a trashed prospect is refused.",
  annotations: W_I,
  cap: { path: "items", max: 100 },
  input: items(z.strictObject({ id: IdSchema, status: z.enum(PROSPECT_STATUSES) }), 100),
  data: batchSchema(z.strictObject({ id: int, status: z.enum(PROSPECT_STATUSES) })),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      each: (app, it) => {
        const p = app.pipeline.patch(it.id, { status: it.status }, { editor: ctx.editor });
        return { id: p.id, status: p.status };
      },
    }),
});

// ---------------------------------------------------------------- prospects_create

const CreateItem = z.strictObject({
  name: z.string().trim().min(1).max(300),
  type: z.string().min(1).max(40).optional(),
  location: ostr(300),
  description: ostr(5_000),
  website: ostr(2_000),
  mainEmail: ostr(300),
  mainPhone: ostr(100),
  address: ostr(500),
  notes: ostr(10_000),
  evidenceUrl: ostr(2_000),
});

const prospectsCreate = tool({
  name: "prospects_create",
  title: "Create prospects",
  description:
    "Adds up to 50 prospects you found (provenance manual, created by an agent). type is a types_list id (default other). evidenceUrl = the page backing the values. A website or name + location already in the pipeline is a per-item duplicate with details.existingId.",
  annotations: W,
  cap: { path: "items", max: 50 },
  input: items(CreateItem, 50),
  data: batchSchema(z.strictObject({ prospect: ProspectSummarySchema })),
  untrusted: withBatchErrors(under("/results/*/value/prospect", SUMMARY_TEXT)),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      each: (app, it) => {
        const { evidenceUrl, ...fields } = it;
        const p = app.pipeline.create(fields, {
          createdVia: ctx.editor,
          editor: ctx.editor,
          ...(evidenceUrl ? { evidenceUrl } : {}),
        });
        return { prospect: prospectSummary(p) };
      },
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.map((v) => v.prospect.id),
        ),
    }),
});

// ---------------------------------------------------------------- prospects_update

const UPDATE_FIELDS = [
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
] as const;

const UpdateFields = z.strictObject({
  name: z.string().trim().min(1).max(300).optional(),
  type: z.string().min(1).max(40).optional(),
  location: ostr(300),
  description: ostr(5_000),
  website: ostr(2_000),
  calendarFeedUrl: ostr(2_000),
  mainEmail: ostr(300),
  mainPhone: ostr(100),
  address: ostr(500),
  eventName: ostr(300),
  eventDate: ostr(10),
  eventDateText: ostr(300),
});

const UpdateItem = z
  .strictObject({ id: IdSchema, fields: UpdateFields, evidenceUrl: ostr(2_000) })
  .refine((v) => Object.keys(v.fields).length > 0 || (v.evidenceUrl ?? null) !== null, {
    message: "Give at least one field (or an evidenceUrl)",
    path: ["fields"],
  });

const prospectsUpdate = tool({
  name: "prospects_update",
  title: "Edit prospect fields",
  description:
    "Edits fields of up to 100 prospects; null clears a field. Each changed field is marked as set by an agent, and the prospect as edited by an agent. name overwrites the display name (the source name stays on the record links). evidenceUrl stores the page backing the edit. Status and notes have their own tools. Destructive when it clears or replaces a stored value: such items count against the limit of 200 destructive items per hour (filling an empty field does not).",
  annotations: W_DI,
  cap: { path: "items", max: 100 },
  input: items(UpdateItem, 100),
  data: batchSchema(z.strictObject({ prospect: ProspectSummarySchema, changed: z.array(z.enum(UPDATE_FIELDS)) })),
  untrusted: withBatchErrors(under("/results/*/value/prospect", SUMMARY_TEXT)),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      overwrites: PROSPECT_EDITS,
      each: (app, it) => {
        const before = app.store.repos.prospects.get(it.id, { includeTrashed: true });
        const p = app.pipeline.patch(it.id, it.fields, {
          editor: ctx.editor,
          ...(it.evidenceUrl ? { evidenceUrl: it.evidenceUrl } : {}),
        });
        const changed = UPDATE_FIELDS.filter(
          (k) => it.fields[k] !== undefined && before !== null && before[k] !== (p as ProspectRow)[k],
        );
        return { prospect: prospectSummary(p), changed };
      },
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.map((v) => v.prospect.id),
        ),
    }),
});

// ---------------------------------------------------------------- notes_append / notes_replace

const NoteResult = z.strictObject({ id: int, notesLength: int });
const noteResult = (p: ProspectRow) => ({ id: p.id, notesLength: p.notes?.length ?? 0 });

const notesAppend = tool({
  name: "notes_append",
  title: "Append to notes",
  description:
    "Appends text (≤ 5 000 characters) to the notes of up to 100 prospects, after a blank line. Atomic; refused when the note would pass 10 000 characters (never truncated).",
  annotations: W,
  cap: { path: "items", max: 100 },
  input: items(z.strictObject({ id: IdSchema, text: z.string().min(1).max(5_000) }), 100),
  data: batchSchema(NoteResult),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.items, { each: (app, it) => noteResult(app.pipeline.appendNote(it.id, it.text, ctx.editor)) }),
});

const notesReplace = tool({
  name: "notes_replace",
  title: "Replace notes",
  description:
    "Replaces the whole note of up to 50 prospects (null clears it). Destructive: the old text is gone — prefer notes_append.",
  annotations: W_DI,
  cap: { path: "items", max: 50 },
  input: items(z.strictObject({ id: IdSchema, notes: z.string().max(10_000).nullable() }), 50),
  data: batchSchema(NoteResult),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      destructive: true,
      each: (app, it) => noteResult(app.pipeline.patch(it.id, { notes: it.notes }, { editor: ctx.editor })),
    }),
});

// ---------------------------------------------------------------- contacts

const CONTACT_UNTRUSTED = under("/results/*/value", CONTACT_TEXT);

const contactsAdd = tool({
  name: "contacts_add",
  title: "Add contacts",
  description:
    "Adds up to 100 contacts you found to prospects (provenance manual, created by an agent, unverified). sourceUrl = the http(s) page it came from. A contact with the same email or name is a per-item duplicate.",
  annotations: W,
  cap: { path: "items", max: 100 },
  input: items(
    z.strictObject({
      prospectId: IdSchema,
      name: z.string().trim().min(1).max(300),
      title: ostr(300),
      email: ostr(300),
      phone: ostr(100),
      notes: ostr(10_000),
      sourceUrl: ostr(2_000),
    }),
    100,
  ),
  data: batchSchema(ContactRowSchema),
  untrusted: withBatchErrors(CONTACT_UNTRUSTED),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      each: (app, it) =>
        contactRow(
          app.contacts.add(
            it.prospectId,
            {
              name: it.name,
              title: it.title ?? null,
              email: it.email ?? null,
              phone: it.phone ?? null,
              notes: it.notes ?? null,
            },
            { createdVia: ctx.editor, ...(it.sourceUrl ? { sourceUrl: it.sourceUrl } : {}) },
          ),
        ),
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.map((v) => v.prospectId),
        ),
    }),
});

const CONTACT_FIELDS = ["name", "title", "email", "phone", "notes"] as const;

const contactsUpdate = tool({
  name: "contacts_update",
  title: "Edit contacts",
  description:
    "Edits up to 100 contacts; null clears a field (the name stays required). The contact is marked as edited by an agent; a changed email or phone is no longer verified. Destructive when it clears or replaces a stored value: such items count against the limit of 200 destructive items per hour (filling an empty field does not).",
  annotations: W_DI,
  cap: { path: "items", max: 100 },
  input: items(
    someOf(
      z.strictObject({
        contactId: IdSchema,
        name: z.string().trim().min(1).max(300).optional(),
        title: ostr(300),
        email: ostr(300),
        phone: ostr(100),
        notes: ostr(10_000),
      }),
      CONTACT_FIELDS,
      "field to edit",
    ),
    100,
  ),
  data: batchSchema(ContactRowSchema),
  untrusted: withBatchErrors(CONTACT_UNTRUSTED),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      overwrites: CONTACT_EDITS,
      each: (app, it) => {
        const { contactId, ...patch } = it;
        return contactRow(app.contacts.update(contactId, patch, { editor: ctx.editor }));
      },
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.map((v) => v.prospectId),
        ),
    }),
});

const contactsRemove = tool({
  name: "contacts_remove",
  title: "Remove contacts",
  description:
    "Deletes up to 50 contacts (destructive, not undoable here). Their drafts stay, detached, with the recipient snapshot.",
  annotations: W_D,
  cap: { path: "contactIds", max: 50 },
  input: z.strictObject({ contactIds: ids(50) }),
  data: batchSchema(z.strictObject({ contactId: int, detachedDrafts: int })),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.contactIds, {
      destructive: true,
      each: (app, id) => {
        const cur = app.store.repos.contacts.get(id);
        const drafts = cur ? app.store.repos.outreach.listFor(cur.prospectId).filter((o) => o.contactId === id) : [];
        app.contacts.delete(id);
        return { contactId: id, detachedDrafts: drafts.length };
      },
    }),
});

const contactsSetPrimary = tool({
  name: "contacts_set_primary",
  title: "Set primary contact",
  description: "Makes one contact the prospect's primary contact (exactly one primary afterwards).",
  annotations: W_I,
  input: z.strictObject({ contactId: IdSchema }),
  data: z.strictObject({ contact: ContactRowSchema }),
  untrusted: under("/contact", CONTACT_TEXT),
  run: (a, { access, editor }) =>
    access.write((app) => {
      const c = app.contacts.setPrimary(a.contactId, { editor });
      return { data: { contact: contactRow(c) }, attribution: attributionOf(app, [c.prospectId]) };
    }),
});

// ---------------------------------------------------------------- outreach

const OUTREACH_UNTRUSTED = under("/results/*/value", OUTREACH_TEXT);

const outreachSave = tool({
  name: "outreach_save",
  title: "Save drafts",
  description:
    "Saves up to 50 outreach drafts you wrote (origin manual, created by an agent, status drafted); contactId snapshots the recipient. Nothing is sent. Use outreach_brief first to write in the user's voice.",
  annotations: W,
  cap: { path: "items", max: 50 },
  input: items(
    someOf(
      z.strictObject({
        prospectId: IdSchema,
        subject: ostr(1_000),
        body: ostr(50_000),
        contactId: IdSchema.nullable().optional(),
        notes: ostr(10_000),
        promptVersion: ostr(40),
      }),
      ["subject", "body"],
      "of subject or body",
    ),
    50,
  ),
  data: batchSchema(OutreachRowSchema),
  untrusted: withBatchErrors(OUTREACH_UNTRUSTED),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      each: (app, it) =>
        outreachRow(
          app.outreach.save(
            it.prospectId,
            {
              subject: it.subject ?? null,
              body: it.body ?? null,
              contactId: it.contactId ?? null,
              notes: it.notes ?? null,
              promptVersion: it.promptVersion ?? null,
              origin: "manual",
            },
            { createdVia: ctx.editor },
          ),
        ),
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.map((v) => v.prospectId),
        ),
    }),
});

const outreachUpdate = tool({
  name: "outreach_update",
  title: "Edit drafts",
  description:
    "Edits up to 50 outreach rows: subject and body of drafts only; notes on any row. The row is marked as edited by an agent. Destructive when it clears or replaces a stored value: such items count against the limit of 200 destructive items per hour (filling an empty field does not).",
  annotations: W_DI,
  cap: { path: "items", max: 50 },
  input: items(
    someOf(
      z.strictObject({ outreachId: IdSchema, subject: ostr(1_000), body: ostr(50_000), notes: ostr(10_000) }),
      ["subject", "body", "notes"],
      "field to edit",
    ),
    50,
  ),
  data: batchSchema(OutreachRowSchema),
  untrusted: withBatchErrors(OUTREACH_UNTRUSTED),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      overwrites: OUTREACH_EDITS,
      each: (app, it) => {
        const { outreachId, ...patch } = it;
        return outreachRow(app.outreach.update(outreachId, patch, { editor: ctx.editor }));
      },
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.map((v) => v.prospectId),
        ),
    }),
});

const MARKS = ["sent", "replied", "bounced"] as const;

const outreachMark = tool({
  name: "outreach_mark",
  title: "Mark outreach",
  description:
    "Records what happened to up to 100 messages: drafted → sent, sent → replied or bounced. Marking only — nothing is ever sent.",
  annotations: W,
  cap: { path: "items", max: 100 },
  input: items(z.strictObject({ outreachId: IdSchema, status: z.enum(MARKS) }), 100),
  data: batchSchema(z.strictObject({ id: int, status: z.enum(MARKS), sentAt: z.string().nullable() })),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      each: (app, it) => {
        const o = app.outreach.mark(it.outreachId, it.status, { editor: ctx.editor });
        return { id: o.id, status: it.status, sentAt: o.sentAt };
      },
    }),
});

// ---------------------------------------------------------------- prospects_merge / trash / restore

const prospectsMerge = tool({
  name: "prospects_merge",
  title: "Merge duplicates",
  description:
    "Merges up to 10 duplicate pairs: mergeId's contacts, drafts, sources and record links move to keepId, keepId's empty fields are filled (differing values reported as conflicts), mergeId goes to the trash. Restoring it gives an empty shell, not an un-merge. dryRun: true reports and writes nothing.",
  annotations: W_D,
  cap: { path: "items", max: 10 },
  input: z.strictObject({
    items: z
      .array(z.strictObject({ keepId: IdSchema, mergeId: IdSchema }))
      .min(1)
      .max(10),
    dryRun: z.boolean().default(false),
  }),
  data: batchSchema(MergeReportSchema),
  untrusted: withBatchErrors([
    "/results/*/value/conflicts/*/kept",
    "/results/*/value/conflicts/*/dropped",
    "/results/*/value/warnings/*",
  ]),
  run: (a, ctx) =>
    batch(ctx, a.items, {
      access: a.dryRun ? "read" : "write",
      destructive: !a.dryRun,
      each: (app, it) =>
        mergeReport(
          app.merge.merge(it.keepId, it.mergeId, {
            dryRun: a.dryRun,
            editor: ctx.editor,
            // review R16: a dry run (read App) is busy exactly when the real merge would be — an operation of this
            // process on either prospect runs on the write access's App
            ...(a.dryRun
              ? { busy: (id: number) => ctx.access.liveWriteApp?.ops.isLocked(prospectLock(id)) === true }
              : {}),
          }),
        ),
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.flatMap((v) => [v.keepId, v.mergeId]),
        ),
    }),
});

const IdResult = z.strictObject({ id: int });

const prospectsTrash = tool({
  name: "prospects_trash",
  title: "Move to trash",
  description:
    "Moves up to 25 prospects to the trash (reversible with prospects_restore; purging is not available here).",
  annotations: W_D,
  cap: { path: "ids", max: 25 },
  input: z.strictObject({ ids: ids(25) }),
  data: batchSchema(IdResult),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.ids, {
      destructive: true,
      each: (app, id) => {
        app.trash.trash(id);
        return { id };
      },
    }),
});

const prospectsRestore = tool({
  name: "prospects_restore",
  title: "Restore from trash",
  description: "Brings up to 100 prospects back from the trash, status unchanged.",
  annotations: W,
  cap: { path: "ids", max: 100 },
  input: z.strictObject({ ids: ids(100) }),
  data: batchSchema(IdResult),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.ids, {
      each: (app, id) => {
        app.trash.restore(id);
        return { id };
      },
    }),
});

// ---------------------------------------------------------------- records_promote

const recordsPromote = tool({
  name: "records_promote",
  title: "Add records to the pipeline",
  description:
    "Turns up to 100 source records (records_search ids) into prospects, like the CLI's records add. type overrides the record's type. A record already behind a prospect is a per-item duplicate with details.existingId.",
  annotations: W,
  cap: { path: "recordIds", max: 100 },
  input: z.strictObject({ recordIds: ids(100), type: z.string().min(1).max(40).optional() }),
  data: batchSchema(z.strictObject({ recordId: int, prospectId: int })),
  untrusted: withBatchErrors([]),
  run: (a, ctx) =>
    batch(ctx, a.recordIds, {
      each: (app, recordId) => ({
        recordId,
        // P2-8: a prospect an MCP client promotes is agent-created (`created_via`), like prospects_create
        prospectId: app.sources.promote(recordId, { createdVia: ctx.editor, ...(a.type ? { type: a.type } : {}) })
          .prospectId,
      }),
      attribution: (app, vs) =>
        attributionOf(
          app,
          vs.map((v) => v.prospectId),
        ),
    }),
});

// ---------------------------------------------------------------- csv_import

/** The longest id lists a csv_import value carries (the counts are in the report). */
export const CSV_VALUE_IDS_MAX = 200;
/** Review R6: the starting call was cancelled before the import started. */
export const CANCELLED_BEFORE_START_MESSAGE = "Cancelled before the import started — nothing was imported";

function shapeCsvValue(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  const o = v as { created?: unknown; merged?: unknown };
  const created = Array.isArray(o.created) ? o.created : [];
  const merged = Array.isArray(o.merged) ? o.merged : [];
  return {
    ...v,
    created: created.slice(0, CSV_VALUE_IDS_MAX),
    merged: merged.slice(0, CSV_VALUE_IDS_MAX),
    idsTruncated: created.length > CSV_VALUE_IDS_MAX || merged.length > CSV_VALUE_IDS_MAX,
  };
}

const DUPLICATES = ["skip", "merge", "keep"] as const;

const CsvImportInput = z
  .strictObject({
    path: z.string().min(1).max(4_096),
    mapping: z.string().min(1).max(60).optional(),
    map: z.partialRecord(z.enum(CSV_TARGETS), z.string().min(1).max(200)).optional(),
    type: z.string().min(1).max(40).optional(),
    typeColumn: z.string().min(1).max(200).optional(),
    onDuplicate: z.enum(DUPLICATES).default("skip"),
    saveMapping: z.string().min(1).max(60).optional(),
    dryRun: z.boolean().default(true),
    confirmReimport: z.boolean().optional(),
    waitMs: WaitMsSchema,
  })
  .refine((v) => v.type === undefined || v.typeColumn === undefined, {
    message: "Use either type or typeColumn",
    path: ["typeColumn"],
  });

const csvImport = tool({
  name: "csv_import",
  title: "Import a CSV list",
  description:
    "Imports a CSV or TSV file of organisations (≤ 50 MiB) with the CLI's rules — only from a folder the user listed in the mcp.importDirs setting (set with the CLI or the web app, not through MCP). Default dryRun: true shows the first 20 rows, the suggested column mapping and rows matching existing prospects; nothing is imported. mapping = a saved mapping's name, map = {field: column} overrides; type (one type for all rows) or typeColumn. dryRun: false imports as an operation and waits up to waitMs (default 25 000) — past that it returns the running operationId for operation_get.",
  annotations: W,
  input: CsvImportInput,
  data: z.discriminatedUnion("dryRun", [
    z.strictObject({
      dryRun: z.literal(true),
      preview: CsvPreviewSchema,
      mapping: z.record(z.string(), z.string()),
      onDuplicate: z.enum(DUPLICATES),
      matches: z.array(CsvMatchSchema),
    }),
    z.strictObject({ dryRun: z.literal(false), operation: OperationStateSchema }),
  ]),
  untrusted: [
    "/preview/fileName",
    "/preview/headers/*",
    "/preview/rows/*/*",
    "/preview/mapping",
    "/preview/savedMapping/name",
    "/mapping",
    "/matches/*/name",
    ...OPERATION_UNTRUSTED.map((p) => `/operation${p}`),
  ],
  async run(a, ctx) {
    // D077 (PR #2 review P2-1), on the App's current settings, then D063 (review R3) — before the file is opened: the
    // real path inside a folder listed in mcp.importDirs; a regular .csv / .tsv file of 1 B…50 MiB whose real path
    // has no dot-directory and is not under /proc, /sys, /dev or the data directory. On the agent route the App is
    // serve's, so the check runs on serve's settings (the same config file: serve and the MCP process share the data
    // directory). D081 (PR #2 second review Q2-2): the file is then opened once, the descriptor checked (the same
    // file, one hard link) and read; the service parses those bytes and never opens the path by name, so a file
    // swapped after the check is refused or never read. D082 (PR #3 final review R3-2): those bytes are held in memory
    // while they are used, so the read takes one of the process's csv_import content slots first — past
    // CSV_IMPORT_CONTENTS_MAX the call is refused `operation_busy` before anything is read — and every path gives it
    // back: once the dry run's answer is built or the read / start failed, at the operation's end otherwise
    const fileOf = (app: App) => {
      const f = readCsvImportFile(a.path, ctx.host.dataDir, app.settings.current().mcp.importDirs);
      return { path: f.path, fileName: f.fileName, content: f.content };
    };
    const resolveMapping = async (app: App, file: { path: string; fileName: string; content: Uint8Array }) => {
      const preview = await app.csvImport.preview(file, ctx.signal);
      let mapping: HeaderMapping = a.mapping
        ? app.csvImport.mappingByName(a.mapping, preview.headers)
        : { ...preview.mapping };
      mapping = { ...mapping, ...(a.map ?? {}) };
      if (a.typeColumn) mapping.type = a.typeColumn;
      return { preview, mapping };
    };
    if (a.dryRun) {
      return ctx.access.read(async (app) => {
        // D082: a slot before the read; given back in `finally` (answer built, error, cancel)
        const release = csvImportContents.acquire();
        try {
          const file = fileOf(app);
          const { preview, mapping } = await resolveMapping(app, file);
          const matches = await app.csvImport.matches({ ...file, mapping }, ctx.signal);
          const warnings: string[] = [];
          try {
            validateMapping(mapping, preview.headers);
          } catch (e) {
            const fields = e instanceof ServiceError && e.fields ? e.fields.map((x) => `${x.path}: ${x.message}`) : [];
            warnings.push([e instanceof Error ? e.message : String(e), ...fields].join(" — "));
          }
          if (a.type !== undefined && !app.catalogue.list().some((t) => t.id === a.type))
            warnings.push(`Unknown type ${a.type}`);
          warnings.push("Dry run — nothing was imported. Call again with dryRun: false to import.");
          return {
            data: {
              dryRun: true as const,
              preview: csvPreview(preview),
              mapping: headerMapping(mapping),
              onDuplicate: a.onDuplicate,
              matches: matches.map((m) => ({ row: m.row, name: m.name, prospectId: m.prospectId, by: m.by })),
            },
            // review R9: a match names an existing prospect, whose values may be OSM- or dataset-derived
            attribution: attributionOf(
              app,
              matches.map((m) => m.prospectId),
            ),
            warnings,
          };
        } finally {
          release();
        }
      });
    }
    // a refused path takes no lock: checked on a read App first (the rule only, nothing opened), then again on the
    // write access's App (its settings), where the file is opened and read once
    await ctx.access.read((app) => {
      csvImportFile(a.path, ctx.host.dataDir, app.settings.current().mcp.importDirs);
    });
    // commit: the write access, held through the operation (§4); the import runs as the existing csv_import operation
    const started = await ctx.access.write(async (app, lease) => {
      // D082: a slot before the read; the started operation holds the bytes, so its end gives the slot back — every
      // failure before it starts gives it back at once
      const release = csvImportContents.acquire();
      let start: Awaited<ReturnType<App["csvImport"]["commit"]>>;
      try {
        const file = fileOf(app);
        const { mapping } = await resolveMapping(app, file);
        // review R6: cancelled while the slot opened / the file was read → the import never starts
        if (ctx.signal.aborted) throw new ServiceError("cancelled", CANCELLED_BEFORE_START_MESSAGE);
        // review R10: the running-operation cap of this process
        ctx.operations.admit();
        start = await app.csvImport.commit({
          ...file,
          mapping,
          onDuplicate: a.onDuplicate,
          // review R4: rows an MCP-run import creates are agent-created (`created_via`, filled `field_sources`)
          createdVia: ctx.editor,
          ...(a.type ? { fixedType: a.type } : {}),
          ...(a.saveMapping ? { saveMappingAs: a.saveMapping } : {}),
          ...(a.confirmReimport === true ? { confirmReimport: true } : {}),
        });
      } catch (e) {
        release();
        throw e;
      }
      if (start.kind === "needs_confirmation") {
        release();
        throw new ServiceError("needs_confirmation", `${start.message} (pass confirmReimport: true)`, {
          details: { previousRunId: start.previousRunId },
        });
      }
      // `done` never rejects: it settles when the operation ends (succeeded, failed, cancelled or past its deadline)
      void start.done.then(release, release);
      const unpin = lease.hold();
      return ctx.operations.track(
        {
          operationId: start.operationId,
          kind: "csv_import",
          done: start.done,
          cancel: () => app.ops.cancel(start.operationId),
          events: () => app.ops.events(start.operationId),
          subscribe: (cb) => app.ops.subscribe(start.operationId, cb),
          shapeValue: shapeCsvValue,
        },
        unpin,
      );
    });
    // cancelling this (starting) call cancels the operation — CLI SIGINT parity (§7.5), also when the abort landed
    // before the listener was attached (review R6)
    const onAbort = () => ctx.operations.cancel(started.operationId);
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal.aborted) onAbort();
    try {
      const state = (await ctx.operations.wait(started.operationId, a.waitMs, ctx.signal, ctx.progress)) ?? started;
      return { data: { dryRun: false as const, operation: operationOutcome(state) } };
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
    }
  },
});

// ---------------------------------------------------------------- export

const EXPORT_WHAT = ["prospects_csv", "contacts_csv", "all_json", "prospect_json"] as const;

const ExportInput = z
  .strictObject({
    what: z.enum(EXPORT_WHAT),
    prospectId: IdSchema.optional(),
    filename: z.string().regex(EXPORT_FILENAME),
    includeTrashed: z.boolean().optional(),
    excludeOsm: z.boolean().optional(),
    bom: z.boolean().optional(),
    overwrite: z.boolean().default(false),
  })
  .superRefine((v, c) => {
    const csv = v.what.endsWith("_csv");
    if (!v.filename.endsWith(csv ? ".csv" : ".json"))
      c.addIssue({ code: "custom", path: ["filename"], message: `Use a .${csv ? "csv" : "json"} name for ${v.what}` });
    if ((v.what === "prospect_json") !== (v.prospectId !== undefined))
      c.addIssue({ code: "custom", path: ["prospectId"], message: "prospectId goes with prospect_json only" });
    if (v.bom !== undefined && !csv) c.addIssue({ code: "custom", path: ["bom"], message: "bom is for CSV exports" });
    if (v.excludeOsm !== undefined && v.what === "contacts_csv")
      c.addIssue({ code: "custom", path: ["excludeOsm"], message: "excludeOsm does not apply to contacts_csv" });
  });

/** Every prospect an export covers (trashed ones with `includeTrashed`). */
function exportedProspects(app: App, includeTrashed: boolean): ProspectRow[] {
  const out: ProspectRow[] = [];
  let before: { createdAt: string; id: number } | undefined;
  for (;;) {
    const page = app.store.repos.prospects.list({
      trashed: includeTrashed ? "include" : "exclude",
      limit: 500,
      ...(before ? { before } : {}),
    });
    out.push(...page);
    const last = page.at(-1);
    if (page.length < 500 || !last) return out;
    before = { createdAt: last.createdAt, id: last.id };
  }
}

const exportTool = tool({
  name: "export",
  title: "Export to a file",
  description:
    "Writes prospects.csv-, contacts.csv- or JSON-style exports to <data dir>/exports/<filename> only (a bare name ending .csv / .json; an existing file needs overwrite: true). A CSV with OpenStreetMap values gets <file>.ATTRIBUTION.txt beside it; keep the licence notice when sharing. Destructive with overwrite: replacing an existing file counts against the limit of 200 destructive items per hour.",
  annotations: W_D,
  input: ExportInput,
  data: ExportResultSchema,
  untrusted: [],
  run: (a, { access, limits }) =>
    access.read((app) => {
      const includeTrashed = a.includeTrashed === true;
      const excludeOsmValues = a.excludeOsm === true;
      const o = { includeTrashed, excludeOsmValues };
      let body: string;
      let notice: ExportNotice;
      let attribution: Attribution[];
      if (a.what === "prospects_csv" || a.what === "contacts_csv") {
        const csvOpts = { ...o, bom: a.bom === true };
        body = a.what === "prospects_csv" ? app.exporter.prospectsCsv(csvOpts) : app.exporter.contactsCsv(csvOpts);
        // the CLI's notice rule: contacts.csv carries no OSM value (spec-R253)
        notice =
          a.what === "prospects_csv"
            ? app.exporter.notice(o)
            : { containsOsm: false, warning: null, attributionFile: null };
        attribution = prospectsAttribution(app, exportedProspects(app, includeTrashed));
      } else {
        const id = a.prospectId;
        const env = id === undefined ? app.exporter.allJson(o) : app.exporter.prospectJson(id, o);
        notice = app.exporter.notice(id === undefined ? o : { ...o, prospectId: id });
        body = `${JSON.stringify(env, null, 2)}\n`;
        attribution = env.attribution;
      }
      const csv = a.what.endsWith("_csv");
      // P2-3: replacing an existing non-empty export is one destructive item (refused past the rolling cap, before
      // anything is written; given back when the write is refused)
      const replaces = a.overwrite && exportReplaces(app.paths.root, a.filename);
      const reservation = limits.reserveDestructive(replaces ? 1 : 0);
      let w: ReturnType<typeof writeExportFile>;
      try {
        w = writeExportFile(app.paths.root, a.filename, body, csv ? notice.attributionFile : null, a.overwrite);
      } catch (e) {
        reservation.settle(0);
        throw e;
      }
      reservation.settle(replaces ? 1 : 0);
      return {
        data: { file: w.file, bytes: w.bytes, attributionFile: w.attributionFile, warning: notice.warning },
        attribution,
        warnings: notice.warning ? [notice.warning] : [],
      };
    }),
});

// ---------------------------------------------------------------- operation_cancel

/** How long `operation_cancel` waits for a cancelled operation to settle before it answers. */
export const CANCEL_SETTLE_MS = 5_000;

const operationCancel = tool({
  name: "operation_cancel",
  title: "Cancel an operation",
  description:
    "Cancels a running operation by its operationId (an egress tool or a csv_import still running); a finished one returns its final state. Unknown or expired → not_found.",
  annotations: W_I,
  input: z.strictObject({ operationId: z.string().min(1).max(100) }),
  data: OperationStateSchema,
  untrusted: OPERATION_UNTRUSTED,
  async run(a, { operations }) {
    // no App: the host's operation handles (§7.5), shared by csv_import and the egress tools
    const table = operations;
    if (table.get(a.operationId) === null) throw new ServiceError("not_found", UNKNOWN_OPERATION_MESSAGE);
    table.cancel(a.operationId);
    const state = await table.wait(a.operationId, CANCEL_SETTLE_MS);
    if (state === null) throw new ServiceError("not_found", UNKNOWN_OPERATION_MESSAGE);
    return { data: state };
  },
});

// ---------------------------------------------------------------- destructive items (§11 T4)

/**
 * A06 §5 (D067): how many items of a call count against the rolling destructive cap from its arguments alone — what
 * the tool's batch reserves (trash, merge without `dryRun`, contacts_remove, notes_replace; every other tool 0; the
 * edit tools and export depend on the stored data: `overwriteItems`). The MCP process reserves them in its own limits
 * before it forwards a call to `serve` (whose core then reserves them in its per-token limits).
 */
export function destructiveItems(tool: string, args: unknown): number {
  const a = (args ?? {}) as Record<string, unknown>;
  const len = (k: string) => (Array.isArray(a[k]) ? (a[k] as unknown[]).length : 0);
  switch (tool) {
    case "notes_replace":
      return len("items");
    case "contacts_remove":
      return len("contactIds");
    case "prospects_merge":
      return a.dryRun === true ? 0 : len("items");
    case "prospects_trash":
      return len("ids");
    default:
      return 0;
  }
}

/** PR #2 review P2-3: the tools whose destructive items depend on the stored data (`overwriteItems`). */
export const OVERWRITE_TOOLS: ReadonlySet<string> = new Set([...EDITS.keys(), "export"]);

/**
 * PR #2 review P2-3 over the agent route (A06 §5, D067): the upper bound a call of an `OVERWRITE_TOOLS` tool reserves
 * — the items of prospects_update / contacts_update / outreach_update that would clear or overwrite a stored non-empty
 * value, judged on `app`'s current rows exactly as the tool's batch judges them, or 1 for an `export` with `overwrite:
 * true` that would replace an existing non-empty file; every other tool 0. The MCP process reserves it in its own
 * limits on a read-only App over the shared data directory before it forwards the call, and settles it to the count
 * serve's signed answer reports (`destructive`; serve's core reserves and settles in its per-token limits itself).
 * `args` are the parsed arguments.
 */
export function overwriteItems(app: App, tool: string, args: unknown): number {
  const a = (args ?? {}) as Record<string, unknown>;
  if (tool === "export") {
    return a.overwrite === true && typeof a.filename === "string" && exportReplaces(app.paths.root, a.filename) ? 1 : 0;
  }
  const ow = EDITS.get(tool) as Overwrites<unknown> | undefined;
  if (!ow || !Array.isArray(a.items)) return 0;
  return (a.items as unknown[]).filter((it) => mayOverwrite(ow.row(app, it), ow.given(it))).length;
}

// ---------------------------------------------------------------- the catalogue

/** §8.2, in `tools/list` order (after the read tools). */
export const WRITE_TOOLS: readonly ToolSpec[] = [
  prospectsSetStatus,
  prospectsCreate,
  prospectsUpdate,
  notesAppend,
  notesReplace,
  contactsAdd,
  contactsUpdate,
  contactsRemove,
  contactsSetPrimary,
  outreachSave,
  outreachUpdate,
  outreachMark,
  prospectsMerge,
  prospectsTrash,
  prospectsRestore,
  recordsPromote,
  csvImport,
  exportTool,
  operationCancel,
] as unknown as readonly ToolSpec[];
