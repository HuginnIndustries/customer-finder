// spec-M35 web/views/csv-wizard — CSV import of the user's own list (spec-R247…R251, T-WEB-11): upload (the single
// `text/csv` route, spec-R156), preview rendered as text (formula cells too, spec-R251), the suggested column mapping
// to confirm or change, one type for the file or a type column, the dedupe review with Merge / Keep separate / Skip
// per match (spec-R249), the re-import confirmation and the commit as an operation with progress.
import { useState } from "preact/hooks";
import type { CatalogueTypeView, CsvImportValue, CsvUploadResponse, DbMatch } from "../../../src/server/api-types.js";
import { Confirm, ErrorMessage, Field, formatBytes, Progress, ReportView } from "../components/ui.js";
import { useAction, useApi, useLoad, useOperation } from "../state.js";

export const CSV_FIELDS: { target: string; label: string }[] = [
  { target: "name", label: "Name (required)" },
  { target: "street", label: "Street" },
  { target: "city", label: "City" },
  { target: "state", label: "State" },
  { target: "zip", label: "ZIP" },
  { target: "phone", label: "Phone" },
  { target: "website", label: "Website" },
  { target: "email", label: "Email" },
  { target: "type", label: "Type column" },
  { target: "contact_name", label: "Contact name" },
  { target: "contact_title", label: "Contact title" },
  { target: "notes", label: "Notes" },
  { target: "external_id", label: "Your id" },
];

const BY: Record<string, string> = { website: "same website", phone: "same phone", name_zip: "same name and ZIP" };
type Decision = "skip" | "merge" | "keep";

