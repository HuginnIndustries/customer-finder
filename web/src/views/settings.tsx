// spec-M35 web/views/settings — every settings section of spec-R177 (T-WEB-09): AI provider, web search, business
// profile, organisation types (types, templates, source mappings, type suggestions → the Types view), location
// endpoint, Sources & data (→ its view), privacy, AI agents (MCP: the D077 `mcp.importDirs` folders, PR #2 review
// P2-1), secret storage, data (export / backup), usage and provider health.
// Secrets are write-only: the UI shows "saved" / "not set" only (spec-R016).
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type {
  AttributionEntry,
  ConfigView,
  HealthRecord,
  TestResult,
  UsageAggregateRow,
} from "../../../src/server/api-types.js";
import { type Download, saveBlob } from "../api.js";
import {
  ActionButton,
  Confirm,
  ErrorMessage,
  Field,
  formatBytes,
  formatDate,
  Progress,
  ReportView,
} from "../components/ui.js";
import { useAction, useApi, useLoad, useOperation } from "../state.js";

type Config = ConfigView["config"];

/**
 * The providers offered (MS1): `google` is stored-config compatible but not offered — pi-ai's Google adapter refuses
 * the app's redirect-safe fetch (spec-R118); Gemini models are reachable through OpenRouter.
 */
export const LLM_PROVIDERS = [
  "anthropic",
  "openai",
  "openrouter",
  "groq",
  "xai",
  "mistral",
  "deepseek",
  "openai_compatible",
] as const;
export const SEARCH_PROVIDERS = ["serper", "serpapi", "google_cse"] as const;

/** The spec-R177 sections, in page order (T-WEB-09). */
export const SETTINGS_SECTIONS: { id: string; title: string }[] = [
  { id: "llm", title: "AI provider" },
  { id: "search", title: "Web search" },
  { id: "profile", title: "Business profile" },
  { id: "catalogue", title: "Organisation types, templates, source mappings and type suggestions" },
  { id: "location", title: "Location lookup" },
  { id: "sources", title: "Sources & data" },
  { id: "privacy", title: "Privacy" },
  { id: "mcp", title: "AI agents (MCP)" },
  { id: "secrets", title: "Secret storage" },
  { id: "data", title: "Data: export and backup" },
  { id: "usage", title: "Usage" },
  { id: "health", title: "Provider health" },
];

function Section(props: { id: string; children: ComponentChildren }) {
  const title = SETTINGS_SECTIONS.find((s) => s.id === props.id)?.title ?? props.id;
  return (
    <section id={`settings-${props.id}`} class="settings-section" aria-labelledby={`h-settings-${props.id}`}>
      <h2 id={`h-settings-${props.id}`}>{title}</h2>
      {props.children}
    </section>
  );
}

export function SettingsView() {
  const api = useApi();
  const view = useLoad((s) => api.get<ConfigView>("/api/v1/config", { signal: s }), []);
  const v = view.data;
  return (
    <section>
      <h1>Settings</h1>
      <nav aria-label="Settings sections" class="toc">
        <ul class="toc-list">
          {SETTINGS_SECTIONS.map((s) => (
            <li key={s.id}>
              <a href={`#/settings/${s.id}`}>{s.title}</a>
            </li>
          ))}
        </ul>
      </nav>
      <ErrorMessage error={view.error} />
      {v && (
        <>
          <LlmSection key={JSON.stringify(v.config.llm)} v={v} onSaved={view.reload} />
          <SearchSection key={JSON.stringify(v.config.search)} v={v} onSaved={view.reload} />
          <ProfileSection key={JSON.stringify(v.config.business)} v={v} onSaved={view.reload} />
          <Section id="catalogue">
            <p>
              Add, edit or disable types, their web-search templates and their dataset / OpenStreetMap mappings, and
              review AI type suggestions: <a href="#/types">open Organisation types</a>.
            </p>
          </Section>
          <LocationSection key={JSON.stringify([v.config.location, v.config.network])} v={v} onSaved={view.reload} />
          <Section id="sources">
            <p>
              Datasets, OpenStreetMap regions, the Overpass and NPI opt-ins and CSV imports:{" "}
              <a href="#/sources">open Sources &amp; data</a>.
            </p>
          </Section>
          <PrivacySection key={JSON.stringify(v.config.privacy)} v={v} onSaved={view.reload} />
          <McpSection key={JSON.stringify(v.config.mcp)} v={v} onSaved={view.reload} />
          <SecretsSection key={JSON.stringify(v.secretsStatus)} v={v} onSaved={view.reload} />
        </>
      )}
      <DataSection />
      <UsageSection />
      <HealthSection />
    </section>
  );
}

