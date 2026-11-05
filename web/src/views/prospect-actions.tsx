// spec-M35 web/views/prospect-actions — the A05 additions to the prospect detail (MS21d web part, spec-R275, R276,
// R278): the field edit form (name, location, address, website, e-mail, phone, description; the server's field errors
// shown under each field), "Append a note" (an atomic append on the server, never a read-modify-write here), and
// "Merge into…" (find the prospect to keep among the active ones, a dry-run preview of what moves, what is filled,
// what conflicts and the restore warning, then an explicit confirmation). Text is always rendered as text nodes
// (spec-R170); every action shows pending / success / error and re-enables its controls (spec-R173); late answers of
// an older search or preview never overwrite a newer one (spec-R179).
import { useRef, useState } from "preact/hooks";
import type { MergeReport, Page, ProspectRow } from "../../../src/server/api-types.js";
import { ApiError, errorText } from "../api.js";
import { ActionButton, DoneMessage, ErrorMessage, Field } from "../components/ui.js";
import { type Action, useAction, useApi, useLoad, useMounted } from "../state.js";

/** The fields the edit form offers, in form order (`PATCH /api/v1/prospects/:id`, spec-R275). */
export const EDIT_FIELDS = [
  { key: "name", label: "Name", input: "text" },
  { key: "location", label: "Location", input: "text" },
  { key: "address", label: "Address", input: "text" },
  { key: "website", label: "Website", input: "url" },
  { key: "mainEmail", label: "Email", input: "email" },
  { key: "mainPhone", label: "Phone", input: "tel" },
  { key: "description", label: "Description", input: "area" },
] as const;
type EditKey = (typeof EDIT_FIELDS)[number]["key"];
type EditForm = Record<EditKey, string>;

/** Field labels for the merge report (`MergeField`). */
export const MERGE_FIELD_LABELS: Record<string, string> = {
  name: "Name",
  type: "Type",
  location: "Location",
  description: "Description",
  website: "Website",
  calendarFeedUrl: "Calendar feed",
  mainEmail: "Email",
  mainPhone: "Phone",
  address: "Address",
  eventName: "Event",
  eventDate: "Event date",
  eventDateText: "Event date (as written)",
};

const formOf = (p: ProspectRow): EditForm =>
  Object.fromEntries(EDIT_FIELDS.map((f) => [f.key, p[f.key] ?? ""])) as EditForm;

/**
 * The edit form. Only changed fields are sent; an emptied field is cleared (`null`). `action` lives in the parent so
 * its "Saved" survives the form closing.
 */
export function EditFields(props: { p: ProspectRow; action: Action; onSaved: () => void; onCancel: () => void }) {
  const { p, action, onSaved, onCancel } = props;
  const api = useApi();
  const [form, setForm] = useState<EditForm>(() => formOf(p));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const original = formOf(p);
  const save = () => {
    const patch: Record<string, string | null> = {};
    for (const f of EDIT_FIELDS) {
      const v = form[f.key];
      if (v === original[f.key]) continue;
      patch[f.key] = f.key === "name" ? v : v.trim() === "" ? null : v;
    }
    if (Object.keys(patch).length === 0) {
      onCancel();
      return;
    }
    setFieldErrors({});
    void action
      .run(async () => {
        try {
          return await api.patch<ProspectRow>(`/api/v1/prospects/${p.id}`, patch);
        } catch (e) {
          if (e instanceof ApiError && e.fields.length > 0) {
            setFieldErrors(Object.fromEntries(e.fields.map((x) => [x.path, x.message])));
          }
          throw e;
        }
      }, "Saved")
      .then((r) => {
        if (r !== undefined) onSaved();
      });
  };
  return (
    <form
      class="inline-form edit-form"
      aria-label="Edit details"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div class="grid">
        {EDIT_FIELDS.map((f) => (
          <Field key={f.key} label={f.label} error={fieldErrors[f.key]}>
            {(id) =>
              f.input === "area" ? (
                <textarea
                  id={id}
                  rows={3}
                  value={form[f.key]}
                  aria-invalid={fieldErrors[f.key] ? true : undefined}
                  onInput={(e) => setForm({ ...form, [f.key]: (e.target as HTMLTextAreaElement).value })}
                />
              ) : (
                <input
                  id={id}
                  // plain text inputs: the server validates (its messages are shown here), the keyboard hint stays
                  inputMode={f.input === "text" ? undefined : f.input}
                  value={form[f.key]}
                  required={f.key === "name"}
                  aria-invalid={fieldErrors[f.key] ? true : undefined}
                  onInput={(e) => setForm({ ...form, [f.key]: (e.target as HTMLInputElement).value })}
                />
              )
            }
          </Field>
        ))}
      </div>
      <div class="row">
        <button type="submit" class="btn btn-primary" disabled={action.pending} aria-busy={action.pending}>
          {action.pending ? "Saving…" : "Save details"}
        </button>
        <button type="button" class="btn btn-secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <ErrorMessage error={action.error} />
    </form>
  );
}