export function CsvWizard(props: { onImported?: () => void }) {
  const api = useApi();
  const types = useLoad((s) => api.get<CatalogueTypeView[]>("/api/v1/catalogue", { signal: s }), []);
  const upload = useAction();
  const check = useAction();
  const op = useOperation<CsvImportValue>();
  const [file, setFile] = useState<File | null>(null);
  const [up, setUp] = useState<CsvUploadResponse | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [fixedType, setFixedType] = useState("other");
  const [matches, setMatches] = useState<DbMatch[] | null>(null);
  const [decisions, setDecisions] = useState<Record<number, Decision>>({});
  const [saveAs, setSaveAs] = useState("");
  const [reimport, setReimport] = useState<string | null>(null);

  const reset = () => {
    setUp(null);
    setMatches(null);
    setDecisions({});
    op.reset();
  };

  const doUpload = () =>
    void upload.run(async () => {
      if (!file) return;
      reset();
      const r = await api.uploadCsv<CsvUploadResponse>(file, file.name);
      setUp(r);
      setMapping({ ...r.suggestedMapping });
    });

  const cleanMapping = () => Object.fromEntries(Object.entries(mapping).filter(([, v]) => v !== ""));

  const doCheck = () =>
    void check.run(async () => {
      if (!up) return;
      const r = await api.post<{ matches: DbMatch[] }>(`/api/v1/imports/csv/${up.uploadId}/matches`, {
        mapping: cleanMapping(),
      });
      setMatches(r.matches);
      setDecisions(Object.fromEntries(r.matches.map((m) => [m.row, "skip" as Decision])));
    });

  const commit = async (confirmReimport: boolean) => {
    if (!up) return;
    setReimport(null);
    const body = {
      mapping: cleanMapping(),
      onDuplicate: "skip",
      decisions: Object.fromEntries(Object.entries(decisions).map(([k, v]) => [k, v])),
      ...(mapping.type ? {} : { fixedType }),
      ...(saveAs.trim() ? { saveMappingAs: saveAs.trim() } : {}),
      ...(confirmReimport ? { confirmReimport: true } : {}),
    };
    const f = await op.start(async () => {
      const r = await api.post<{ operationId: string } | { needsConfirmation: true; message: string }>(
        `/api/v1/imports/csv/${up.uploadId}/commit`,
        body,
      );
      if ("needsConfirmation" in r) {
        setReimport(r.message);
        return null;
      }
      return r;
    });
    if (f) props.onImported?.();
  };

  const headers = up?.preview.headers ?? [];
  const v = op.final?.value;
  return (
    <div class="wizard">
      <div class="row">
        <Field label="CSV, TSV or TXT file (up to 50 MB)">
          {(id) => (
            <input
              id={id}
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/plain"
              onChange={(e) => setFile((e.target as HTMLInputElement).files?.[0] ?? null)}
            />
          )}
        </Field>
        <button type="button" class="btn btn-primary" disabled={!file || upload.pending} onClick={doUpload}>
          {upload.pending ? "Uploading…" : "Upload and preview"}
        </button>
      </div>
      <ErrorMessage error={upload.error} />
      {up && (
        <>
          <p class="small">
            {up.preview.fileName} · {formatBytes(up.preview.bytes)} · {up.encoding} · delimiter{" "}
            <code>{up.delimiter === "\t" ? "TAB" : up.delimiter}</code>
            {up.preview.savedMapping && <> · saved mapping “{up.preview.savedMapping.name}” applied</>}
          </p>
          {up.preview.previousImport && <p class="note">This file was imported on {up.preview.previousImport.date}.</p>}
          <div class="table-scroll">
            <table class="list preview">
              <caption>Preview ({up.preview.rows.length} rows)</caption>
              <thead>
                <tr>
                  {headers.map((h, i) => (
                    <th key={`${i}:${h}`} scope="col">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {up.preview.rows.map((r, i) => (
                  <tr key={i}>
                    {headers.map((_, j) => (
                      <td key={j}>{r[j] ?? ""}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <fieldset>
            <legend>Columns</legend>
            <div class="grid">
              {CSV_FIELDS.map((f) => (
                <Field key={f.target} label={f.label}>
                  {(id) => (
                    <select
                      id={id}
                      value={mapping[f.target] ?? ""}
                      onChange={(e) => {
                        setMatches(null);
                        setMapping({ ...mapping, [f.target]: (e.target as HTMLSelectElement).value });
                      }}
                    >
                      <option value="">—</option>
                      {headers.map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              ))}
            </div>
            {!mapping.type && (
              <Field label="Type for every row">
                {(id) => (
                  <select
                    id={id}
                    value={fixedType}
                    onChange={(e) => setFixedType((e.target as HTMLSelectElement).value)}
                  >
                    {(types.data ?? []).map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            )}
            <Field label="Save this mapping as (optional)">
              {(id) => (
                <input id={id} value={saveAs} onInput={(e) => setSaveAs((e.target as HTMLInputElement).value)} />
              )}
            </Field>
          </fieldset>
          <div class="row">
            <button type="button" class="btn btn-secondary" disabled={check.pending || !mapping.name} onClick={doCheck}>
              {check.pending ? "Checking…" : "Check for duplicates"}
            </button>
            <button
              type="button"
              class="btn btn-primary"
              disabled={op.running || !mapping.name || matches === null}
              onClick={() => void commit(false)}
            >
              {op.running ? "Importing…" : "Import"}
            </button>
          </div>
          <ErrorMessage error={check.error} />
          {matches && matches.length === 0 && <p class="muted">No duplicates of your existing prospects.</p>}
          {matches && matches.length > 0 && (
            <fieldset class="dedupe">
              <legend>Possible duplicates ({matches.length})</legend>
              {matches.map((m) => (
                <fieldset key={m.row} class="dedupe-row">
                  <legend class="sr-only">{`Row ${m.row}: ${m.name}`}</legend>
                  <span>
                    Row {m.row}: <strong>{m.name}</strong> — {BY[m.by] ?? m.by} as prospect #{m.prospectId}
                  </span>
                  {(["merge", "keep", "skip"] as const).map((d) => (
                    <label key={d} class="check">
                      <input
                        type="radio"
                        name={`dup-${m.row}`}
                        value={d}
                        checked={decisions[m.row] === d}
                        onChange={() => setDecisions({ ...decisions, [m.row]: d })}
                      />{" "}
                      {d === "merge" ? "Merge" : d === "keep" ? "Keep separate" : "Skip"}
                    </label>
                  ))}
                </fieldset>
              ))}
            </fieldset>
          )}
        </>
      )}
      <Progress events={op.events} running={op.running} onCancel={op.cancel} />
      <ErrorMessage error={op.error} />
      {op.final && <ReportView report={op.final.report} />}
      {v && (
        <p class="ok" role="status">
          Imported {v.records} rows: {v.created.length} new prospects, {v.merged.length} merged, {v.kept} kept separate,{" "}
          {v.skipped} skipped, {v.duplicatesInFile} duplicates in the file, {v.rejected} rejected.
        </p>
      )}
      {reimport && (
        <Confirm
          title="Import this file again?"
          confirmLabel="Import again"
          onConfirm={() => void commit(true)}
          onCancel={() => setReimport(null)}
        >
          <p>{reimport}</p>
        </Confirm>
      )}
    </div>
  );
}