/** Saves one config section (`PUT /api/v1/config` takes the whole config, spec table). */
function useSave(v: ConfigView, onSaved: () => void) {
  const api = useApi();
  const act = useAction();
  const save = <K extends keyof Config>(key: K, value: Config[K]) =>
    void act
      .run(() => api.put<Config>("/api/v1/config", { ...v.config, [key]: value }), "Saved")
      .then((r) => {
        if (r !== undefined) onSaved();
      });
  return { act, save };
}

function SecretField(props: { slot: string; present: boolean; onChanged: () => void }) {
  const api = useApi();
  const act = useAction();
  const [value, setValue] = useState("");
  return (
    <div class="row">
      <Field label={`API key (${props.slot.split(":")[1]})`} hint={props.present ? "A key is saved" : "Not set"}>
        {(id) => (
          <input
            id={id}
            type="password"
            autocomplete="off"
            value={value}
            onInput={(e) => setValue((e.target as HTMLInputElement).value)}
          />
        )}
      </Field>
      <button
        type="button"
        class="btn btn-secondary"
        disabled={act.pending || value === ""}
        onClick={() =>
          void act
            .run(async () => {
              await api.put(`/api/v1/secrets/${encodeURIComponent(props.slot)}`, { value });
              return true;
            }, "Key saved")
            .then((r) => {
              setValue("");
              if (r) props.onChanged();
            })
        }
      >
        Save key
      </button>
      {props.present && (
        <button
          type="button"
          class="btn btn-secondary"
          disabled={act.pending}
          onClick={() =>
            void act
              .run(async () => {
                await api.del(`/api/v1/secrets/${encodeURIComponent(props.slot)}`);
                return true;
              }, "Key removed")
              .then((r) => r && props.onChanged())
          }
        >
          Remove key
        </button>
      )}
      <ErrorMessage error={act.error} />
      {act.done && (
        <span class="ok" role="status">
          {act.done}
        </span>
      )}
    </div>
  );
}

function TestButton(props: { path: string; label: string }) {
  const api = useApi();
  const op = useOperation<TestResult>();
  const r = op.final?.value;
  return (
    <div>
      <button
        type="button"
        class="btn btn-secondary"
        disabled={op.running}
        onClick={() => void op.start(() => api.post<{ operationId: string }>(props.path))}
      >
        {op.running ? "Testing…" : props.label}
      </button>
      <Progress events={[]} running={op.running} />
      <ErrorMessage error={op.error} />
      {r && (
        <p class={r.ok ? "ok" : "error"} role={r.ok ? "status" : "alert"}>
          {r.message}
        </p>
      )}
      {!r && op.final && <ReportView report={op.final.report} />}
    </div>
  );
}

