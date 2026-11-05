// spec-M35 web/views/prospects — the pipeline list (spec-R178: list + detail panel, one primary action): status
// counts, filters, rows with source badges (AI-knowledge marked, spec-R172), the OSM credit when an OSM-derived row
// is listed (spec-R252), and the detail modal. PR #2 review P2-2: the "Edited by an agent" badge on rows an MCP
// client edited last.
import { useCallback, useState } from "preact/hooks";
import type { CatalogueTypeView, Page, ProspectRow } from "../../../src/server/api-types.js";
import { AgentEditBadge, OsmCredit, ProvenanceBadge, prospectHasOsm } from "../components/attribution.js";
import { ErrorMessage, Field } from "../components/ui.js";
import { STATUS_LABELS, useApi, useLoad } from "../state.js";
import { ProspectDetailModal } from "./prospect-detail.js";

export function ProspectTable(props: { rows: readonly ProspectRow[]; onOpen: (id: number) => void; caption: string }) {
  const { rows, onOpen } = props;
  return (
    <table class="list">
      <caption class="sr-only">{props.caption}</caption>
      <thead>
        <tr>
          <th scope="col">Name</th>
          <th scope="col">Type</th>
          <th scope="col">Location</th>
          <th scope="col">Status</th>
          <th scope="col">Source</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => (
          <tr key={p.id}>
            <td>
              <button type="button" class="link-button" onClick={() => onOpen(p.id)}>
                {p.name}
              </button>
            </td>
            <td>{p.type}</td>
            <td>{p.location ?? ""}</td>
            <td>{STATUS_LABELS[p.status] ?? p.status}</td>
            <td>
              <ProvenanceBadge provenance={p.provenance} createdVia={p.createdVia} />
              <AgentEditBadge updatedVia={p.updatedVia} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ProspectsView(props: { openId: number | null; onOpen: (id: number | null) => void }) {
  const api = useApi();
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const stats = useLoad((s) => api.get<Record<string, number>>("/api/v1/prospects/stats", { signal: s }), []);
  const types = useLoad((s) => api.get<CatalogueTypeView[]>("/api/v1/catalogue", { signal: s }), []);
  const list = useLoad(
    (s) => {
      const u = new URLSearchParams({ limit: "200" });
      if (status) u.set("status", status);
      if (type) u.set("type", type);
      if (query) u.set("q", query);
      return api.get<Page<ProspectRow>>(`/api/v1/prospects?${u}`, { signal: s });
    },
    [status, type, query],
  );
  const reloadAll = useCallback(() => {
    list.reload();
    stats.reload();
  }, [list.reload, stats.reload]);
  const rows = list.data?.items ?? [];
  return (
    <section>
      <h1>Prospects</h1>
      {stats.data && (
        <ul class="stats" aria-label="Prospects per status">
          {Object.entries(STATUS_LABELS).map(([k, l]) => (
            <li key={k}>
              <button
                type="button"
                class={status === k ? "chip chip-on" : "chip"}
                aria-pressed={status === k}
                onClick={() => setStatus(status === k ? "" : k)}
              >
                {l} <span class="count">{stats.data?.[k] ?? 0}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        class="filters"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(q.trim());
        }}
      >
        <Field label="Search">
          {(id) => (
            <input id={id} type="search" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
          )}
        </Field>
        <Field label="Type">
          {(id) => (
            <select id={id} value={type} onChange={(e) => setType((e.target as HTMLSelectElement).value)}>
              <option value="">All types</option>
              {(types.data ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <button type="submit" class="btn btn-secondary">
          Filter
        </button>
      </form>
      <ErrorMessage error={list.error} />
      {list.loading && !list.data && <p class="muted">Loading…</p>}
      {list.data && rows.length === 0 && (
        <p class="muted">No prospects{status || query || type ? " match the filter" : " yet — start with Discover"}.</p>
      )}
      {rows.length > 0 && <ProspectTable rows={rows} onOpen={(id) => props.onOpen(id)} caption="Prospects" />}
      {rows.some(prospectHasOsm) && <OsmCredit />}
      {props.openId !== null && (
        <ProspectDetailModal
          id={props.openId}
          onClose={() => props.onOpen(null)}
          onChanged={reloadAll}
          onOpen={(id) => props.onOpen(id)}
        />
      )}
    </section>
  );
}
