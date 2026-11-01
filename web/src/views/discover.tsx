// spec-M35 web/views/discover — the discovery flow: location (free text always works; Resolve is explicit and names
// the endpoint first, spec-R041, R044, T-LOC-09), types, mode, the plan with coverage and the call estimate before
// running (spec-R176), the destinations of the run — each host, what it receives and its request cap (A05 spec-R279) —
// a confirmation listing calls per kind above the threshold (T-WEB-08), SSE progress with Cancel, the results with
// badges and the OSM credit (spec-R252), and the run history.
import { useMemo, useState } from "preact/hooks";
import type {
  CatalogueTypeView,
  ConfigView,
  DiscoveryNeedsConfirmation,
  DiscoveryPlan,
  DiscoveryValue,
  Estimate,
  Page,
  PlanDestination,
  ProspectDetailResponse,
  ResolveValue,
  SearchRunRow,
} from "../../../src/server/api-types.js";
import { CoverageList, OsmCredit, prospectHasOsm } from "../components/attribution.js";
import { Confirm, ErrorMessage, ExternalLink, Field, formatDate, Progress, ReportView } from "../components/ui.js";
import { useAction, useApi, useLoad, useOperation } from "../state.js";
import { ProspectDetailModal } from "./prospect-detail.js";
import { ProspectTable } from "./prospects.js";

type Resolved = ResolveValue["candidates"][number]["resolved"];

export const ESTIMATE_LABELS: [keyof Estimate, string][] = [
  ["searchCalls", "Web searches"],
  ["onlineSourceCalls", "Online source queries"],
  ["maxEnrichmentSearches", "Enrichment searches (at most)"],
  ["maxFetches", "Web page fetches (at most)"],
  ["llmCalls", "AI calls"],
];

export function EstimateList(props: { estimate: Estimate }) {
  return (
    <ul class="estimate">
      {ESTIMATE_LABELS.map(([k, label]) => (
        <li key={k}>
          {label}: <strong>{props.estimate[k]}</strong>
        </li>
      ))}
      <li>
        Total paid or rate-limited calls: <strong>{props.estimate.total}</strong>
      </li>
    </ul>
  );
}

/** Where a run's requests go (spec-R279): host, purpose, request cap and what the host receives. */
export function DestinationList(props: { destinations: readonly PlanDestination[] }) {
  if (props.destinations.length === 0) return <p class="note">No request leaves this computer for this plan.</p>;
  return (
    <ul class="destinations">
      {props.destinations.map((d) => (
        <li key={`${d.host}|${d.purpose}`}>
          <strong>{d.host}</strong> — {d.purpose}; at most {d.maxRequests} request{d.maxRequests === 1 ? "" : "s"}
          {d.sends.length > 0 && <span class="muted">. Receives: {d.sends.join("; ")}</span>}
        </li>
      ))}
    </ul>
  );
}

/** spec-R044 disclosure, shown before the first resolve. */
export function geocodeDisclosure(endpoint: string): string {
  return `Resolve location sends the text you typed to ${endpoint} (OpenStreetMap Nominatim). Nothing is sent until you press Resolve.`;
}

const MODES: { value: string; label: string }[] = [
  { value: "", label: "Automatic (structured sources when ready)" },
  { value: "sources", label: "Structured sources (key-free)" },
  { value: "web", label: "Web search" },
  { value: "ai_knowledge", label: "AI knowledge" },
];

