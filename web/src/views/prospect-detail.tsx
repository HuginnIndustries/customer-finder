// spec-M35 web/views/prospect-detail — one prospect in a modal (spec-R178: list + detail): fields as text, validated
// links, source badges / statements / OSM credit / caveats (spec-R172, R241, R242, R252), status transitions (SM1),
// notes, contacts (verified vs AI-extracted vs dataset, spec-R172), Find contacts (an operation owned by the modal:
// closing it cancels, late answers are ignored — spec-R174, R179), outreach drafts with copy / email / mark sent
// (spec-R085, SM3), trash. A05 (MS21d web part, prospect-actions.tsx): the field edit form, "Append a note", "Merge
// into…" with a dry-run preview, and the "Added by an agent" badge on prospects, contacts and drafts an MCP client
// wrote (spec-R275, R276, R277, R278); PR #2 review P2-2: the "Edited by an agent" badge on those an MCP client edited
// last (`updatedVia`).
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type {
  ContactRow,
  GeneratedDraft,
  OutreachRow,
  ProspectDetailResponse,
  ProspectRow,
} from "../../../src/server/api-types.js";
import { errorText } from "../api.js";
import {
  AGENT_BADGE,
  AgentBadge,
  AgentEditBadge,
  AI_BADGE,
  Caveats,
  Labels,
  OsmBadge,
  OsmCredit,
  ProvenanceBadge,
  Statements,
} from "../components/attribution.js";
import {
  ActionButton,
  DoneMessage,
  ErrorMessage,
  ExternalLink,
  Field,
  formatDate,
  Modal,
  Progress,
  ReportView,
} from "../components/ui.js";
import { STATUS_LABELS, useAction, useApi, useMounted, useOperation } from "../state.js";
import { AppendNote, EditFields, MergePanel } from "./prospect-actions.js";

const CONTACT_ORIGIN: Record<string, string> = {
  website: "From the website",
  search: "From a search result",
  ai_guess: "AI-extracted — check before use",
  manual: "Added by you",
  dataset: "From a dataset",
};

/** The origin badge text of a contact; a manual contact an MCP client added says so (A05 spec-R277). */
export function contactOrigin(c: Pick<ContactRow, "provenance" | "createdVia">): string {
  if (c.createdVia === "agent" && c.provenance === "manual") return AGENT_BADGE;
  return CONTACT_ORIGIN[c.provenance] ?? c.provenance;
}

const OUTREACH_STATUS: Record<string, string> = {
  drafted: "Draft",
  sent: "Sent",
  replied: "Replied",
  bounced: "Bounced",
};

export function ProspectDetailModal(props: {
  id: number;
  onClose: () => void;
  onChanged: () => void;
  /** Opens another prospect in the modal (after a merge: the kept one); absent → the modal closes instead. */
  onOpen?: (id: number) => void;
}) {
  const { id, onClose, onChanged, onOpen } = props;
  const api = useApi();
  const mounted = useMounted();
  const seq = useRef(0);
  const [detail, setDetail] = useState<ProspectDetailResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api.get<ProspectDetailResponse>(`/api/v1/prospects/${id}`);
      if (mounted.current && mine === seq.current) setDetail(d);
    } catch (e) {
      if (mounted.current && mine === seq.current) setLoadError(errorText(e));
    }
  }, [api, id, mounted]);

  useEffect(() => {
    setDetail(null);
    setLoadError(null);
    void load();
  }, [load]);

  const refresh = useCallback(() => {
    void load();
    onChanged();
  }, [load, onChanged]);

  const title = detail?.prospect.name ?? "Prospect";
  return (
    <Modal title={title} onClose={onClose} wide>
      <ErrorMessage error={loadError} />
      {!detail && !loadError && <p class="muted">Loading…</p>}
      {detail && (
        <DetailBody detail={detail} refresh={refresh} onClose={onClose} onChanged={onChanged} onOpen={onOpen} />
      )}
    </Modal>
  );
}