function LlmSection(props: { v: ConfigView; onSaved: () => void }) {
  const { v } = props;
  const { act, save } = useSave(v, props.onSaved);
  const [llm, setLlm] = useState(v.config.llm);
  const slot = llm.provider && llm.provider !== "openai_compatible" ? `llm:${llm.provider}` : null;
  return (
    <Section id="llm">
      <p class="muted">Your own AI provider writes discovery answers, finds contacts and drafts emails.</p>
      <div class="grid">
        <Field label="Provider">
          {(id) => (
            <select
              id={id}
              value={llm.provider ?? ""}
              onChange={(e) => {
                const p = (e.target as HTMLSelectElement).value;
                setLlm({ ...llm, provider: p === "" ? null : (p as Config["llm"]["provider"]) });
              }}
            >
              <option value="">Not set</option>
              {LLM_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
              {llm.provider === "google" && <option value="google">google (not supported in this build)</option>}
            </select>
          )}
        </Field>
        <Field label="Model">
          {(id) => (
            <input
              id={id}
              value={llm.model ?? ""}
              onInput={(e) => {
                const m = (e.target as HTMLInputElement).value;
                setLlm({ ...llm, model: m.trim() === "" ? null : m });
              }}
            />
          )}
        </Field>
        {llm.provider === "openai_compatible" && (
          <Field label="Base URL">
            {(id) => (
              <input
                id={id}
                type="url"
                value={llm.baseUrl ?? ""}
                onInput={(e) => {
                  const u = (e.target as HTMLInputElement).value;
                  setLlm({ ...llm, baseUrl: u.trim() === "" ? null : u });
                }}
              />
            )}
          </Field>
        )}
      </div>
      <ActionButton action={act} kind="primary" pendingLabel="Saving…" onClick={() => save("llm", llm)}>
        Save AI provider
      </ActionButton>
      {slot && <SecretField slot={slot} present={v.secrets[slot]?.present ?? false} onChanged={props.onSaved} />}
      <TestButton path="/api/v1/settings/test-llm" label="Test AI connection" />
    </Section>
  );
}

function SearchSection(props: { v: ConfigView; onSaved: () => void }) {
  const { v } = props;
  const { act, save } = useSave(v, props.onSaved);
  const [s, setS] = useState(v.config.search);
  const slot = s.provider !== "none" ? `search:${s.provider}` : null;
  return (
    <Section id="search">
      <p class="muted">Optional: a paid search API for web-mode discovery. Structured sources need no key.</p>
      <div class="grid">
        <Field label="Provider">
          {(id) => (
            <select
              id={id}
              value={s.provider}
              onChange={(e) =>
                setS({ ...s, provider: (e.target as HTMLSelectElement).value as Config["search"]["provider"] })
              }
            >
              <option value="none">None</option>
              {SEARCH_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}
        </Field>
        {s.provider === "google_cse" && (
          <Field label="Search engine id (cx)">
            {(id) => (
              <input
                id={id}
                value={s.googleCx ?? ""}
                onInput={(e) => setS({ ...s, googleCx: (e.target as HTMLInputElement).value || null })}
              />
            )}
          </Field>
        )}
        <Field label="Results per query">
          {(id) => (
            <input
              id={id}
              type="number"
              min={1}
              max={10}
              value={s.resultsPerQuery}
              onInput={(e) => setS({ ...s, resultsPerQuery: Number((e.target as HTMLInputElement).value) })}
            />
          )}
        </Field>
      </div>
      <ActionButton action={act} kind="primary" pendingLabel="Saving…" onClick={() => save("search", s)}>
        Save web search
      </ActionButton>
      {slot && <SecretField slot={slot} present={v.secrets[slot]?.present ?? false} onChanged={props.onSaved} />}
      <TestButton path="/api/v1/settings/test-search" label="Test search connection" />
    </Section>
  );
}

const PROFILE_FIELDS: { key: keyof Config["business"]; label: string; list?: boolean }[] = [
  { key: "name", label: "Business name" },
  { key: "email", label: "Your email" },
  { key: "phone", label: "Your phone" },
  { key: "kind", label: "What kind of business" },
  { key: "offering", label: "What you offer" },
  { key: "offeringExamples", label: "Examples (comma separated)", list: true },
  { key: "idealCustomers", label: "Ideal customers" },
  { key: "buyerRoles", label: "Who buys (roles, comma separated)", list: true },
  { key: "buyerScope", label: "Buyer scope" },
  { key: "tone", label: "Tone of emails" },
  { key: "region", label: "Region you serve" },
];

function ProfileSection(props: { v: ConfigView; onSaved: () => void }) {
  const { v } = props;
  const { act, save } = useSave(v, props.onSaved);
  const [b, setB] = useState(v.config.business);
  return (
    <Section id="profile">
      <div class="grid">
        {PROFILE_FIELDS.map((f) => (
          <Field key={f.key} label={f.label}>
            {(id) => (
              <input
                id={id}
                value={f.list ? (b[f.key] as string[]).join(", ") : String(b[f.key] ?? "")}
                onInput={(e) => {
                  const val = (e.target as HTMLInputElement).value;
                  setB({
                    ...b,
                    [f.key]: f.list
                      ? val
                          .split(",")
                          .map((x) => x.trim())
                          .filter(Boolean)
                      : val,
                  });
                }}
              />
            )}
          </Field>
        ))}
        <Field label="Email length (words)">
          {(id) => (
            <input
              id={id}
              type="number"
              min={50}
              max={500}
              value={b.outreachMaxWords}
              onInput={(e) => setB({ ...b, outreachMaxWords: Number((e.target as HTMLInputElement).value) })}
            />
          )}
        </Field>
      </div>
      <ActionButton action={act} kind="primary" pendingLabel="Saving…" onClick={() => save("business", b)}>
        Save business profile
      </ActionButton>
    </Section>
  );
}

function LocationSection(props: { v: ConfigView; onSaved: () => void }) {
  const { v } = props;
  const api = useApi();
  const act = useAction();
  const [endpoint, setEndpoint] = useState(v.config.location.nominatimEndpoint);
  const [contact, setContact] = useState(v.config.network.contact);
  return (
    <Section id="location">
      <p class="muted">
        Resolving a location sends the typed text to this server — only when you press Resolve. The contact is added to
        the identifying User-Agent sent to Nominatim, Overpass and the data publishers.
      </p>
      <div class="grid">
        <Field label="Nominatim endpoint">
          {(id) => (
            <input
              id={id}
              type="url"
              value={endpoint}
              onInput={(e) => setEndpoint((e.target as HTMLInputElement).value)}
            />
          )}
        </Field>
        <Field label="Contact for operators (optional)" hint="An email or URL">
          {(id) => <input id={id} value={contact} onInput={(e) => setContact((e.target as HTMLInputElement).value)} />}
        </Field>
      </div>
      <ActionButton
        action={act}
        kind="primary"
        pendingLabel="Saving…"
        onClick={() =>
          void act
            .run(
              () =>
                api.put("/api/v1/config", {
                  ...v.config,
                  location: { ...v.config.location, nominatimEndpoint: endpoint },
                  network: { ...v.config.network, contact },
                }),
              "Saved",
            )
            .then((r) => r !== undefined && props.onSaved())
        }
      >
        Save location settings
      </ActionButton>
    </Section>
  );
}

function PrivacySection(props: { v: ConfigView; onSaved: () => void }) {
  const { v } = props;
  const { act, save } = useSave(v, props.onSaved);
  const [p, setP] = useState(v.config.privacy);
  return (
    <Section id="privacy">
      <ul class="small">
        <li>Everything stays on this computer; nothing is sent until you run an action that needs a provider.</li>
        <li>
          Dataset downloads send only the file name to the publisher; Overpass gets the area and tag list; the NPI
          Registry gets the city, state and taxonomy — both only after you opt in.
        </li>
        <li>Your AI provider receives the search results or pages it is asked to read and your business profile.</li>
      </ul>
      <label class="check">
        <input
          type="checkbox"
          checked={p.verboseLog}
          onChange={(e) => setP({ ...p, verboseLog: (e.target as HTMLInputElement).checked })}
        />{" "}
        Verbose log (includes names, emails and page text; never secrets)
      </label>
      <Field label="Delete trashed prospects after (days, empty = never)">
        {(id) => (
          <input
            id={id}
            type="number"
            min={1}
            value={p.trashRetentionDays ?? ""}
            onInput={(e) => {
              const x = (e.target as HTMLInputElement).value;
              setP({ ...p, trashRetentionDays: x === "" ? null : Number(x) });
            }}
          />
        )}
      </Field>
      <ActionButton action={act} kind="primary" pendingLabel="Saving…" onClick={() => save("privacy", p)}>
        Save privacy settings
      </ActionButton>
    </Section>
  );
}

/** D077 (PR #2 review P2-1): one absolute folder per line → `mcp.importDirs` (blank lines dropped). */
export function importDirsOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x !== "");
}

/**
 * D077: the folders an MCP client's `csv_import` may read (`mcp.importDirs`). Settable here and with
 * `customer-finder config set mcp.importDirs '[…]'` only — never through MCP.
 */
function McpSection(props: { v: ConfigView; onSaved: () => void }) {
  const { v } = props;
  const { act, save } = useSave(v, props.onSaved);
  const [text, setText] = useState(v.config.mcp.importDirs.join("\n"));
  return (
    <Section id="mcp">
      <p class="muted">
        An AI agent connected with <code>customer-finder mcp</code> can import a CSV or TSV list only from the folders
        below (and their subfolders). Leave it empty to let no agent read any file. Keep exports from password managers
        or browsers out of these folders: whatever an agent imports also goes to its AI provider.
      </p>
      <Field label="Folders an agent may import lists from (one absolute path per line)">
        {(id) => (
          <textarea
            id={id}
            rows={3}
            value={text}
            placeholder="/home/you/prospect-lists"
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
        )}
      </Field>
      <ActionButton
        action={act}
        kind="primary"
        pendingLabel="Saving…"
        onClick={() => save("mcp", { ...v.config.mcp, importDirs: importDirsOf(text) })}
      >
        Save agent import folders
      </ActionButton>
    </Section>
  );
}

function SecretsSection(props: { v: ConfigView; onSaved: () => void }) {
  const { v } = props;
  const api = useApi();
  const act = useAction();
  const [choice, setChoice] = useState<string>(v.secretsStatus.choice);
  const [ack, setAck] = useState(false);
  const st = v.secretsStatus;
  return (
    <Section id="secrets">
      <p>
        Keys are stored in: <strong>{st.active === "unavailable" ? "nowhere yet" : st.active}</strong> (setting:{" "}
        {st.choice})
      </p>
      {st.error && (
        <p class="error" role="alert">
          {st.error}
        </p>
      )}
      <Field label="Where to keep API keys">
        {(id) => (
          <select id={id} value={choice} onChange={(e) => setChoice((e.target as HTMLSelectElement).value)}>
            <option value="auto">Automatic (system keychain)</option>
            <option value="keychain">System keychain</option>
            <option value="file">Plain file in the data folder</option>
          </select>
        )}
      </Field>
      {choice === "file" && (
        <label class="check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck((e.target as HTMLInputElement).checked)} /> I
          understand the keys are stored unencrypted in {st.file}
        </label>
      )}
      <ActionButton
        action={act}
        kind="primary"
        pendingLabel="Switching…"
        disabled={choice === st.choice || (choice === "file" && !ack)}
        onClick={() =>
          void act
            .run(
              () =>
                api.put<{ moved: string[] }>("/api/v1/secrets-backend", {
                  backend: choice,
                  ...(choice === "file" ? { acknowledgePlaintext: true } : {}),
                }),
              (r) => `Switched; ${r.moved.length} key(s) moved`,
            )
            .then((r) => r !== undefined && props.onSaved())
        }
      >
        Switch secret storage
      </ActionButton>
    </Section>
  );
}

/** The attribution file offered with an export that carries OSM values (spec-R253). */
export function attributionFileText(entries: readonly AttributionEntry[], exportedAt: string): string {
  const osm = entries.filter((e) => e.source === "osm_extract" || e.source === "osm_overpass");
  const newest = osm
    .map((e) => e.data_timestamp)
    .filter((x): x is string => !!x)
    .sort()
    .at(-1);
  const lines = [
    "© OpenStreetMap contributors, ODbL 1.0, https://www.openstreetmap.org/copyright",
    `Export date: ${exportedAt}`,
    `Newest OpenStreetMap data: ${newest ?? "unknown"}`,
    "",
    ...entries.filter((e) => !osm.includes(e)).map((e) => `${e.text} (${e.licence})`),
  ];
  return `${lines.join("\n").trim()}\n`;
}

const JSON_ODBL = /ODbL database/;

function DataSection() {
  const api = useApi();
  const act = useAction();
  const backup = useAction();
  const [opts, setOpts] = useState({ includeTrashed: false, excludeOsmValues: false, bom: false });
  const [pending, setPending] = useState<(Download & { attribution: string }) | null>(null);
  const q = (csv: boolean) => {
    const u = new URLSearchParams();
    if (opts.includeTrashed) u.set("includeTrashed", "true");
    if (opts.excludeOsmValues) u.set("excludeOsmValues", "true");
    if (csv && opts.bom) u.set("bom", "true");
    const s = u.toString();
    return s ? `?${s}` : "";
  };
  const exportFile = (path: string, json: boolean) =>
    void act.run(async () => {
      const d = await api.download(path);
      let notice = d.notice;
      if (json && !notice) {
        const env = JSON.parse(await d.blob.text()) as { attribution?: AttributionEntry[] };
        const osm = (env.attribution ?? []).find((a) => JSON_ODBL.test(a.text));
        if (osm) notice = osm.text.replace(/^.*?ODbL 1\.0[^.]*\.\s*/, "");
      }
      if (notice) {
        // warn first (spec-R253): nothing is saved until the user confirms
        const entries = await api.get<AttributionEntry[]>("/api/v1/attribution");
        setPending({ ...d, notice, attribution: attributionFileText(entries, new Date().toISOString()) });
        return;
      }
      saveBlob(d.blob, d.fileName);
    });
  return (
    <Section id="data">
      <div class="checks">
        <label class="check">
          <input
            type="checkbox"
            checked={opts.includeTrashed}
            onChange={(e) => setOpts({ ...opts, includeTrashed: (e.target as HTMLInputElement).checked })}
          />{" "}
          Include trashed prospects
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={opts.excludeOsmValues}
            onChange={(e) => setOpts({ ...opts, excludeOsmValues: (e.target as HTMLInputElement).checked })}
          />{" "}
          Leave out values that came from OpenStreetMap
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={opts.bom}
            onChange={(e) => setOpts({ ...opts, bom: (e.target as HTMLInputElement).checked })}
          />{" "}
          CSV for Excel (byte-order mark)
        </label>
      </div>
      <div class="row">
        <button
          type="button"
          class="btn btn-secondary"
          disabled={act.pending}
          onClick={() => exportFile(`/api/v1/export/prospects.csv${q(true)}`, false)}
        >
          Export prospects (CSV)
        </button>
        <button
          type="button"
          class="btn btn-secondary"
          disabled={act.pending}
          onClick={() => exportFile(`/api/v1/export/contacts.csv${q(true)}`, false)}
        >
          Export contacts (CSV)
        </button>
        <button
          type="button"
          class="btn btn-secondary"
          disabled={act.pending}
          onClick={() => exportFile(`/api/v1/export/all.json${q(false)}`, true)}
        >
          Export everything (JSON)
        </button>
      </div>
      <ErrorMessage error={act.error} />
      <div class="row">
        <ActionButton
          action={backup}
          pendingLabel="Backing up…"
          onClick={() =>
            void backup.run(
              () => api.post<{ path: string; bytes: number }>("/api/v1/backup"),
              (r) => `Backup written: ${r.path} (${formatBytes(r.bytes)})`,
            )
          }
        >
          Back up now
        </ActionButton>
      </div>
      <p class="muted small">
        Restoring a backup is done offline with the CLI: customer-finder backup restore &lt;file&gt;.
      </p>
      {pending && (
        <Confirm
          title="This export contains OpenStreetMap data"
          confirmLabel={`Save ${pending.fileName}`}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            saveBlob(pending.blob, pending.fileName);
            saveBlob(new Blob([pending.attribution], { type: "text/plain" }), `${pending.fileName}.ATTRIBUTION.txt`);
            setPending(null);
          }}
        >
          <p class="warning">{pending.notice}</p>
          <p>The attribution file {pending.fileName}.ATTRIBUTION.txt is saved with it:</p>
          <pre class="draft-body">{pending.attribution}</pre>
        </Confirm>
      )}
    </Section>
  );
}

