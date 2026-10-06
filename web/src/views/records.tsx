// spec-M35 web/views/records — the records browser (spec-R208): imported source records with filters, the source
// statement (publisher, vintage, licence, spec-R241), labels such as "Unverified (2009 import)" (spec-R255), the OSM
// badge per row and the OSM credit when OSM rows are listed (spec-R252), and "Add to pipeline" (promotion).
import { useState } from "preact/hooks";
import type { CatalogueTypeView, Page, RecordView, SourceView } from "../../../src/server/api-types.js";
import { isOsmSourceId, Labels, OsmBadge, OsmCredit } from "../components/attribution.js";
import { ErrorMessage, ExternalLink, Field } from "../components/ui.js";
import { useAction, useApi, useLoad } from "../state.js";

export function RecordsView(props: { onOpenProspect: (id: number) => void }) {
  const api = useApi();
  const types = useLoad((s) => api.get<CatalogueTypeView[]>("/api/v1/catalogue", { signal: s }), []);
  const sources = useLoad((s) => api.get<SourceView[]>("/api/v1/sources", { signal: s }), []);
  const [form, setForm] = useState({ q: "", type: "", source: "", state: "", near: "", radiusKm: "" });
  const [filter, setFilter] = useState(form);
  const [extra, setExtra] = useState<RecordView[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const promote = useAction();
  const [promoted, setPromoted] = useState<Record<number, number>>({});
  const query = (c: string | null) => {
    const u = new URLSearchParams({ limit: "100" });
    for (const [k, v] of Object.entries(filter)) if (v.trim() !== "") u.set(k, v.trim());
    if (c) u.set("cursor", c);
    return `/api/v1/records?${u}`;
  };
  const page = useLoad(
    async (s) => {
      const r = await api.get<Page<RecordView>>(query(null), { signal: s });
      setExtra([]);
      setCursor(r.nextCursor);
      return r;
    },
    [filter],
  );
  const more = useAction();
  const rows = [...(page.data?.items ?? []), ...extra];
  const set = (k: keyof typeof form) => (e: Event) => setForm({ ...form, [k]: (e.target as HTMLInputElement).value });
  return (
    <section>
      <h1>Records</h1>
      <p class="muted">
        Everything imported from datasets, OpenStreetMap and your lists. Add any record to your pipeline.
      </p>
      <form
        class="filters"
        onSubmit={(e) => {
          e.preventDefault();
          setFilter({ ...form });
        }}
      >
        <Field label="Search">{(id) => <input id={id} type="search" value={form.q} onInput={set("q")} />}</Field>
        <Field label="Type">
          {(id) => (
            <select id={id} value={form.type} onChange={set("type")}>
              <option value="">Any</option>
              {(types.data ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Source">
          {(id) => (
            <select id={id} value={form.source} onChange={set("source")}>
              <option value="">Any</option>
              {(sources.data ?? [])
                .filter((s) => s.id !== "web_search" && s.id !== "ai_knowledge")
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
            </select>
          )}
        </Field>
        <Field label="State">{(id) => <input id={id} size={3} value={form.state} onInput={set("state")} />}</Field>
        <Field label="Near (place)">{(id) => <input id={id} value={form.near} onInput={set("near")} />}</Field>
        <Field label="Radius km">
          {(id) => <input id={id} size={4} inputMode="decimal" value={form.radiusKm} onInput={set("radiusKm")} />}
        </Field>
        <button type="submit" class="btn btn-secondary">
          Search
        </button>
      </form>
      <ErrorMessage error={page.error ?? promote.error ?? more.error} />
      {page.loading && !page.data && <p class="muted">Loading…</p>}
      {page.data && rows.length === 0 && <p class="muted">No records match. Import data under Sources &amp; data.</p>}
      {rows.length > 0 && (
        <table class="list">
          <caption class="sr-only">Records</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Place</th>
              <th scope="col">Types</th>
              <th scope="col">Source</th>
              <th scope="col">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const linked = promoted[r.id] ?? r.linkedProspectId;
              return (
                <tr key={r.id}>
                  <td>
                    {r.name}
                    {r.website && (
                      <div>
                        <ExternalLink url={r.website} />
                      </div>
                    )}
                  </td>
                  <td>{[r.street, r.city, r.state, r.postcode].filter(Boolean).join(", ")}</td>
                  <td>{r.types.join(", ")}</td>
                  <td>
                    <span class="small">{r.statement.text}</span> {r.osm && <OsmBadge badge={r.osm} />}
                    <Labels labels={r.badges} />
                    {r.staleSince && <span class="badge badge-warn">no longer in the source</span>}
                  </td>
                  <td>
                    {linked ? (
                      <button type="button" class="link-button" onClick={() => props.onOpenProspect(linked)}>
                        In pipeline
                      </button>
                    ) : (
                      <button
                        type="button"
                        class="btn btn-secondary btn-small"
                        disabled={promote.pending}
                        onClick={() =>
                          void promote
                            .run(() =>
                              api.post<{ prospectIds: number[] }>("/api/v1/records/promote", { recordIds: [r.id] }),
                            )
                            .then((x) => {
                              const pid = x?.prospectIds[0];
                              if (pid) setPromoted({ ...promoted, [r.id]: pid });
                            })
                        }
                      >
                        Add to pipeline
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {cursor && rows.length > 0 && (
        <button
          type="button"
          class="btn btn-secondary"
          disabled={more.pending}
          onClick={() =>
            void more.run(async () => {
              const r = await api.get<Page<RecordView>>(query(cursor));
              setExtra([...extra, ...r.items]);
              setCursor(r.items.length > 0 ? r.nextCursor : null);
            })
          }
        >
          {more.pending ? "Loading…" : "Load more"}
        </button>
      )}
      {rows.some((r) => isOsmSourceId(r.sourceId)) && <OsmCredit />}
    </section>
  );
}
