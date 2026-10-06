// spec-M35 web/views/catalogue — organisation types (D038): add / edit / disable / delete types, their web-search
// templates and per-source mappings (spec-R213, R214, selector JSON validated by the server), restore built-ins
// (spec-R216), and the AI "suggest types" review (spec-R217, T-WEB-12): each suggestion with Approve / Edit / Reject,
// nothing saved until Approve, approved types marked "AI-suggested".
import { useState } from "preact/hooks";
import type {
  ApproveResult,
  CatalogueTypeView,
  SourceView,
  Suggestion,
  SuggestValue,
} from "../../../src/server/api-types.js";
import { ActionButton, Confirm, ErrorMessage, Field, Progress, ReportView } from "../components/ui.js";
import { useAction, useApi, useLoad, useOperation } from "../state.js";

export const AI_SUGGESTED = "AI-suggested";

export function CatalogueView() {
  const api = useApi();
  const cat = useLoad((s) => api.get<CatalogueTypeView[]>("/api/v1/catalogue", { signal: s }), []);
  const sources = useLoad((s) => api.get<SourceView[]>("/api/v1/sources", { signal: s }), []);
  const [open, setOpen] = useState<string | null>(null);
  const restore = useAction();
  const sourceIds = (sources.data ?? []).map((s) => s.id).filter((id) => id !== "web_search" && id !== "ai_knowledge");
  return (
    <section>
      <h1>Organisation types</h1>
      <p class="muted">
        Types decide what discovery looks for: web-search templates, OpenStreetMap tags and dataset codes per type.
      </p>
      <ErrorMessage error={cat.error} />
      <ul class="types">
        {(cat.data ?? []).map((t) => (
          <li key={t.id} class={t.enabled ? "" : "disabled"}>
            <button
              type="button"
              class="link-button"
              aria-expanded={open === t.id}
              onClick={() => setOpen(open === t.id ? null : t.id)}
            >
              {t.label}
            </button>{" "}
            <span class="muted mono">{t.id}</span>
            {!t.enabled && <span class="badge">disabled</span>}
            {t.origin === "suggested" && <span class="badge badge-ai">{AI_SUGGESTED}</span>}
            {t.origin === "user" && <span class="badge">yours</span>}
            {open === t.id && <TypeEditor t={t} sourceIds={sourceIds} onChanged={cat.reload} />}
          </li>
        ))}
      </ul>
      <AddType onAdded={cat.reload} />
      <div class="row">
        <ActionButton
          action={restore}
          onClick={() =>
            void restore
              .run(
                () => api.post<{ restored: number }>("/api/v1/catalogue/restore-builtins"),
                (r) => `Restored ${r.restored} built-in entries`,
              )
              .then(() => cat.reload())
          }
        >
          Restore built-in types and mappings
        </ActionButton>
      </div>
      <SuggestTypes onApproved={cat.reload} />
    </section>
  );
}

function AddType(props: { onAdded: () => void }) {
  const api = useApi();
  const act = useAction();
  const [f, setF] = useState({ id: "", label: "", pluralLabel: "" });
  return (
    <form
      class="inline-form"
      aria-label="Add a type"
      onSubmit={(e) => {
        e.preventDefault();
        void act
          .run(() =>
            api.post("/api/v1/catalogue/types", {
              id: f.id.trim(),
              label: f.label.trim(),
              pluralLabel: f.pluralLabel.trim() || `${f.label.trim()}s`,
            }),
          )
          .then((r) => {
            if (r !== undefined) {
              setF({ id: "", label: "", pluralLabel: "" });
              props.onAdded();
            }
          });
      }}
    >
      <h2>Add a type</h2>
      <Field label="Id" hint="lower-case letters, digits and _">
        {(id) => (
          <input
            id={id}
            value={f.id}
            required
            onInput={(e) => setF({ ...f, id: (e.target as HTMLInputElement).value })}
          />
        )}
      </Field>
      <Field label="Label">
        {(id) => (
          <input
            id={id}
            value={f.label}
            required
            onInput={(e) => setF({ ...f, label: (e.target as HTMLInputElement).value })}
          />
        )}
      </Field>
      <Field label="Plural label">
        {(id) => (
          <input
            id={id}
            value={f.pluralLabel}
            onInput={(e) => setF({ ...f, pluralLabel: (e.target as HTMLInputElement).value })}
          />
        )}
      </Field>
      <button type="submit" class="btn btn-primary" disabled={act.pending}>
        {act.pending ? "Adding…" : "Add type"}
      </button>
      <ErrorMessage error={act.error} />
    </form>
  );
}