/** "Append a note" (spec-R276): `POST …/notes/append`; the server adds the blank-line separator. */
export function AppendNote(props: { prospectId: number; onSaved: () => void }) {
  const api = useApi();
  const act = useAction();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  if (!open) {
    return (
      <div class="row">
        <button
          type="button"
          class="btn btn-secondary btn-small"
          onClick={() => {
            act.clear();
            setOpen(true);
          }}
        >
          Append a note
        </button>
        <DoneMessage text={act.done} />
      </div>
    );
  }
  return (
    <form
      class="inline-form"
      aria-label="Append a note"
      onSubmit={(e) => {
        e.preventDefault();
        void act
          .run(
            () => api.post<ProspectRow>(`/api/v1/prospects/${props.prospectId}/notes/append`, { text }),
            "Note added",
          )
          .then((r) => {
            if (r !== undefined) {
              setText("");
              setOpen(false);
              props.onSaved();
            }
          });
      }}
    >
      <Field label="Note to append" hint="Added below the existing notes; the notes above are kept.">
        {(id) => (
          <textarea
            id={id}
            rows={2}
            maxLength={5000}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
        )}
      </Field>
      <div class="row">
        <button
          type="submit"
          class="btn btn-primary"
          disabled={act.pending || text.trim() === ""}
          aria-busy={act.pending}
        >
          {act.pending ? "Appending…" : "Append note"}
        </button>
        <button type="button" class="btn btn-secondary" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      <ErrorMessage error={act.error} />
    </form>
  );
}

type Preview =
  | { state: "idle" }
  | { state: "pending"; keeper: ProspectRow }
  | { state: "ready"; keeper: ProspectRow; report: MergeReport }
  | { state: "error"; keeper: ProspectRow; error: string };