export function DiscoverView(props: { openId: number | null; onOpen: (id: number | null) => void }) {
  const api = useApi();
  const types = useLoad((s) => api.get<CatalogueTypeView[]>("/api/v1/catalogue", { signal: s }), []);
  const config = useLoad((s) => api.get<ConfigView>("/api/v1/config", { signal: s }), []);
  const [plan, setPlan] = useState<DiscoveryPlan | null>(null);
  // any change of the inputs invalidates the shown plan (the server recomputes it anyway, spec-R052) — in the
  // handlers, not in an effect, so a late effect can never wipe a plan the user already asked for
  const [location, setLocation0] = useState("");
  const [resolved, setResolved0] = useState<Resolved | null>(null);
  const [selected, setSelected0] = useState<string[]>([]);
  const [mode, setMode0] = useState("");
  const [radius, setRadius0] = useState("");
  const edits =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      setPlan(null);
    };
  const setLocation = edits(setLocation0);
  const setResolved = edits(setResolved0);
  const setSelected = edits(setSelected0);
  const setMode = edits(setMode0);
  const setRadius = edits(setRadius0);
  const [confirming, setConfirming] = useState<DiscoveryPlan | null>(null);
  const [results, setResults] = useState<ProspectDetailResponse[] | null>(null);
  const [badges, setBadges] = useState<Record<number, string[]>>({});
  const planAction = useAction();
  const startAction = useAction();
  const geo = useOperation<ResolveValue>();
  const run = useOperation<DiscoveryValue>();
  const history = useLoad((s) => api.get<Page<SearchRunRow>>("/api/v1/runs?limit=10", { signal: s }), [run.final]);

  const enabledTypes = useMemo(() => (types.data ?? []).filter((t) => t.enabled && t.id !== "other"), [types.data]);
  const endpoint = config.data?.config.location.nominatimEndpoint ?? "the configured Nominatim server";

  const body = (confirm?: boolean) => ({
    location,
    resolved,
    types: selected,
    mode: mode === "" ? null : mode,
    ...(radius.trim() !== "" ? { radiusKm: Number(radius) } : {}),
    ...(confirm ? { confirm: true } : {}),
  });

  const showPlan = () =>
    void planAction.run(async () => {
      setResults(null);
      run.reset();
      setPlan(await api.post<DiscoveryPlan>("/api/v1/discovery/plan", body()));
    });

  const start = async (confirm: boolean) => {
    setConfirming(null);
    setResults(null);
    const f = await run.start(async () => {
      const r = await startAction.run(async () => {
        const res = await api.post<{ operationId: string } | DiscoveryNeedsConfirmation>(
          "/api/v1/discovery/runs",
          body(confirm),
        );
        return res;
      });
      if (!r) return null;
      if ("needsConfirmation" in r) {
        setConfirming(r.plan);
        return null;
      }
      return r;
    });
    if (f?.value) {
      setBadges(f.value.badges ?? {});
      const ids = f.value.prospectIds.slice(0, 100);
      const rows = await Promise.all(
        ids.map((id) => api.get<ProspectDetailResponse>(`/api/v1/prospects/${id}`).catch(() => null)),
      );
      setResults(rows.filter((x): x is ProspectDetailResponse => x !== null));
    }
  };

  const runClicked = () => {
    if (plan?.needsConfirmation) setConfirming(plan);
    else void start(false);
  };

  return (
    <section>
      <h1>Discover</h1>
      <form
        class="stack"
        onSubmit={(e) => {
          e.preventDefault();
          showPlan();
        }}
      >
        <Field label="Location" hint="A town, city or county, e.g. “Emporia, KS”. Free text always works.">
          {(id) => (
            <input
              id={id}
              value={location}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setLocation(v);
                if (resolved && v !== resolved.short_name) setResolved(null);
              }}
            />
          )}
        </Field>
        <div class="row">
          <button
            type="button"
            class="btn btn-secondary"
            disabled={geo.running || location.trim() === ""}
            onClick={() =>
              void geo.start(() => api.post<{ operationId: string }>("/api/v1/geocode", { text: location }))
            }
          >
            {geo.running ? "Resolving…" : "Resolve location"}
          </button>
          <span class="note disclosure">{geocodeDisclosure(endpoint)}</span>
        </div>
        <ErrorMessage error={geo.error} />
        {geo.final && geo.final.event !== "done" && <ReportView report={geo.final.report} />}
        {resolved && (
          <p class="ok" role="status">
            Resolved: {resolved.display_name}
          </p>
        )}
        {geo.final?.value && !resolved && (
          <fieldset>
            <legend>Choose the place you mean</legend>
            {geo.final.value.candidates.length === 0 && <p class="muted">No match — the typed text is used as is.</p>}
            {geo.final.value.candidates.map((c) => (
              <div key={`${c.osm_type}/${c.osm_id}`}>
                <button
                  type="button"
                  class="link-button"
                  onClick={() => {
                    setResolved(c.resolved);
                    setLocation(c.resolved.short_name);
                  }}
                >
                  {c.shortName}
                </button>{" "}
                <span class="muted">{c.display_name}</span>
              </div>
            ))}
            <p class="note">
              <ExternalLink url={geo.final.value.attribution.url} label={geo.final.value.attribution.text} />
            </p>
          </fieldset>
        )}
        <fieldset>
          <legend>Organisation types</legend>
          {types.loading && <p class="muted">Loading types…</p>}
          <ErrorMessage error={types.error} />
          <div class="checks">
            {enabledTypes.map((t) => (
              <label key={t.id} class="check">
                <input
                  type="checkbox"
                  checked={selected.includes(t.id)}
                  onChange={(e) => {
                    const on = (e.target as HTMLInputElement).checked;
                    setSelected(on ? [...selected, t.id] : selected.filter((x) => x !== t.id));
                  }}
                />{" "}
                {t.pluralLabel}
              </label>
            ))}
          </div>
          <small class="hint">None selected = every enabled type.</small>
        </fieldset>
        <div class="row">
          <Field label="Mode">
            {(id) => (
              <select id={id} value={mode} onChange={(e) => setMode((e.target as HTMLSelectElement).value)}>
                {MODES.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Radius (km, optional)">
            {(id) => (
              <input
                id={id}
                inputMode="decimal"
                value={radius}
                onInput={(e) => setRadius((e.target as HTMLInputElement).value)}
              />
            )}
          </Field>
        </div>
        <div class="row">
          <button type="submit" class="btn btn-primary" disabled={planAction.pending || run.running}>
            {planAction.pending ? "Planning…" : "Review plan"}
          </button>
        </div>
        <ErrorMessage error={planAction.error} />
      </form>

      {plan && (
        <section class="panel" aria-label="Plan">
          <h2>Plan</h2>
          <p>
            Mode: <strong>{plan.mode ?? "none ready"}</strong> · {plan.locationQuery}
          </p>
          {plan.disclosure && <p class="note disclosure">{plan.disclosure}</p>}
          <h3>Coverage</h3>
          <CoverageList coverage={plan.coverage} />
          {plan.queries.length > 0 && (
            <details>
              <summary>Search queries ({plan.queries.length})</summary>
              <ul>
                {plan.queries.map((q) => (
                  <li key={`${q.typeId}:${q.text}`}>{q.text}</li>
                ))}
              </ul>
            </details>
          )}
          <h3>Estimate</h3>
          <EstimateList estimate={plan.estimate} />
          <h3>Where requests go</h3>
          <DestinationList destinations={plan.destinations} />
          {plan.needsConfirmation && <p class="note">This run is above your confirmation threshold.</p>}
          <div class="row">
            <button type="button" class="btn btn-primary" disabled={run.running} onClick={runClicked}>
              {run.running ? "Running…" : "Run discovery"}
            </button>
          </div>
        </section>
      )}
      <ErrorMessage error={startAction.error} />
      {startAction.error && <CoverageHint error={startAction.error} />}
      <Progress events={run.events} running={run.running} onCancel={run.cancel} />
      <ErrorMessage error={run.error} />
      {run.final && <ReportView report={run.final.report} />}

      {confirming && (
        <Confirm
          title="Run this discovery?"
          confirmLabel="Run discovery"
          onConfirm={() => void start(true)}
          onCancel={() => setConfirming(null)}
        >
          <p>This run is above your confirmation threshold. It will make at most:</p>
          <EstimateList estimate={confirming.estimate} />
          <p>Requests go to:</p>
          <DestinationList destinations={confirming.destinations} />
        </Confirm>
      )}

      {results && (
        <section aria-label="Results">
          <h2>Results ({results.length})</h2>
          {results.length > 0 && (
            <ProspectTable rows={results.map((r) => r.prospect)} onOpen={(id) => props.onOpen(id)} caption="Results" />
          )}
          {Object.entries(badges).some(([, b]) => b.length > 0) && (
            <ul class="plain">
              {results
                .filter((r) => (badges[r.prospect.id] ?? []).length > 0)
                .map((r) => (
                  <li key={r.prospect.id}>
                    {r.prospect.name}: {(badges[r.prospect.id] ?? []).join(" · ")}
                  </li>
                ))}
            </ul>
          )}
          {results.some((r) => prospectHasOsm(r.prospect) || r.attribution.osmCredit) && <OsmCredit />}
        </section>
      )}

      <section>
        <h2>Recent runs</h2>
        <ErrorMessage error={history.error} />
        {(history.data?.items ?? []).length === 0 && <p class="muted">No runs yet.</p>}
        {(history.data?.items ?? []).length > 0 && (
          <table class="list">
            <caption class="sr-only">Recent discovery runs</caption>
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Location</th>
                <th scope="col">Mode</th>
                <th scope="col">Status</th>
                <th scope="col">New</th>
              </tr>
            </thead>
            <tbody>
              {(history.data?.items ?? []).map((r) => (
                <tr key={r.id}>
                  <td>{formatDate(r.startedAt)}</td>
                  <td>{r.locationInput}</td>
                  <td>{r.mode}</td>
                  <td>{r.status}</td>
                  <td>{r.counts.inserted}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {props.openId !== null && (
        <ProspectDetailModal
          id={props.openId}
          onClose={() => props.onOpen(null)}
          onChanged={() => undefined}
          onOpen={(id) => props.onOpen(id)}
        />
      )}
    </section>
  );
}

function CoverageHint(props: { error: string }) {
  if (!/source is ready|coverage/i.test(props.error)) return null;
  return (
    <p class="note">
      Import data under <a href="#/sources">Sources &amp; data</a>, or choose Web search / AI knowledge as the mode.
    </p>
  );
}
