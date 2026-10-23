// spec-M35 web/views/sources — "Sources & data" (A01): every source with publisher, licence and vintage per imported
// scope (spec-R241, R256), dataset and OSM-region import / update / remove as operations with SSE progress and the
// size confirmation (spec-R189, R239), the Overpass and NPI opt-ins with their disclosures and an acknowledgement
// checkbox (spec-R226, R246, T-WEB-10), the coverage panel (spec-R201, R242, R255), import history with CSV undo
// (spec-R250), the attribution statements (spec-R252) and the CSV import wizard.
import { useState } from "preact/hooks";
import type {
  AttributionEntry,
  CatalogueTypeView,
  ImportRunRow,
  Page,
  SourceView,
  TypeCoverage,
  UndoResult,
} from "../../../src/server/api-types.js";
import { CoverageList } from "../components/attribution.js";
import {
  ActionButton,
  Confirm,
  ErrorMessage,
  ExternalLink,
  Field,
  formatBytes,
  formatDate,
  Progress,
  ReportView,
} from "../components/ui.js";
import { useAction, useApi, useLoad, useOperation } from "../state.js";
import { CsvWizard } from "./csv-wizard.js";

const DATASET_HINT: Record<string, string> = {
  nces_ccd: "Public schools and districts, per state",
  nces_pss: "Private schools, per state",
  ipeds_hd: "Colleges and universities, per state",
  irs_bmf: "Nonprofits (IRS Business Master File + Form 990-N), per state",
  usgs_structures: "Fire, police, EMS, post offices and other structures, per state",
};

export function scopeLabel(scope: Record<string, unknown>): string {
  if (typeof scope.state === "string") return scope.state;
  if (typeof scope.region === "string") return scope.region;
  return Object.entries(scope)
    .map(([k, v]) => `${k} ${String(v)}`)
    .join(", ");
}

export function SourcesView() {
  const api = useApi();
  const sources = useLoad((s) => api.get<SourceView[]>("/api/v1/sources", { signal: s }), []);
  const datasets = (sources.data ?? []).filter((s) => s.kind === "dataset");
  const osm = (sources.data ?? []).find((s) => s.id === "osm_extract");
  const overpass = (sources.data ?? []).find((s) => s.id === "osm_overpass");
  const npi = (sources.data ?? []).find((s) => s.id === "npi_registry");
  const others = (sources.data ?? []).filter((s) => s.id === "web_search" || s.id === "ai_knowledge");
  return (
    <section>
      <h1>Sources &amp; data</h1>
      <p class="muted">
        Structured, key-free sources are imported once and searched offline. Online sources are off until you opt in.
      </p>
      <ErrorMessage error={sources.error} />
      {sources.loading && !sources.data && <p class="muted">Loading…</p>}
      <section aria-labelledby="h-datasets">
        <h2 id="h-datasets">Datasets</h2>
        {datasets.map((d) => (
          <DatasetCard key={d.id} source={d} onChanged={sources.reload} />
        ))}
      </section>
      {osm && (
        <section aria-labelledby="h-osm">
          <h2 id="h-osm">OpenStreetMap regions (offline extract)</h2>
          <OsmRegions source={osm} onChanged={sources.reload} />
        </section>
      )}
      <section aria-labelledby="h-online">
        <h2 id="h-online">Online sources (opt-in)</h2>
        {overpass && <OverpassCard source={overpass} onChanged={sources.reload} />}
        {npi && <NpiCard source={npi} onChanged={sources.reload} />}
        {others.map((s) => (
          <ToggleCard key={s.id} source={s} onChanged={sources.reload} />
        ))}
      </section>
      <section aria-labelledby="h-csv">
        <h2 id="h-csv">Import your own list (CSV)</h2>
        <CsvWizard onImported={sources.reload} />
      </section>
      <CoveragePanel />
      <ImportHistory />
      <AttributionList />
    </section>
  );
}

function SourceHead(props: { s: SourceView; hint?: string }) {
  const { s } = props;
  return (
    <header>
      <h3>{s.title}</h3>
      {props.hint && <p class="muted">{props.hint}</p>}
      <p class="small">
        Publisher: {s.publisher} · Licence: {s.licence}
        {s.attribution?.url && (
          <>
            {" "}
            · <ExternalLink url={s.attribution.url} label="about" />
          </>
        )}
        {s.classificationPending && <span class="badge badge-warn">classification pending</span>}
      </p>
    </header>
  );
}