function TypeEditor(props: { t: CatalogueTypeView; sourceIds: string[]; onChanged: () => void }) {
  const { t, onChanged } = props;
  const api = useApi();
  const act = useAction();
  const [f, setF] = useState({ label: t.label, pluralLabel: t.pluralLabel, coverageNote: t.coverageNote ?? "" });
  const [tpl, setTpl] = useState("");
  const [map, setMap] = useState({ sourceId: props.sourceIds[0] ?? "osm_extract", selector: "" });
  const [deleting, setDeleting] = useState(false);
  const done = (r: unknown) => {
    if (r !== undefined) onChanged();
  };
  return (
    <div class="type-editor">
      <form
        class="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          void act
            .run(
              () =>
                api.patch(`/api/v1/catalogue/types/${t.id}`, {
                  label: f.label,
                  pluralLabel: f.pluralLabel,
                  coverageNote: f.coverageNote.trim() === "" ? null : f.coverageNote,
                }),
              "Saved",
            )
            .then(done);
        }}
      >
        <Field label="Label">
          {(id) => (
            <input
              id={id}
              value={f.label}
              onInput={(e) => setF({ ...f, label: (e.target as HTMLInputElement).value })}
            />
          )}
        </Field>
        <Field label="Plural label">
          {(id) => (
            <input
              id={id}
              value={f.pluralLabel}
              onInput={(e) => setF({ ...f, pluralLabel: (e.target as HTMLInputElement).value })}
            />
          )}
        </Field>
        <Field label="Coverage note">
          {(id) => (
            <input
              id={id}
              value={f.coverageNote}
              onInput={(e) => setF({ ...f, coverageNote: (e.target as HTMLInputElement).value })}
            />
          )}
        </Field>
        <button type="submit" class="btn btn-primary btn-small" disabled={act.pending}>
          Save
        </button>
        <button
          type="button"
          class="btn btn-secondary btn-small"
          disabled={act.pending}
          onClick={() =>
            void act.run(() => api.patch(`/api/v1/catalogue/types/${t.id}`, { enabled: !t.enabled })).then(done)
          }
        >
          {t.enabled ? "Disable" : "Enable"}
        </button>
        {t.id !== "other" && (
          <button type="button" class="btn btn-secondary btn-small" onClick={() => setDeleting(true)}>
            Delete…
          </button>
        )}
      </form>
      <ErrorMessage error={act.error} />
      <h3>Web-search templates</h3>
      <ul class="plain">
        {t.templates.map((x) => (
          <li key={x.id} class={x.enabled ? "" : "disabled"}>
            <span>{x.template}</span>{" "}
            <button
              type="button"
              class="btn btn-secondary btn-small"
              disabled={act.pending}
              onClick={() =>
                void act.run(() => api.patch(`/api/v1/catalogue/templates/${x.id}`, { enabled: !x.enabled })).then(done)
              }
            >
              {x.enabled ? "Disable" : "Enable"}
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-small"
              disabled={act.pending}
              onClick={() =>
                void act
                  .run(async () => {
                    await api.del(`/api/v1/catalogue/templates/${x.id}`);
                    return true;
                  })
                  .then(done)
              }
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          void act
            .run(() => api.post(`/api/v1/catalogue/types/${t.id}/templates`, { template: tpl }))
            .then((r) => {
              if (r !== undefined) {
                setTpl("");
                onChanged();
              }
            });
        }}
      >
        <Field label="New template" hint="e.g. “youth soccer clubs” — the location is added automatically">
          {(id) => <input id={id} value={tpl} onInput={(e) => setTpl((e.target as HTMLInputElement).value)} />}
        </Field>
        <button type="submit" class="btn btn-secondary btn-small" disabled={act.pending || tpl.trim() === ""}>
          Add template
        </button>
      </form>
      <h3>Source mappings</h3>
      <ul class="plain">
        {t.mappings.map((m) => (
          <li key={m.id} class={m.enabled ? "" : "disabled"}>
            <span class="mono">
              {m.sourceId}: {JSON.stringify(m.selector)}
            </span>{" "}
            <button
              type="button"
              class="btn btn-secondary btn-small"
              disabled={act.pending}
              onClick={() =>
                void act.run(() => api.patch(`/api/v1/catalogue/mappings/${m.id}`, { enabled: !m.enabled })).then(done)
              }
            >
              {m.enabled ? "Disable" : "Enable"}
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-small"
              disabled={act.pending}
              onClick={() =>
                void act
                  .run(async () => {
                    await api.del(`/api/v1/catalogue/mappings/${m.id}`);
                    return true;
                  })
                  .then(done)
              }
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          void act
            .run(async () => {
              let selector: unknown;
              try {
                selector = JSON.parse(map.selector);
              } catch {
                throw new Error('The selector must be JSON, e.g. {"key":"amenity","values":["library"]}');
              }
              return api.post(`/api/v1/catalogue/types/${t.id}/mappings`, { sourceId: map.sourceId, selector });
            }, "Mapping added — records are re-classified")
            .then((r) => {
              if (r !== undefined) {
                setMap({ ...map, selector: "" });
                onChanged();
              }
            });
        }}
      >
        <Field label="Source">
          {(id) => (
            <select
              id={id}
              value={map.sourceId}
              onChange={(e) => setMap({ ...map, sourceId: (e.target as HTMLSelectElement).value })}
            >
              {props.sourceIds.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Selector (JSON)">
          {(id) => (
            <input
              id={id}
              class="mono"
              value={map.selector}
              placeholder='{"key":"amenity","values":["library"]}'
              onInput={(e) => setMap({ ...map, selector: (e.target as HTMLInputElement).value })}
            />
          )}
        </Field>
        <button type="submit" class="btn btn-secondary btn-small" disabled={act.pending || map.selector.trim() === ""}>
          Add mapping
        </button>
      </form>
      {act.done && (
        <p class="ok" role="status">
          {act.done}
        </p>
      )}
      {deleting && (
        <Confirm
          title={`Delete ${t.label}?`}
          confirmLabel="Delete type"
          danger
          onCancel={() => setDeleting(false)}
          onConfirm={() => {
            setDeleting(false);
            void act
              .run(async () => {
                await api.del(`/api/v1/catalogue/types/${t.id}`);
                return true;
              })
              .then(done);
          }}
        >
          <p>A type that prospects use cannot be deleted — disable it instead.</p>
        </Confirm>
      )}
    </div>
  );
}

type Editable = Suggestion & { key: string };

/** The suggest-types review: nothing is saved until Approve (spec-R217). */
export function SuggestTypes(props: { onApproved: () => void }) {
  const api = useApi();
  const op = useOperation<SuggestValue>();
  const approve = useAction();
  const [items, setItems] = useState<Editable[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const start = () =>
    void op
      .start(() => api.post<{ operationId: string }>("/api/v1/catalogue/suggest"))
      .then((f) => {
        const list = f?.value?.suggestions ?? [];
        setItems(list.map((s, i) => ({ ...s, key: `${s.type_id}:${i}` })));
      });
  const update = (key: string, patch: Partial<Suggestion>) =>
    setItems(items.map((x) => (x.key === key ? ({ ...x, ...patch } as Editable) : x)));
  return (
    <section aria-labelledby="h-suggest">
      <h2 id="h-suggest">Suggest types with AI</h2>
      <p class="muted">
        Your AI provider suggests organisation types that fit your business profile. Nothing is saved until you approve
        a suggestion.
      </p>
      <button type="button" class="btn btn-secondary" disabled={op.running} onClick={start}>
        {op.running ? "Asking your AI provider…" : "Suggest types"}
      </button>
      <Progress events={op.events} running={op.running} onCancel={op.cancel} />
      <ErrorMessage error={op.error ?? approve.error} />
      {op.final && op.final.event !== "done" && <ReportView report={op.final.report} />}
      {op.final?.event === "done" && items.length === 0 && !approve.done && (
        <p class="muted">No new types suggested.</p>
      )}
      {approve.done && (
        <p class="ok" role="status">
          {approve.done}
        </p>
      )}
      <ul class="suggestions">
        {items.map((s) => (
          <li key={s.key} class="card">
            <strong>{s.action === "new_type" ? s.label : s.type_id}</strong>{" "}
            <span class="badge badge-ai">{AI_SUGGESTED}</span>
            <span class="muted"> {s.action === "new_type" ? "new type" : "enable an existing type"}</span>
            {s.rationale && <p>{s.rationale}</p>}
            {editing === s.key ? (
              <div class="inline-form">
                {s.action === "new_type" && (
                  <>
                    <Field label="Label">
                      {(id) => (
                        <input
                          id={id}
                          value={s.label}
                          onInput={(e) => update(s.key, { label: (e.target as HTMLInputElement).value })}
                        />
                      )}
                    </Field>
                    <Field label="Plural label">
                      {(id) => (
                        <input
                          id={id}
                          value={s.plural_label}
                          onInput={(e) => update(s.key, { plural_label: (e.target as HTMLInputElement).value })}
                        />
                      )}
                    </Field>
                  </>
                )}
                <Field label="Web-search queries (one per line)">
                  {(id) => (
                    <textarea
                      id={id}
                      rows={3}
                      value={s.web_queries.join("\n")}
                      onInput={(e) =>
                        update(s.key, {
                          web_queries: (e.target as HTMLTextAreaElement).value
                            .split("\n")
                            .map((q) => q.trim())
                            .filter(Boolean),
                        })
                      }
                    />
                  )}
                </Field>
                <button type="button" class="btn btn-secondary btn-small" onClick={() => setEditing(null)}>
                  Done editing
                </button>
              </div>
            ) : (
              <ul class="plain small">
                {s.web_queries.map((q) => (
                  <li key={q}>Search: {q}</li>
                ))}
                {s.action === "new_type" &&
                  s.osm_tags.map((t) => (
                    <li key={`${t.key}=${t.values.join(";")}`}>
                      OSM: {t.key}={t.values.join(";")}
                    </li>
                  ))}
              </ul>
            )}
            <div class="row">
              <button
                type="button"
                class="btn btn-primary btn-small"
                disabled={approve.pending}
                onClick={() => {
                  const { key, ...item } = s;
                  void approve
                    .run(
                      () =>
                        api.post<{ saved: ApproveResult }>("/api/v1/catalogue/suggestions/approve", { items: [item] }),
                      (r) =>
                        `Saved: ${[...r.saved.created, ...r.saved.enabled].join(", ") || "nothing new"} (${r.saved.templatesAdded} templates, ${r.saved.mappingsAdded} mappings)`,
                    )
                    .then((r) => {
                      if (r !== undefined) {
                        setItems((xs) => xs.filter((x) => x.key !== key));
                        props.onApproved();
                      }
                    });
                }}
              >
                Approve
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-small"
                onClick={() => setEditing(editing === s.key ? null : s.key)}
              >
                Edit
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-small"
                onClick={() => setItems(items.filter((x) => x.key !== s.key))}
              >
                Reject
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