function DetailBody(props: {
  detail: ProspectDetailResponse;
  refresh: () => void;
  onClose: () => void;
  onChanged: () => void;
  onOpen?: ((id: number) => void) | undefined;
}) {
  const { detail, refresh } = props;
  const p = detail.prospect;
  const att = detail.attribution;
  const api = useApi();
  const trash = useAction();
  const edit = useAction();
  const [editing, setEditing] = useState(false);
  const [merging, setMerging] = useState(false);
  const trashed = p.deletedAt !== null;
  return (
    <div class="detail">
      <div class="badges">
        <ProvenanceBadge provenance={p.provenance} createdVia={p.createdVia} />
        <AgentEditBadge updatedVia={p.updatedVia} />
        {att.badges.map((b) => (
          <OsmBadge key={b.url} badge={b} />
        ))}
        <Labels labels={att.labels} />
        {trashed && <span class="badge badge-warn">In the trash</span>}
      </div>
      {p.provenance === "ai_knowledge" && <p class="note">{AI_BADGE}. Check every detail before you use it.</p>}
      {editing ? (
        <EditFields
          p={p}
          action={edit}
          onSaved={() => {
            setEditing(false);
            refresh();
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          <Fields p={p} />
          {!trashed && (
            <div class="row">
              <button
                type="button"
                class="btn btn-secondary btn-small"
                onClick={() => {
                  edit.clear();
                  setEditing(true);
                }}
              >
                Edit details
              </button>
              <DoneMessage text={edit.done} />
            </div>
          )}
        </>
      )}
      <Statements statements={att.statements} />
      <Caveats caveats={att.caveats} />
      {att.osmCredit && <OsmCredit credit={att.osmCredit} />}
      {/* keyed by the stored notes: a saved change remounts with the new value (no reset effect racing the user) */}
      {!trashed && <StatusAndNotes key={p.notes ?? ""} p={p} onSaved={refresh} />}
      {!trashed && <AppendNote prospectId={p.id} onSaved={refresh} />}
      <Contacts prospectId={p.id} contacts={detail.contacts} onChanged={refresh} disabled={trashed} />
      <Outreach prospectId={p.id} contacts={detail.contacts} outreach={detail.outreach} onChanged={refresh} />
      {detail.sources.length > 0 && (
        <section>
          <h3>Search results behind this prospect</h3>
          <ul class="plain">
            {detail.sources.map((s) => (
              <li key={s.id}>
                <ExternalLink url={s.url} label={s.title ?? s.url} /> <span class="muted">{s.provider}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!trashed && merging && (
        <MergePanel
          p={p}
          onCancel={() => setMerging(false)}
          onMerged={(keepId) => {
            props.onChanged();
            if (props.onOpen) props.onOpen(keepId);
            else props.onClose();
          }}
        />
      )}
      {!trashed && (
        <div class="row">
          {!merging && (
            <button type="button" class="btn btn-secondary" onClick={() => setMerging(true)}>
              Merge into…
            </button>
          )}
          <ActionButton
            action={trash}
            kind="danger"
            pendingLabel="Moving to trash…"
            onClick={() =>
              void trash
                .run(() => api.post(`/api/v1/prospects/${p.id}/trash`))
                .then((r) => {
                  if (r !== undefined) {
                    props.onChanged();
                    props.onClose();
                  }
                })
            }
          >
            Move to trash
          </ActionButton>
        </div>
      )}
    </div>
  );
}

function Fields(props: { p: ProspectRow }) {
  const { p } = props;
  const rows: [string, ComponentChildren][] = [];
  rows.push(["Type", p.type]);
  if (p.location) rows.push(["Location", p.location]);
  if (p.address) rows.push(["Address", p.address]);
  if (p.website) rows.push(["Website", <ExternalLink key="w" url={p.website} />]);
  if (p.mainPhone) rows.push(["Phone", p.mainPhone]);
  if (p.mainEmail) rows.push(["Email", p.mainEmail]);
  if (p.eventName || p.eventDateText) rows.push(["Event", [p.eventName, p.eventDateText].filter(Boolean).join(" — ")]);
  if (p.calendarFeedUrl) rows.push(["Calendar feed", <ExternalLink key="c" url={p.calendarFeedUrl} />]);
  rows.push(["Added", formatDate(p.createdAt)]);
  return (
    <>
      {p.description && <p class="description">{p.description}</p>}
      <dl class="fields">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function StatusAndNotes(props: { p: ProspectRow; onSaved: () => void }) {
  const { p, onSaved } = props;
  const api = useApi();
  const status = useAction();
  const notesAction = useAction();
  const [notes, setNotes] = useState(p.notes ?? "");
  return (
    <section>
      <h3>Pipeline</h3>
      <Field label="Status">
        {(id) => (
          <select
            id={id}
            value={p.status}
            disabled={status.pending}
            onChange={(e) => {
              const to = (e.target as HTMLSelectElement).value;
              void status
                .run(() => api.patch(`/api/v1/prospects/${p.id}`, { status: to }))
                .then((r) => {
                  if (r !== undefined) onSaved();
                });
            }}
          >
            {Object.entries(STATUS_LABELS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        )}
      </Field>
      <ErrorMessage error={status.error} />
      <Field label="Notes">
        {(id) => (
          <textarea id={id} rows={3} value={notes} onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)} />
        )}
      </Field>
      <ActionButton
        action={notesAction}
        pendingLabel="Saving…"
        onClick={() =>
          void notesAction
            .run(() => api.patch(`/api/v1/prospects/${p.id}`, { notes: notes === "" ? null : notes }), "Saved")
            .then((r) => {
              if (r !== undefined) onSaved();
            })
        }
      >
        Save notes
      </ActionButton>
    </section>
  );
}

function Contacts(props: { prospectId: number; contacts: ContactRow[]; onChanged: () => void; disabled: boolean }) {
  const { prospectId, contacts, onChanged, disabled } = props;
  const api = useApi();
  const op = useOperation<unknown>();
  const act = useAction();
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", title: "", email: "", phone: "" });
  return (
    <section>
      <h3>Contacts</h3>
      {contacts.length === 0 && <p class="muted">No contacts yet.</p>}
      <ul class="contacts">
        {contacts.map((c) => (
          <li key={c.id}>
            <strong>{c.name}</strong>
            {c.title && <span> — {c.title}</span>}
            {c.isPrimary && <span class="badge">Primary</span>}
            {c.verified && (
              <span class="badge badge-verified" title="The email address was seen on the page">
                ✓ Verified
              </span>
            )}
            <span class={c.createdVia === "agent" ? "badge badge-agent" : "badge badge-origin"}>
              {contactOrigin(c)}
            </span>
            <AgentEditBadge updatedVia={c.updatedVia} />
            <div class="contact-lines">
              {c.email && <span>{c.email}</span>} {c.phone && <span>{c.phone}</span>}
              {c.sourceUrl && <ExternalLink url={c.sourceUrl} label="source page" />}
            </div>
            {!disabled && (
              <div class="row">
                {!c.isPrimary && (
                  <button
                    type="button"
                    class="btn btn-secondary btn-small"
                    disabled={act.pending}
                    onClick={() =>
                      void act
                        .run(() => api.post(`/api/v1/contacts/${c.id}/primary`))
                        .then((r) => {
                          if (r !== undefined) onChanged();
                        })
                    }
                  >
                    Make primary
                  </button>
                )}
                <button
                  type="button"
                  class="btn btn-secondary btn-small"
                  disabled={act.pending}
                  onClick={() =>
                    void act
                      .run(async () => {
                        await api.del(`/api/v1/contacts/${c.id}`);
                        return true;
                      })
                      .then((r) => {
                        if (r) onChanged();
                      })
                  }
                >
                  Delete
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <ErrorMessage error={act.error} />
      {!disabled && (
        <div class="row">
          <button
            type="button"
            class="btn btn-primary"
            disabled={op.running}
            onClick={() =>
              void op
                .start(() => api.post<{ operationId: string }>(`/api/v1/prospects/${prospectId}/find-contacts`))
                .then((f) => {
                  if (f) onChanged();
                })
            }
          >
            {op.running ? "Finding contacts…" : "Find contacts"}
          </button>
          <button type="button" class="btn btn-secondary" onClick={() => setAdding(!adding)}>
            {adding ? "Cancel" : "Add contact"}
          </button>
        </div>
      )}
      <Progress events={op.events} running={op.running} onCancel={op.cancel} />
      <ErrorMessage error={op.error} />
      {op.final && <ReportView report={op.final.report} />}
      {adding && (
        <form
          class="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act
              .run(() =>
                api.post(`/api/v1/prospects/${prospectId}/contacts`, {
                  name: form.name,
                  title: form.title || null,
                  email: form.email || null,
                  phone: form.phone || null,
                }),
              )
              .then((r) => {
                if (r !== undefined) {
                  setAdding(false);
                  setForm({ name: "", title: "", email: "", phone: "" });
                  onChanged();
                }
              });
          }}
        >
          {(["name", "title", "email", "phone"] as const).map((k) => (
            <Field key={k} label={k[0]?.toUpperCase() + k.slice(1)}>
              {(id) => (
                <input
                  id={id}
                  value={form[k]}
                  required={k === "name"}
                  onInput={(e) => setForm({ ...form, [k]: (e.target as HTMLInputElement).value })}
                />
              )}
            </Field>
          ))}
          <button type="submit" class="btn btn-primary" disabled={act.pending}>
            {act.pending ? "Saving…" : "Save contact"}
          </button>
        </form>
      )}
    </section>
  );
}

/** Copies exact text with the async clipboard API (spec-R085). */
export async function copyText(text: string): Promise<void> {
  if (!navigator.clipboard?.writeText) throw new Error("Copying is not available in this browser");
  await navigator.clipboard.writeText(text);
}

function Outreach(props: {
  prospectId: number;
  contacts: ContactRow[];
  outreach: OutreachRow[];
  onChanged: () => void;
}) {
  const { prospectId, contacts, outreach, onChanged } = props;
  const api = useApi();
  const gen = useOperation<GeneratedDraft>();
  const save = useAction();
  const [contactId, setContactId] = useState<number | null>(contacts.find((c) => c.isPrimary)?.id ?? null);
  const [draft, setDraft] = useState<{ subject: string; body: string; promptVersion: string | null } | null>(null);
  return (
    <section>
      <h3>Outreach</h3>
      {outreach.map((o) => (
        <DraftCard key={o.id} o={o} onChanged={onChanged} />
      ))}
      <div class="row">
        {contacts.length > 0 && (
          <Field label="Write to">
            {(id) => (
              <select
                id={id}
                value={contactId === null ? "" : String(contactId)}
                onChange={(e) => {
                  const v = (e.target as HTMLSelectElement).value;
                  setContactId(v === "" ? null : Number(v));
                }}
              >
                <option value="">The organisation</option>
                {contacts.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        <button
          type="button"
          class="btn btn-primary"
          disabled={gen.running}
          onClick={() =>
            void gen
              .start(() =>
                api.post<{ operationId: string }>(`/api/v1/prospects/${prospectId}/outreach/generate`, { contactId }),
              )
              .then((f) => {
                if (f?.value)
                  setDraft({ subject: f.value.subject, body: f.value.body, promptVersion: f.value.promptVersion });
              })
          }
        >
          {gen.running ? "Writing a draft…" : "Write a draft"}
        </button>
        <button
          type="button"
          class="btn btn-secondary"
          onClick={() => setDraft({ subject: "", body: "", promptVersion: null })}
        >
          Blank draft
        </button>
      </div>
      <Progress events={gen.events} running={gen.running} onCancel={gen.cancel} />
      <ErrorMessage error={gen.error} />
      {gen.final && gen.final.event !== "done" && <ReportView report={gen.final.report} />}
      {draft && (
        <form
          class="draft-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void save
              .run(() =>
                api.post(`/api/v1/prospects/${prospectId}/outreach`, {
                  subject: draft.subject,
                  body: draft.body,
                  contactId,
                  origin: draft.promptVersion ? "llm" : "manual",
                  promptVersion: draft.promptVersion,
                }),
              )
              .then((r) => {
                if (r !== undefined) {
                  setDraft(null);
                  onChanged();
                }
              });
          }}
        >
          <Field label="Subject">
            {(id) => (
              <input
                id={id}
                value={draft.subject}
                onInput={(e) => setDraft({ ...draft, subject: (e.target as HTMLInputElement).value })}
              />
            )}
          </Field>
          <Field label="Body">
            {(id) => (
              <textarea
                id={id}
                rows={8}
                value={draft.body}
                onInput={(e) => setDraft({ ...draft, body: (e.target as HTMLTextAreaElement).value })}
              />
            )}
          </Field>
          <div class="row">
            <button type="submit" class="btn btn-primary" disabled={save.pending}>
              {save.pending ? "Saving…" : "Save draft"}
            </button>
            <button type="button" class="btn btn-secondary" onClick={() => setDraft(null)}>
              Discard
            </button>
          </div>
          <ErrorMessage error={save.error} />
        </form>
      )}
    </section>
  );
}

function DraftCard(props: { o: OutreachRow; onChanged: () => void }) {
  const { o, onChanged } = props;
  const api = useApi();
  const act = useAction();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (what: "subject" | "body") =>
    void act.run(async () => {
      await copyText((what === "subject" ? o.subject : o.body) ?? "");
      setCopied(what === "subject" ? "Subject copied" : "Body copied");
    });
  return (
    <article class="draft">
      <header>
        <strong>{o.subject ?? "(no subject)"}</strong>{" "}
        <span class="badge">{OUTREACH_STATUS[o.status] ?? o.status}</span>
        {o.createdVia === "agent" && <AgentBadge />}
        <AgentEditBadge updatedVia={o.updatedVia} />
        {o.recipientEmail && <span class="muted"> to {o.recipientEmail}</span>}
        {o.sentAt && <span class="muted"> · sent {formatDate(o.sentAt)}</span>}
      </header>
      <pre class="draft-body">{o.body ?? ""}</pre>
      <div class="row">
        <button type="button" class="btn btn-secondary btn-small" onClick={() => copy("subject")}>
          Copy subject
        </button>
        <button type="button" class="btn btn-secondary btn-small" onClick={() => copy("body")}>
          Copy body
        </button>
        <button
          type="button"
          class="btn btn-secondary btn-small"
          disabled={act.pending}
          onClick={() =>
            void act.run(async () => {
              const r = await api.get<{ href?: string; tooLong?: boolean }>(`/api/v1/outreach/${o.id}/mailto`);
              if (r.tooLong || !r.href)
                throw new Error("Too long for an email link — copy the subject and body instead");
              // the explicit email action is the only producer of mailto: links (spec-R171)
              location.href = r.href;
            })
          }
        >
          Open in email app
        </button>
        {o.status === "drafted" && (
          <button
            type="button"
            class="btn btn-primary btn-small"
            disabled={act.pending}
            onClick={() =>
              void act
                .run(() => api.post(`/api/v1/outreach/${o.id}/status`, { status: "sent" }))
                .then((r) => {
                  if (r !== undefined) onChanged();
                })
            }
          >
            Mark sent
          </button>
        )}
        {o.status === "sent" && (
          <>
            <button
              type="button"
              class="btn btn-secondary btn-small"
              disabled={act.pending}
              onClick={() =>
                void act
                  .run(() => api.post(`/api/v1/outreach/${o.id}/status`, { status: "replied" }))
                  .then((r) => {
                    if (r !== undefined) onChanged();
                  })
              }
            >
              Mark replied
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-small"
              disabled={act.pending}
              onClick={() =>
                void act
                  .run(() => api.post(`/api/v1/outreach/${o.id}/status`, { status: "bounced" }))
                  .then((r) => {
                    if (r !== undefined) onChanged();
                  })
              }
            >
              Mark bounced
            </button>
          </>
        )}
        <button
          type="button"
          class="btn btn-secondary btn-small"
          disabled={act.pending}
          onClick={() =>
            void act.run(async () => {
              await api.del(`/api/v1/outreach/${o.id}`);
              onChanged();
            })
          }
        >
          Delete
        </button>
      </div>
      {copied && !act.error && (
        <p class="ok" role="status">
          {copied}
        </p>
      )}
      <ErrorMessage error={act.error} />
    </article>
  );
}