/** Active prospects matching `q` (name / location / notes text, or `#id`), without `excludeId`. */
async function findKeepers(
  api: ReturnType<typeof useApi>,
  q: string,
  excludeId: number,
  signal: AbortSignal,
): Promise<ProspectRow[]> {
  const out: ProspectRow[] = [];
  const idLike = /^#?(\d+)$/.exec(q);
  if (idLike) {
    try {
      const d = await api.get<{ prospect: ProspectRow }>(`/api/v1/prospects/${idLike[1]}`, { signal });
      if (d.prospect.deletedAt === null) out.push(d.prospect);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
  }
  const u = new URLSearchParams({ q, limit: "20" });
  const page = await api.get<Page<ProspectRow>>(`/api/v1/prospects?${u}`, { signal });
  for (const p of page.items) if (!out.some((x) => x.id === p.id)) out.push(p);
  return out.filter((p) => p.id !== excludeId && p.deletedAt === null);
}

/**
 * "Merge into…" (spec-R278): this prospect is merged INTO the chosen one (the keeper, `:id` of the route), then goes
 * to the trash as an empty shell. The dry run is shown before anything is written.
 */
export function MergePanel(props: { p: ProspectRow; onMerged: (keepId: number) => void; onCancel: () => void }) {
  const { p, onMerged, onCancel } = props;
  const api = useApi();
  const mounted = useMounted();
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const found = useLoad<ProspectRow[] | null>(
    (signal) => (query === "" ? Promise.resolve(null) : findKeepers(api, query, p.id, signal)),
    [query],
  );
  const seq = useRef(0);
  const [preview, setPreview] = useState<Preview>({ state: "idle" });
  const merge = useAction();

  const choose = (keeper: ProspectRow) => {
    const mine = ++seq.current;
    merge.clear();
    setPreview({ state: "pending", keeper });
    api.post<MergeReport>(`/api/v1/prospects/${keeper.id}/merge`, { mergeId: p.id, dryRun: true }).then(
      (report) => {
        if (mounted.current && mine === seq.current) setPreview({ state: "ready", keeper, report });
      },
      (e: unknown) => {
        if (mounted.current && mine === seq.current) setPreview({ state: "error", keeper, error: errorText(e) });
      },
    );
  };

  return (
    <section class="panel merge" aria-label="Merge into another prospect">
      <h3>Merge into another prospect</h3>
      <p class="note">
        Pick the prospect to keep. This one's contacts, drafts, search results and linked records move to it, its empty
        fields are filled from this one, and this one goes to the trash.
      </p>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          seq.current++; // a new search makes an open preview stale
          setPreview({ state: "idle" });
          setQuery(q.trim());
        }}
      >
        <Field label="Find the prospect to keep" hint="A name, a place, or #id">
          {(id) => (
            <input id={id} type="search" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
          )}
        </Field>
        <button type="submit" class="btn btn-secondary" disabled={q.trim() === ""}>
          Find
        </button>
      </form>
      {query !== "" && found.loading && <p class="muted">Searching…</p>}
      <ErrorMessage error={found.error} />
      {found.data && found.data.length === 0 && !found.loading && (
        <p class="muted">No other active prospect matches.</p>
      )}
      {found.data && found.data.length > 0 && (
        <ul class="plain merge-candidates" aria-label="Prospects to keep">
          {found.data.map((k) => (
            <li key={k.id}>
              <button
                type="button"
                class="link-button"
                aria-pressed={preview.state !== "idle" && preview.keeper.id === k.id}
                onClick={() => choose(k)}
              >
                {k.name}
              </button>{" "}
              <span class="muted">
                #{k.id}
                {k.location ? ` · ${k.location}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
      {preview.state === "pending" && (
        <p class="muted" role="status">
          Checking what would move…
        </p>
      )}
      {preview.state === "error" && <ErrorMessage error={preview.error} />}
      {preview.state === "ready" && (
        <MergePreview
          p={p}
          keeper={preview.keeper}
          report={preview.report}
          action={merge}
          onConfirm={() =>
            void merge
              .run(() =>
                api.post<MergeReport>(`/api/v1/prospects/${preview.keeper.id}/merge`, {
                  mergeId: p.id,
                  dryRun: false,
                }),
              )
              .then((r) => {
                if (r !== undefined) onMerged(preview.keeper.id);
              })
          }
        />
      )}
      <div class="row">
        <button type="button" class="btn btn-secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </section>
  );
}

function MergePreview(props: {
  p: ProspectRow;
  keeper: ProspectRow;
  report: MergeReport;
  action: Action;
  onConfirm: () => void;
}) {
  const { p, keeper, report, action } = props;
  const m = report.moved;
  const folded = m.contactsMergedInto.length;
  const label = (f: string) => MERGE_FIELD_LABELS[f] ?? f;
  return (
    <section class="merge-preview" aria-label="Merge preview">
      <p>
        <strong>{p.name}</strong> (#{p.id}) will be merged into <strong>{keeper.name}</strong> (#{keeper.id}).
      </p>
      <ul>
        <li>
          Contacts moved: {m.contacts}
          {folded > 0 ? ` (${folded} matched an existing contact and are combined with it)` : ""}
        </li>
        <li>Outreach drafts moved: {m.outreach}</li>
        <li>Search results moved: {m.sources}</li>
        <li>Linked records moved: {m.records}</li>
      </ul>
      <p>
        {report.filledFields.length > 0
          ? `Filled in on ${keeper.name}: ${report.filledFields.map(label).join(", ")}`
          : `No empty field of ${keeper.name} is filled.`}
      </p>
      {report.conflicts.length > 0 && (
        <>
          <p>These differ — the kept prospect's value stays, this one's is dropped:</p>
          <ul class="merge-conflicts">
            {report.conflicts.map((c) => (
              <li key={c.field}>
                {label(c.field)}: keeps “{c.kept}”, drops “{c.dropped}”
              </li>
            ))}
          </ul>
        </>
      )}
      {report.warnings.map((w) => (
        <p key={w} class="warning">
          {w}
        </p>
      ))}
      <ActionButton action={action} kind="danger" pendingLabel="Merging…" onClick={props.onConfirm}>
        Merge into {keeper.name}
      </ActionButton>
    </section>
  );
}