function UsageSection() {
  const api = useApi();
  const [groupBy, setGroupBy] = useState("provider");
  const usage = useLoad(
    (s) => api.get<UsageAggregateRow[]>(`/api/v1/usage?groupBy=${groupBy}`, { signal: s }),
    [groupBy],
  );
  return (
    <Section id="usage">
      <Field label="Group the last 30 days by">
        {(id) => (
          <select id={id} value={groupBy} onChange={(e) => setGroupBy((e.target as HTMLSelectElement).value)}>
            <option value="provider">Provider</option>
            <option value="service">Service</option>
            <option value="operation_kind">Action</option>
            <option value="day">Day</option>
          </select>
        )}
      </Field>
      <ErrorMessage error={usage.error} />
      {(usage.data ?? []).length === 0 && <p class="muted">No usage recorded.</p>}
      {(usage.data ?? []).length > 0 && (
        <table class="list">
          <caption class="sr-only">Usage</caption>
          <thead>
            <tr>
              <th scope="col">{groupBy}</th>
              <th scope="col">Requests</th>
              <th scope="col">Errors</th>
              <th scope="col">Skipped</th>
              <th scope="col">Data</th>
              <th scope="col">Tokens in / out</th>
            </tr>
          </thead>
          <tbody>
            {(usage.data ?? []).map((r) => (
              <tr key={r.key}>
                <td>{r.key}</td>
                <td>{r.requests}</td>
                <td>{r.error}</td>
                <td>{r.skipped}</td>
                <td>{formatBytes(r.bytes)}</td>
                <td>
                  {r.inputTokens} / {r.outputTokens}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function HealthSection() {
  const api = useApi();
  const h = useLoad((s) => api.get<HealthRecord[]>("/api/v1/health/providers", { signal: s }), []);
  return (
    <Section id="health">
      <ErrorMessage error={h.error} />
      {(h.data ?? []).length === 0 && <p class="muted">No provider has been used yet.</p>}
      <ul class="plain">
        {(h.data ?? []).map((r) => (
          <li key={`${r.kind}:${r.provider}`}>
            <strong>{r.provider}</strong> ({r.kind}): {r.lastOutcome} at {formatDate(r.at)}
            {r.message && <span> — {r.message}</span>}
            {r.driftCount > 0 && <span class="badge badge-warn">{r.driftCount} unexpected answers</span>}
          </li>
        ))}
      </ul>
    </Section>
  );
}