function Scopes(props: { s: SourceView }) {
  if (props.s.scopes.length === 0) return <p class="muted">Nothing imported yet.</p>;
  return (
    <ul class="scopes">
      {props.s.scopes.map((sc) => (
        <li key={sc.importRunId}>
          <strong>{scopeLabel(sc.scope)}</strong> — vintage {sc.vintage ?? "unknown"}, imported{" "}
          {formatDate(sc.finishedAt)}
        </li>
      ))}
    </ul>
  );
}

/** Runs an import operation; a `needs_confirmation` report (download above the cap) asks and re-posts confirmed. */
function useImport(onChanged: () => void) {
  const api = useApi();
  const op = useOperation<unknown>();
  const [ask, setAsk] = useState<{ path: string; body: Record<string, unknown>; message: string } | null>(null);
  const go = async (path: string, body: Record<string, unknown>) => {
    setAsk(null);
    const f = await op.start(() => api.post<{ operationId: string }>(path, body));
    if (f?.report?.status === "needs_confirmation") {
      setAsk({
        path,
        body: { ...body, confirm: true },
        message:
          f.report.error?.message ??
          f.report.steps.at(-1)?.message ??
          "This download is larger than your download limit.",
      });
    } else if (f) onChanged();
  };
  return { op, ask, setAsk, go };
}

function ImportConfirm(props: { ask: { message: string } | null; onYes: () => void; onNo: () => void }) {
  if (!props.ask) return null;
  return (
    <Confirm title="Large download" confirmLabel="Download anyway" onConfirm={props.onYes} onCancel={props.onNo}>
      <p>{props.ask.message}</p>
    </Confirm>
  );
}

function DatasetCard(props: { source: SourceView; onChanged: () => void }) {
  const { source: s, onChanged } = props;
  const api = useApi();
  const [states, setStates] = useState("");
  const imp = useImport(onChanged);
  const toggle = useAction();
  const remove = useAction();
  const [removing, setRemoving] = useState<string[] | null>(null);
  const list = states
    .split(/[\s,]+/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);
  return (
    <article class="card">
      <SourceHead s={s} hint={DATASET_HINT[s.id]} />
      <Scopes s={s} />
      <div class="row">
        <Field label="States" hint="USPS codes, e.g. KS, MO">
          {(id) => <input id={id} value={states} onInput={(e) => setStates((e.target as HTMLInputElement).value)} />}
        </Field>
        <button
          type="button"
          class="btn btn-primary"
          disabled={imp.op.running || list.length === 0}
          onClick={() => void imp.go(`/api/v1/datasets/${s.id}/import`, { states: list })}
        >
          {imp.op.running ? "Importing…" : "Import"}
        </button>
        {s.scopes.length > 0 && (
          <button
            type="button"
            class="btn btn-secondary"
            disabled={imp.op.running}
            onClick={() => void imp.go(`/api/v1/datasets/${s.id}/update`, list.length > 0 ? { states: list } : {})}
          >
            Update
          </button>
        )}
        {s.scopes.length > 0 && (
          <button
            type="button"
            class="btn btn-secondary"
            disabled={imp.op.running || remove.pending}
            onClick={() =>
              setRemoving(
                list.length > 0 ? list : s.scopes.map((x) => scopeLabel(x.scope)).filter((x) => x.length === 2),
              )
            }
          >
            Remove…
          </button>
        )}
        <label class="check">
          <input
            type="checkbox"
            checked={s.enabled}
            disabled={toggle.pending}
            onChange={(e) =>
              void toggle
                .run(() => api.patch(`/api/v1/sources/${s.id}`, { enabled: (e.target as HTMLInputElement).checked }))
                .then((r) => r !== undefined && onChanged())
            }
          />{" "}
          Use in discovery
        </label>
      </div>
      <Progress events={imp.op.events} running={imp.op.running} onCancel={imp.op.cancel} />
      <ErrorMessage error={imp.op.error ?? toggle.error ?? remove.error} />
      {imp.op.final && imp.op.final.report?.status !== "needs_confirmation" && (
        <ReportView report={imp.op.final.report} />
      )}
      {remove.done && (
        <p class="ok" role="status">
          {remove.done}
        </p>
      )}
      <ImportConfirm
        ask={imp.ask}
        onNo={() => imp.setAsk(null)}
        onYes={() => imp.ask && void imp.go(imp.ask.path, imp.ask.body)}
      />
      {removing && (
        <Confirm
          title={`Remove ${s.title}?`}
          confirmLabel="Remove"
          danger
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            const st = removing;
            setRemoving(null);
            void remove
              .run(
                () =>
                  api.del<{ removed: number; keptLinked: number }>(`/api/v1/datasets/${s.id}`, {
                    states: st,
                    confirm: true,
                  }),
                (r) => `Removed ${r.removed} records; ${r.keptLinked} linked to prospects were kept (marked stale).`,
              )
              .then((r) => r !== undefined && onChanged());
          }}
        >
          <p>
            Records for {removing.join(", ")} that no prospect uses are deleted; records linked to prospects are kept
            and marked stale. Import history is kept.
          </p>
        </Confirm>
      )}
    </article>
  );
}

function OsmRegions(props: { source: SourceView; onChanged: () => void }) {
  const { source: s, onChanged } = props;
  const api = useApi();
  const [region, setRegion] = useState("");
  const imp = useImport(onChanged);
  const remove = useAction();
  const [removing, setRemoving] = useState<string | null>(null);
  return (
    <article class="card">
      <SourceHead s={s} hint="A state extract from Geofabrik, filtered to named places and imported offline." />
      <Scopes s={s} />
      <div class="row">
        <Field label="State or region" hint="e.g. KS, Kansas or north-america/us/kansas">
          {(id) => <input id={id} value={region} onInput={(e) => setRegion((e.target as HTMLInputElement).value)} />}
        </Field>
        <button
          type="button"
          class="btn btn-primary"
          disabled={imp.op.running || region.trim() === ""}
          onClick={() => void imp.go("/api/v1/osm/regions/import", { path: region.trim() })}
        >
          {imp.op.running ? "Importing…" : "Import region"}
        </button>
      </div>
      {s.scopes.length > 0 && (
        <ul class="plain">
          {s.scopes.map((sc) => {
            const path = scopeLabel(sc.scope);
            return (
              <li key={sc.importRunId} class="row">
                <span>{path}</span>
                <button
                  type="button"
                  class="btn btn-secondary btn-small"
                  disabled={imp.op.running}
                  onClick={() => void imp.go("/api/v1/osm/regions/update", { path })}
                >
                  Update
                </button>
                <button
                  type="button"
                  class="btn btn-secondary btn-small"
                  disabled={remove.pending}
                  onClick={() => setRemoving(path)}
                >
                  Remove…
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Progress events={imp.op.events} running={imp.op.running} onCancel={imp.op.cancel} />
      <ErrorMessage error={imp.op.error ?? remove.error} />
      {imp.op.final && imp.op.final.report?.status !== "needs_confirmation" && (
        <ReportView report={imp.op.final.report} />
      )}
      {remove.done && (
        <p class="ok" role="status">
          {remove.done}
        </p>
      )}
      <ImportConfirm
        ask={imp.ask}
        onNo={() => imp.setAsk(null)}
        onYes={() => imp.ask && void imp.go(imp.ask.path, imp.ask.body)}
      />
      {removing && (
        <Confirm
          title={`Remove ${removing}?`}
          confirmLabel="Remove"
          danger
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            const path = removing;
            setRemoving(null);
            void remove
              .run(
                () => api.del<{ removed: number; keptLinked: number }>("/api/v1/osm/regions", { path, confirm: true }),
                (r) => `Removed ${r.removed} records; ${r.keptLinked} linked to prospects were kept (marked stale).`,
              )
              .then((r) => r !== undefined && onChanged());
          }}
        >
          <p>OSM records of this region that no prospect uses are deleted; linked ones are kept and marked stale.</p>
        </Confirm>
      )}
    </article>
  );
}

/** Opt-in dialog: the disclosure text and a required acknowledgement checkbox (spec-R226, R246). */
export function OptInDialog(props: {
  title: string;
  disclosure: string;
  checkboxLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [ack, setAck] = useState(false);
  return (
    <Confirm
      title={props.title}
      confirmLabel="Turn on"
      disabled={!ack}
      onConfirm={props.onConfirm}
      onCancel={props.onCancel}
    >
      <p class="disclosure">{props.disclosure}</p>
      <label class="check">
        <input type="checkbox" checked={ack} onChange={(e) => setAck((e.target as HTMLInputElement).checked)} />{" "}
        {props.checkboxLabel}
      </label>
    </Confirm>
  );
}

function OverpassCard(props: { source: SourceView; onChanged: () => void }) {
  const { source: s, onChanged } = props;
  const api = useApi();
  const act = useAction();
  const [dialog, setDialog] = useState(false);
  const [custom, setCustom] = useState("");
  const put = (body: Record<string, unknown>) =>
    void act.run(() => api.put("/api/v1/sources/overpass", body), "Saved").then((r) => r !== undefined && onChanged());
  return (
    <article class="card">
      <SourceHead
        s={s}
        hint="Live OpenStreetMap queries for small areas — sends the area and tag list to the server."
      />
      <p>
        Status: <strong>{s.optedIn && s.enabled ? "On" : "Off"}</strong>
      </p>
      <div class="row">
        <button type="button" class="btn btn-secondary" disabled={act.pending} onClick={() => setDialog(true)}>
          Use the public Overpass server…
        </button>
        <Field label="Or your own Overpass endpoint">
          {(id) => (
            <input
              id={id}
              type="url"
              value={custom}
              placeholder="https://overpass.example.org/api/interpreter"
              onInput={(e) => setCustom((e.target as HTMLInputElement).value)}
            />
          )}
        </Field>
        <button
          type="button"
          class="btn btn-secondary"
          disabled={act.pending || custom.trim() === ""}
          onClick={() => put({ mode: "custom", endpoint: custom.trim() })}
        >
          Use this endpoint
        </button>
        {s.optedIn && (
          <button type="button" class="btn btn-secondary" disabled={act.pending} onClick={() => put({ mode: "off" })}>
            Turn off
          </button>
        )}
      </div>
      <ErrorMessage error={act.error} />
      {dialog && (
        <OptInDialog
          title="Public Overpass server"
          disclosure={s.disclosure ?? ""}
          checkboxLabel="I have read the Overpass usage policy and accept it"
          onCancel={() => setDialog(false)}
          onConfirm={() => {
            setDialog(false);
            put({ mode: "public", acknowledgePolicy: true });
          }}
        />
      )}
    </article>
  );
}

function NpiCard(props: { source: SourceView; onChanged: () => void }) {
  const { source: s, onChanged } = props;
  const api = useApi();
  const act = useAction();
  const [dialog, setDialog] = useState(false);
  const on = s.optedIn && s.enabled;
  return (
    <article class="card">
      <SourceHead s={s} hint="Health-care organisations from the CMS NPI Registry (online)." />
      <p>
        Status: <strong>{on ? "On" : "Off"}</strong>
      </p>
      <div class="row">
        {!on && (
          <button type="button" class="btn btn-secondary" disabled={act.pending} onClick={() => setDialog(true)}>
            Turn on…
          </button>
        )}
        {on && (
          <ActionButton
            action={act}
            onClick={() =>
              void act
                .run(() => api.put("/api/v1/sources/npi", { enabled: false }))
                .then((r) => r !== undefined && onChanged())
            }
          >
            Turn off
          </ActionButton>
        )}
      </div>
      <ErrorMessage error={act.error} />
      {dialog && (
        <OptInDialog
          title="NPI Registry"
          disclosure={s.disclosure ?? ""}
          checkboxLabel="I understand what is sent to CMS"
          onCancel={() => setDialog(false)}
          onConfirm={() => {
            setDialog(false);
            void act
              .run(() => api.put("/api/v1/sources/npi", { enabled: true, acknowledge: true }))
              .then((r) => r !== undefined && onChanged());
          }}
        />
      )}
    </article>
  );
}

function ToggleCard(props: { source: SourceView; onChanged: () => void }) {
  const { source: s, onChanged } = props;
  const api = useApi();
  const act = useAction();
  return (
    <article class="card">
      <SourceHead s={s} />
      <label class="check">
        <input
          type="checkbox"
          checked={s.enabled}
          disabled={act.pending}
          onChange={(e) =>
            void act
              .run(() => api.patch(`/api/v1/sources/${s.id}`, { enabled: (e.target as HTMLInputElement).checked }))
              .then((r) => r !== undefined && onChanged())
          }
        />{" "}
        Enabled
      </label>
      <ErrorMessage error={act.error} />
    </article>
  );
}

/** Coverage per type for an area (spec-R201, R215, R242, R255) — no network. */
export function CoveragePanel() {
  const api = useApi();
  const types = useLoad((s) => api.get<CatalogueTypeView[]>("/api/v1/catalogue", { signal: s }), []);
  const [location, setLocation] = useState("");
  const [typeId, setTypeId] = useState("");
  const [coverage, setCoverage] = useState<TypeCoverage[] | null>(null);
  const act = useAction();
  return (
    <section aria-labelledby="h-coverage">
      <h2 id="h-coverage">Coverage</h2>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          void act.run(async () =>
            setCoverage(
              await api.post<TypeCoverage[]>("/api/v1/coverage", {
                location,
                types: typeId ? [typeId] : [],
              }),
            ),
          );
        }}
      >
        <Field label="Area">
          {(id) => (
            <input id={id} value={location} onInput={(e) => setLocation((e.target as HTMLInputElement).value)} />
          )}
        </Field>
        <Field label="Type">
          {(id) => (
            <select id={id} value={typeId} onChange={(e) => setTypeId((e.target as HTMLSelectElement).value)}>
              <option value="">All enabled types</option>
              {(types.data ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <button type="submit" class="btn btn-secondary" disabled={act.pending}>
          {act.pending ? "Checking…" : "Check coverage"}
        </button>
      </form>
      <ErrorMessage error={act.error} />
      {coverage && <CoverageList coverage={coverage} />}
    </section>
  );
}

function ImportHistory() {
  const api = useApi();
  const runs = useLoad((s) => api.get<Page<ImportRunRow>>("/api/v1/imports?limit=30", { signal: s }), []);
  const undo = useAction();
  const [asking, setAsking] = useState<ImportRunRow | null>(null);
  const [removeProspects, setRemoveProspects] = useState(false);
  return (
    <section aria-labelledby="h-history">
      <h2 id="h-history">Import history</h2>
      <ErrorMessage error={runs.error ?? undo.error} />
      {undo.done && (
        <p class="ok" role="status">
          {undo.done}
        </p>
      )}
      {(runs.data?.items ?? []).length === 0 && <p class="muted">No imports yet.</p>}
      {(runs.data?.items ?? []).length > 0 && (
        <table class="list">
          <caption class="sr-only">Import runs</caption>
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">Scope</th>
              <th scope="col">Status</th>
              <th scope="col">Vintage</th>
              <th scope="col">Rows</th>
              <th scope="col">Size</th>
              <th scope="col">Finished</th>
              <th scope="col">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(runs.data?.items ?? []).map((r) => (
              <tr key={r.id}>
                <td>{r.sourceId}</td>
                <td>{r.kind === "csv" ? (r.fileName ?? "CSV") : scopeLabel(r.scope)}</td>
                <td>
                  {r.status}
                  {r.errorMessage ? ` — ${r.errorMessage}` : ""}
                </td>
                <td>{r.vintage ?? "—"}</td>
                <td>
                  {r.rowsUpserted} / {r.rowsIn}
                  {r.rowsRejected > 0 ? ` (${r.rowsRejected} rejected)` : ""}
                </td>
                <td>{formatBytes(r.bytes)}</td>
                <td>{formatDate(r.finishedAt)}</td>
                <td>
                  {r.kind === "csv" && r.status === "succeeded" && (
                    <button type="button" class="btn btn-secondary btn-small" onClick={() => setAsking(r)}>
                      Undo…
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {asking && (
        <Confirm
          title="Undo this import?"
          confirmLabel="Undo import"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            const id = asking.id;
            setAsking(null);
            void undo
              .run(
                () => api.post<UndoResult>(`/api/v1/imports/${id}/undo`, { removeProspects, confirm: true }),
                (r) =>
                  `Removed ${r.removedRecords} records and ${r.removedProspects.length} prospects; kept ${r.keptProspects.length}.`,
              )
              .then(() => runs.reload());
          }}
        >
          <p>The records of this import are deleted. Other imports are never touched.</p>
          <label class="check">
            <input
              type="checkbox"
              checked={removeProspects}
              onChange={(e) => setRemoveProspects((e.target as HTMLInputElement).checked)}
            />{" "}
            Also remove the prospects it created that are still new and untouched
          </label>
        </Confirm>
      )}
    </section>
  );
}

function AttributionList() {
  const api = useApi();
  const att = useLoad((s) => api.get<AttributionEntry[]>("/api/v1/attribution", { signal: s }), []);
  return (
    <section aria-labelledby="h-attribution">
      <h2 id="h-attribution">Attribution</h2>
      <ErrorMessage error={att.error} />
      {(att.data ?? []).length === 0 && <p class="muted">No imported data yet.</p>}
      <ul class="plain">
        {(att.data ?? []).map((a) => (
          <li key={a.source}>
            {a.url ? <ExternalLink url={a.url} label={a.text} /> : a.text} <span class="muted">({a.licence})</span>
            {a.data_timestamp && <span class="muted"> · data as of {formatDate(a.data_timestamp)}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
