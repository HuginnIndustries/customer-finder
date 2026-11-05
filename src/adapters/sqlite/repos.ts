// spec-M13 adapters/sqlite repositories over one better-sqlite3 connection. Ids come from `RETURNING id` of the same
// statement (sem-5.6 rule, T-DB-06). Timestamps are ISO-8601 UTC with ms and `Z` (spec-R005). Records (A01): batched
// upserts keyed (source_id, source_key), FTS5 query, R*Tree prefilter, stale marking, materialised classification,
// run-membership links (review F08), scope removal keeping linked records (review F21).
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import type { CreatedVia, NormalisedRecord, ProspectStatus, SearchArea, SourceId } from "../../domain/model/index.js";
import type {
  CatalogueRepo,
  ConfigRepo,
  ContactRow,
  ContactsRepo,
  CsvMappingRow,
  CsvMappingsRepo,
  ImportRunRow,
  ImportRunsRepo,
  MappingRow,
  OrgTypeRow,
  OutreachRepo,
  OutreachRow,
  ProspectRow,
  ProspectsRepo,
  RecordQuery,
  RecordsRepo,
  RunsRepo,
  SearchRunRow,
  SourceRow,
  SourcesRepo,
  StoredRecord,
  TemplateRow,
  UnitOfWork,
  UsageRepo,
} from "../../ports/store.js";
import type { UsageEntry } from "../../ports/usage.js";

type Db = Database.Database;
type Row = Record<string, unknown>;

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const b = (v: boolean | undefined): number => (v ? 1 : 0);
const json = (v: unknown): string => JSON.stringify(v ?? {});
const parse = <T>(v: unknown, fallback: T): T => (typeof v === "string" ? (JSON.parse(v) as T) : fallback);
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** Builds `SET a = @a, b = @b` for the defined keys of a patch, mapping camelCase → column names. */
function setClause(patch: Record<string, unknown>, columns: Record<string, string>): { sql: string; params: Row } {
  const parts: string[] = [];
  const params: Row = {};
  for (const [k, v] of Object.entries(patch)) {
    const col = columns[k];
    if (col === undefined || v === undefined) continue;
    parts.push(`${col} = @${k}`);
    params[k] = typeof v === "boolean" ? b(v) : v !== null && typeof v === "object" ? JSON.stringify(v) : v;
  }
  return { sql: parts.join(", "), params };
}

// ---------------------------------------------------------------- row mappers

function toOrgType(r: Row): OrgTypeRow {
  return {
    id: r.id as string,
    label: r.label as string,
    pluralLabel: r.plural_label as string,
    description: str(r.description),
    coverageNote: str(r.coverage_note),
    sortOrder: r.sort_order as number,
    enabled: r.enabled === 1,
    builtin: r.builtin === 1,
    origin: r.origin as OrgTypeRow["origin"],
  };
}
function toTemplate(r: Row): TemplateRow {
  return {
    id: r.id as number,
    orgTypeId: r.org_type_id as string,
    template: r.template as string,
    sortOrder: r.sort_order as number,
    enabled: r.enabled === 1,
  };
}
function toMapping(r: Row): MappingRow {
  return {
    id: r.id as number,
    orgTypeId: r.org_type_id as string,
    sourceId: r.source_id as string,
    selector: parse(r.selector_json, {}),
    enabled: r.enabled === 1,
    builtin: r.builtin === 1,
    sortOrder: r.sort_order as number,
  };
}
function toSource(r: Row): SourceRow {
  return {
    id: r.id as string,
    kind: r.kind as string,
    title: r.title as string,
    publisher: r.publisher as string,
    licence: r.licence as string,
    attributionText: str(r.attribution_text),
    attributionUrl: str(r.attribution_url),
    network: r.network as SourceRow["network"],
    optIn: r.opt_in === 1,
    enabled: r.enabled === 1,
    precedence: r.precedence as number,
    sortOrder: r.sort_order as number,
  };
}
function toRecord(r: Row): StoredRecord {
  const rec: StoredRecord = {
    id: r.id as number,
    importRunId: r.import_run_id as number,
    sourceId: r.source_id as SourceId,
    sourceKey: r.source_key as string,
    name: r.name as string,
    status: r.status as StoredRecord["status"],
    verifyFlag: r.verify_flag === 1,
    chainFlag: r.chain_flag === 1,
    codes: parse(r.codes_json, {}),
    codesText: r.codes_text as string,
    geoPrecision: r.geo_precision as StoredRecord["geoPrecision"],
    firstSeenAt: r.first_seen_at as string,
    lastSeenAt: r.last_seen_at as string,
    staleSince: str(r.stale_since),
  };
  if (typeof r.alt_names === "string" && r.alt_names !== "") rec.altNames = r.alt_names.split("\n");
  const opt: [keyof NormalisedRecord, string][] = [
    ["street", "street"],
    ["city", "city"],
    ["state", "state"],
    ["postcode", "postcode"],
    ["countyFips", "county_fips"],
    ["phone", "phone"],
    ["website", "website"],
    ["email", "email"],
    ["contactName", "contact_name"],
    ["contactTitle", "contact_title"],
  ];
  for (const [k, col] of opt) if (r[col] !== null && r[col] !== undefined) (rec as unknown as Row)[k] = r[col];
  if (typeof r.lat === "number" && typeof r.lon === "number") {
    rec.lat = r.lat;
    rec.lon = r.lon;
  }
  if (typeof r.extra_json === "string") rec.extra = JSON.parse(r.extra_json) as Record<string, unknown>;
  return rec;
}
function recordParams(importRunId: number, r: NormalisedRecord, seenAt: string | null): Row {
  const hasGeo = typeof r.lat === "number" && typeof r.lon === "number";
  return {
    source_id: r.sourceId,
    source_key: r.sourceKey,
    import_run_id: importRunId,
    name: r.name,
    alt_names: r.altNames && r.altNames.length > 0 ? r.altNames.join("\n") : null,
    street: r.street ?? null,
    city: r.city ?? null,
    state: r.state ?? null,
    postcode: r.postcode ?? null,
    county_fips: r.countyFips ?? null,
    lat: hasGeo ? r.lat : null,
    lon: hasGeo ? r.lon : null,
    geo_precision: hasGeo ? "source" : "none",
    phone: r.phone ?? null,
    website: r.website ?? null,
    email: r.email ?? null,
    contact_name: r.contactName ?? null,
    contact_title: r.contactTitle ?? null,
    status: r.status,
    verify_flag: b(r.verifyFlag),
    chain_flag: b(r.chainFlag),
    codes_json: json(r.codes),
    codes_text: r.codesText,
    extra_json: r.extra === undefined ? null : JSON.stringify(r.extra),
    seen_at: seenAt,
  };
}
const RECORD_COLS =
  "source_id, source_key, import_run_id, name, alt_names, street, city, state, postcode, county_fips, lat, lon, geo_precision, phone, website, email, contact_name, contact_title, status, verify_flag, chain_flag, codes_json, codes_text, extra_json";
const RECORD_VALS = RECORD_COLS.split(", ")
  .map((c) => `@${c}`)
  .join(", ");

function toImportRun(r: Row): ImportRunRow {
  return {
    id: r.id as number,
    operationId: str(r.operation_id),
    sourceId: r.source_id as string,
    kind: r.kind as ImportRunRow["kind"],
    scope: parse(r.scope_json, {}),
    requestHash: str(r.request_hash),
    url: str(r.url),
    fileName: str(r.file_name),
    bytes: (r.bytes as number | null) ?? null,
    sha256: str(r.sha256),
    etag: str(r.etag),
    lastModified: str(r.last_modified),
    vintage: str(r.vintage),
    dataTimestamp: str(r.data_timestamp),
    mapping: r.mapping_json === null ? null : parse(r.mapping_json, {}),
    status: r.status as ImportRunRow["status"],
    errorKind: str(r.error_kind),
    errorMessage: str(r.error_message),
    rowsIn: r.rows_in as number,
    rowsUpserted: r.rows_upserted as number,
    rowsRejected: r.rows_rejected as number,
    rowsStale: r.rows_stale as number,
    startedAt: r.started_at as string,
    finishedAt: str(r.finished_at),
    expiresAt: str(r.expires_at),
    truncated: r.truncated === 1,
  };
}
function toRun(r: Row): SearchRunRow {
  return {
    id: r.id as number,
    operationId: r.operation_id as string,
    locationInput: r.location_input as string,
    locationQuery: r.location_query as string,
    locationResolved: r.location_resolved_json === null ? null : parse(r.location_resolved_json, {}),
    types: parse(r.types_json, []),
    mode: r.mode as SearchRunRow["mode"],
    sources: parse(r.sources_json, []),
    searchProvider: str(r.search_provider),
    llmProvider: str(r.llm_provider),
    llmModel: str(r.llm_model),
    promptVersion: str(r.prompt_version),
    status: r.status as SearchRunRow["status"],
    errorKind: str(r.error_kind),
    errorMessage: str(r.error_message),
    counts: {
      planned: r.planned_queries as number,
      suggested: r.suggested_count as number,
      inserted: r.inserted_count as number,
      duplicate: r.duplicate_count as number,
      rejected: r.rejected_count as number,
      skippedTrashed: r.skipped_trashed_count as number,
      moreAvailable: r.more_available_count as number,
    },
    startedAt: r.started_at as string,
    finishedAt: str(r.finished_at),
  };
}
/** `created_via` (migration 0003); `app` for a row read from an older schema in a test fixture. */
const createdVia = (v: unknown): CreatedVia => (v === "agent" ? "agent" : "app");
/** `updated_via` (migration 0004, PR #2 review P2-2); null = not edited since written (or an older schema). */
const updatedVia = (v: unknown): CreatedVia | null => (v === "agent" ? "agent" : v === "app" ? "app" : null);

function toProspect(r: Row): ProspectRow {
  return {
    id: r.id as number,
    name: r.name as string,
    type: r.type as string,
    location: str(r.location),
    description: str(r.description),
    eventName: str(r.event_name),
    eventDate: str(r.event_date),
    eventDateText: str(r.event_date_text),
    website: str(r.website),
    calendarFeedUrl: str(r.calendar_feed_url),
    mainEmail: str(r.main_email),
    mainPhone: str(r.main_phone),
    address: str(r.address),
    provenance: r.provenance as ProspectRow["provenance"],
    fieldSources: parse(r.field_sources_json, {}),
    searchRunId: (r.search_run_id as number | null) ?? null,
    status: r.status as ProspectStatus,
    notes: str(r.notes),
    dedupeKey: r.dedupe_key as string,
    createdVia: createdVia(r.created_via),
    updatedVia: updatedVia(r.updated_via),
    deletedAt: str(r.deleted_at),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}
function toContact(r: Row): ContactRow {
  return {
    id: r.id as number,
    prospectId: r.prospect_id as number,
    name: r.name as string,
    title: str(r.title),
    email: str(r.email),
    phone: str(r.phone),
    provenance: r.provenance as ContactRow["provenance"],
    sourceUrl: str(r.source_url),
    verified: r.verified === 1,
    isPrimary: r.is_primary === 1,
    notes: str(r.notes),
    dedupeKey: r.dedupe_key as string,
    createdVia: createdVia(r.created_via),
    updatedVia: updatedVia(r.updated_via),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}
function toOutreach(r: Row): OutreachRow {
  return {
    id: r.id as number,
    prospectId: r.prospect_id as number,
    contactId: (r.contact_id as number | null) ?? null,
    recipientName: str(r.recipient_name),
    recipientEmail: str(r.recipient_email),
    subject: str(r.subject),
    body: str(r.body),
    status: r.status as OutreachRow["status"],
    origin: r.origin as OutreachRow["origin"],
    promptVersion: str(r.prompt_version),
    sentAt: str(r.sent_at),
    notes: str(r.notes),
    createdVia: createdVia(r.created_via),
    updatedVia: updatedVia(r.updated_via),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

// ---------------------------------------------------------------- repositories

function configRepo(db: Db): ConfigRepo {
  return {
    load() {
      const r = db.prepare("SELECT config_version, value_json FROM app_config WHERE id = 1").get() as Row | undefined;
      return r ? { configVersion: r.config_version as number, value: JSON.parse(r.value_json as string) } : null;
    },
    save(configVersion, value) {
      db.prepare(
        `INSERT INTO app_config(id, config_version, value_json) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET config_version = excluded.config_version, value_json = excluded.value_json, updated_at = ${NOW_SQL}`,
      ).run(configVersion, JSON.stringify(value));
    },
  };
}

const TYPE_COLS = {
  label: "label",
  pluralLabel: "plural_label",
  description: "description",
  coverageNote: "coverage_note",
  sortOrder: "sort_order",
  enabled: "enabled",
};

function catalogueRepo(db: Db): CatalogueRepo {
  return {
    listTypes: () => (db.prepare("SELECT * FROM org_types ORDER BY sort_order, id").all() as Row[]).map(toOrgType),
    listTemplates: (orgTypeId) =>
      (
        (orgTypeId === undefined
          ? db.prepare("SELECT * FROM query_templates ORDER BY org_type_id, sort_order, id").all()
          : db
              .prepare("SELECT * FROM query_templates WHERE org_type_id = ? ORDER BY sort_order, id")
              .all(orgTypeId)) as Row[]
      ).map(toTemplate),
    listMappings: (f = {}) => {
      const where: string[] = [];
      const params: Row = {};
      if (f.orgTypeId !== undefined) {
        where.push("org_type_id = @orgTypeId");
        params.orgTypeId = f.orgTypeId;
      }
      if (f.sourceId !== undefined) {
        where.push("source_id = @sourceId");
        params.sourceId = f.sourceId;
      }
      const sql = `SELECT * FROM type_source_mappings ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY org_type_id, source_id, sort_order, id`;
      return (db.prepare(sql).all(params) as Row[]).map(toMapping);
    },
    insertType: (t) => {
      db.prepare(
        "INSERT INTO org_types(id, label, plural_label, description, coverage_note, sort_order, enabled, builtin, origin) VALUES (?,?,?,?,?,?,?,?,?)",
      ).run(
        t.id,
        t.label,
        t.pluralLabel,
        t.description,
        t.coverageNote,
        t.sortOrder,
        b(t.enabled),
        b(t.builtin),
        t.origin,
      );
    },
    updateType: (id, patch) => {
      const s = setClause(patch, TYPE_COLS);
      if (!s.sql) return db.prepare("SELECT 1 FROM org_types WHERE id = ?").get(id) !== undefined;
      return (
        db.prepare(`UPDATE org_types SET ${s.sql}, updated_at = ${NOW_SQL} WHERE id = @id`).run({ ...s.params, id })
          .changes === 1
      );
    },
    deleteType: (id) => db.prepare("DELETE FROM org_types WHERE id = ?").run(id).changes === 1,
    typeInUse: (id) => db.prepare("SELECT 1 FROM prospects WHERE type = ? LIMIT 1").get(id) !== undefined,
    insertTemplate: (t) =>
      (
        db
          .prepare(
            "INSERT INTO query_templates(org_type_id, template, sort_order, enabled) VALUES (?,?,?,?) RETURNING id",
          )
          .get(t.orgTypeId, t.template, t.sortOrder, b(t.enabled)) as { id: number }
      ).id,
    updateTemplate: (id, patch) => {
      const s = setClause(patch, { template: "template", sortOrder: "sort_order", enabled: "enabled" });
      if (!s.sql) return db.prepare("SELECT 1 FROM query_templates WHERE id = ?").get(id) !== undefined;
      return db.prepare(`UPDATE query_templates SET ${s.sql} WHERE id = @id`).run({ ...s.params, id }).changes === 1;
    },
    deleteTemplate: (id) => db.prepare("DELETE FROM query_templates WHERE id = ?").run(id).changes === 1,
    insertMapping: (m) =>
      (
        db
          .prepare(
            "INSERT INTO type_source_mappings(org_type_id, source_id, selector_json, enabled, builtin, sort_order) VALUES (?,?,?,?,?,?) RETURNING id",
          )
          .get(m.orgTypeId, m.sourceId, json(m.selector), b(m.enabled), b(m.builtin), m.sortOrder) as { id: number }
      ).id,
    updateMapping: (id, patch) => {
      const s = setClause(patch, { selector: "selector_json", enabled: "enabled", sortOrder: "sort_order" });
      if (!s.sql) return db.prepare("SELECT 1 FROM type_source_mappings WHERE id = ?").get(id) !== undefined;
      return (
        db
          .prepare(`UPDATE type_source_mappings SET ${s.sql}, updated_at = ${NOW_SQL} WHERE id = @id`)
          .run({ ...s.params, id }).changes === 1
      );
    },
    deleteMapping: (id) => db.prepare("DELETE FROM type_source_mappings WHERE id = ?").run(id).changes === 1,
    restoreBuiltins: () => restoreBuiltins(db),
  };
}

/** The seed of migration 0001, read once into an in-memory database (spec-R216 restore source). */
let seedDb: Database.Database | null = null;
function seed(): Database.Database {
  if (!seedDb) {
    seedDb = new Database(":memory:");
    seedDb.exec(readFileSync(new URL("./migrations/0001_init.sql", import.meta.url), "utf8"));
  }
  return seedDb;
}

function restoreBuiltins(db: Db): { types: string[]; templates: number; mappings: number; mappingSources: string[] } {
  const s = seed();
  const out = { types: [] as string[], templates: 0, mappings: 0, mappingSources: [] as string[] };
  const hasType = db.prepare("SELECT 1 FROM org_types WHERE id = ?");
  for (const t of s.prepare("SELECT * FROM org_types WHERE builtin = 1 ORDER BY sort_order, id").all() as Row[]) {
    if (hasType.get(t.id)) continue;
    db.prepare(
      `INSERT INTO org_types(id, label, plural_label, description, coverage_note, sort_order, enabled, builtin, origin)
       VALUES (@id, @label, @plural_label, @description, @coverage_note, @sort_order, @enabled, 1, 'seed')`,
    ).run({
      id: t.id,
      label: t.label,
      plural_label: t.plural_label,
      description: t.description,
      coverage_note: t.coverage_note,
      sort_order: t.sort_order,
      enabled: t.enabled,
    });
    out.types.push(t.id as string);
  }
  const tplExists = db.prepare("SELECT 1 FROM query_templates WHERE id = ? OR (org_type_id = ? AND template = ?)");
  for (const r of s.prepare("SELECT * FROM query_templates ORDER BY id").all() as Row[]) {
    if (!hasType.get(r.org_type_id) || tplExists.get(r.id, r.org_type_id, r.template)) continue;
    db.prepare(
      "INSERT INTO query_templates(id, org_type_id, template, sort_order, enabled) VALUES (?, ?, ?, ?, ?)",
    ).run(r.id, r.org_type_id, r.template, r.sort_order, r.enabled);
    out.templates++;
  }
  const mapExists = db.prepare(
    "SELECT 1 FROM type_source_mappings WHERE id = ? OR (org_type_id = ? AND source_id = ? AND selector_json = ?)",
  );
  const sources = new Set<string>();
  for (const r of s.prepare("SELECT * FROM type_source_mappings ORDER BY id").all() as Row[]) {
    if (!hasType.get(r.org_type_id) || mapExists.get(r.id, r.org_type_id, r.source_id, r.selector_json)) continue;
    db.prepare(
      `INSERT INTO type_source_mappings(id, org_type_id, source_id, selector_json, enabled, builtin, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.id, r.org_type_id, r.source_id, r.selector_json, r.enabled, r.builtin, r.sort_order);
    out.mappings++;
    sources.add(r.source_id as string);
  }
  out.mappingSources = [...sources].sort();
  return out;
}

function sourcesRepo(db: Db): SourcesRepo {
  return {
    list: () => (db.prepare("SELECT * FROM sources ORDER BY sort_order, id").all() as Row[]).map(toSource),
    get: (id) => {
      const r = db.prepare("SELECT * FROM sources WHERE id = ?").get(id) as Row | undefined;
      return r ? toSource(r) : null;
    },
    setEnabled: (id, enabled) =>
      db.prepare("UPDATE sources SET enabled = ? WHERE id = ?").run(b(enabled), id).changes === 1,
  };
}

/** SQL fragment + params selecting the records of a dataset state / OSM region scope. */
function scopeWhere(sourceId: SourceId, scope: { state?: string; region?: string }): { sql: string; params: Row } {
  const parts = ["source_id = @sourceId"];
  const params: Row = { sourceId };
  if (scope.state !== undefined) {
    // a record without a (US) state belongs to the state scope whose run last upserted it — the national files leaked
    // FM / PW / MH rows into state imports before the live-smoke fix; this lets re-import / remove clean them up
    parts.push(
      "(state = @state OR (state IS NULL AND import_run_id IN (SELECT id FROM import_runs WHERE source_id = @sourceId AND json_extract(scope_json, '$.state') = @state)))",
    );
    params.state = scope.state;
  }
  if (scope.region !== undefined) {
    parts.push(
      "import_run_id IN (SELECT id FROM import_runs WHERE source_id = @sourceId AND json_extract(scope_json, '$.region') = @region)",
    );
    params.region = scope.region;
  }
  return { sql: parts.join(" AND "), params };
}

function recordsRepo(db: Db): RecordsRepo {
  const upsert = db.prepare(
    `INSERT INTO source_records(${RECORD_COLS}, first_seen_at, last_seen_at) VALUES (${RECORD_VALS}, coalesce(@seen_at, ${NOW_SQL}), coalesce(@seen_at, ${NOW_SQL}))
     ON CONFLICT(source_id, source_key) DO UPDATE SET import_run_id = excluded.import_run_id, name = excluded.name,
       alt_names = excluded.alt_names, street = excluded.street, city = excluded.city, state = excluded.state,
       postcode = excluded.postcode, county_fips = excluded.county_fips, lat = excluded.lat, lon = excluded.lon,
       geo_precision = excluded.geo_precision, phone = excluded.phone, website = excluded.website, email = excluded.email,
       contact_name = excluded.contact_name, contact_title = excluded.contact_title, status = excluded.status,
       verify_flag = excluded.verify_flag, chain_flag = excluded.chain_flag, codes_json = excluded.codes_json,
       codes_text = excluded.codes_text, extra_json = excluded.extra_json, last_seen_at = excluded.last_seen_at,
       stale_since = NULL
     RETURNING id`,
  );
  const insert = db.prepare(`INSERT INTO source_records(${RECORD_COLS}) VALUES (${RECORD_VALS}) RETURNING id`);
  const byId = db.prepare("SELECT * FROM source_records WHERE id = ?");
  return {
    upsertBatch: (runId, records, seenAt) =>
      records.map((r) => (upsert.get(recordParams(runId, r, seenAt)) as { id: number }).id),
    insertBatch: (runId, records) =>
      records.map((r) => {
        const { seen_at: _ignored, ...p } = recordParams(runId, r, null);
        return (insert.get(p) as { id: number }).id;
      }),
    get: (id) => {
      const r = byId.get(id) as Row | undefined;
      return r ? toRecord(r) : null;
    },
    findByKey: (sourceId, sourceKey) => {
      const r = db
        .prepare("SELECT * FROM source_records WHERE source_id = ? AND source_key = ?")
        .get(sourceId, sourceKey) as Row | undefined;
      return r ? toRecord(r) : null;
    },
    query: (q: RecordQuery) => {
      const where: string[] = [];
      const params: Row = {};
      if (q.sourceIds && q.sourceIds.length > 0) {
        where.push(`r.source_id IN (${q.sourceIds.map((_, i) => `@s${i}`).join(", ")})`);
        q.sourceIds.forEach((s, i) => {
          params[`s${i}`] = s;
        });
      }
      if (q.typeIds && q.typeIds.length > 0) {
        where.push(
          `EXISTS (SELECT 1 FROM source_record_types t WHERE t.record_id = r.id AND t.org_type_id IN (${q.typeIds.map((_, i) => `@t${i}`).join(", ")}))`,
        );
        q.typeIds.forEach((t, i) => {
          params[`t${i}`] = t;
        });
      }
      if (q.q !== undefined && q.q.trim() !== "") {
        where.push("r.id IN (SELECT rowid FROM source_records_fts WHERE source_records_fts MATCH @q)");
        params.q = q.q;
      }
      if (q.area) where.push(areaSql(q.area, params));
      if (!q.includeStale) where.push("r.stale_since IS NULL");
      if (q.afterId !== undefined) {
        where.push("r.id > @afterId");
        params.afterId = q.afterId;
      }
      params.limit = q.limit ?? 10_000;
      const sql = `SELECT r.* FROM source_records r ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY r.id LIMIT @limit`;
      return (db.prepare(sql).all(params) as Row[]).map(toRecord);
    },
    markStale: (sourceId, scope, seenSince, at) => {
      const w = scopeWhere(sourceId, scope);
      return db
        .prepare(
          `UPDATE source_records SET stale_since = @at WHERE ${w.sql} AND last_seen_at < @seenSince AND stale_since IS NULL`,
        )
        .run({ ...w.params, seenSince, at }).changes;
    },
    markStaleNotInRun: (sourceId, scope, runId, at) => {
      const w = scopeWhere(sourceId, scope);
      return db
        .prepare(
          `UPDATE source_records SET stale_since = @at WHERE ${w.sql} AND import_run_id <> @runId AND stale_since IS NULL`,
        )
        .run({ ...w.params, runId, at }).changes;
    },
    classificationInputs: (sourceId) =>
      (
        db
          .prepare("SELECT id, name, codes_json FROM source_records WHERE source_id = ? ORDER BY id")
          .all(sourceId) as Row[]
      ).map((r) => ({ id: r.id as number, name: r.name as string, codes: parse(r.codes_json, {}) })),
    hasRecords: (sourceId, area) => {
      const params: Row = { sourceId };
      const where = ["r.source_id = @sourceId", "r.stale_since IS NULL"];
      if (area) where.push(areaSql(area, params));
      return (
        db.prepare(`SELECT 1 FROM source_records r WHERE ${where.join(" AND ")} LIMIT 1`).get(params) !== undefined
      );
    },
    replaceClassification: (sourceId, rows) => {
      db.prepare(
        "DELETE FROM source_record_types WHERE via = 'mapping' AND record_id IN (SELECT id FROM source_records WHERE source_id = ?)",
      ).run(sourceId);
      const ins = db.prepare(
        "INSERT INTO source_record_types(record_id, org_type_id, via) VALUES (?, ?, 'mapping') ON CONFLICT DO NOTHING",
      );
      for (const r of rows) ins.run(r.recordId, r.orgTypeId);
    },
    setImportTypes: (rows) => {
      const ins = db.prepare(
        "INSERT INTO source_record_types(record_id, org_type_id, via) VALUES (?, ?, 'import') ON CONFLICT(record_id, org_type_id) DO UPDATE SET via = 'import'",
      );
      for (const r of rows) ins.run(r.recordId, r.orgTypeId);
    },
    typesOf: (recordId) =>
      (
        db
          .prepare("SELECT org_type_id, via FROM source_record_types WHERE record_id = ? ORDER BY org_type_id")
          .all(recordId) as Row[]
      ).map((r) => ({
        orgTypeId: r.org_type_id as string,
        via: r.via as "mapping" | "import",
      })),
    countLive: (sourceId, scope) => {
      const w = scopeWhere(sourceId, scope);
      return (
        db.prepare(`SELECT count(*) AS n FROM source_records WHERE ${w.sql} AND stale_since IS NULL`).get(w.params) as {
          n: number;
        }
      ).n;
    },
    removeScope: (sourceId, scope, at) => {
      const w = scopeWhere(sourceId, scope);
      if (scope.region !== undefined) {
        // A04 F8: a record another imported region also contains stays — re-owned by that region's newest run
        const coveredBy = `SELECT max(m.import_run_id) FROM import_run_records m JOIN import_runs i ON i.id = m.import_run_id
           WHERE m.record_id = source_records.id AND i.source_id = @sourceId AND i.status = 'succeeded'
             AND json_extract(i.scope_json, '$.region') IS NOT NULL AND json_extract(i.scope_json, '$.region') <> @region`;
        db.prepare(
          `UPDATE source_records SET import_run_id = (${coveredBy}) WHERE ${w.sql} AND (${coveredBy}) IS NOT NULL`,
        ).run(w.params);
        db.prepare(
          `DELETE FROM import_run_records WHERE import_run_id IN
             (SELECT id FROM import_runs WHERE source_id = @sourceId AND json_extract(scope_json, '$.region') = @region)`,
        ).run({ sourceId, region: scope.region });
      }
      const removed = db
        .prepare(
          `DELETE FROM source_records WHERE ${w.sql} AND NOT EXISTS (SELECT 1 FROM prospect_records pr WHERE pr.record_id = source_records.id)`,
        )
        .run(w.params).changes;
      const keptLinked = (
        db.prepare(`SELECT count(*) AS n FROM source_records WHERE ${w.sql}`).get(w.params) as { n: number }
      ).n;
      db.prepare(`UPDATE source_records SET stale_since = @at WHERE ${w.sql} AND stale_since IS NULL`).run({
        ...w.params,
        at,
      });
      return { removed, keptLinked };
    },
    linkRunRecords: (runId, recordIds) => {
      const ins = db.prepare(
        "INSERT INTO import_run_records(import_run_id, record_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
      );
      for (const id of recordIds) ins.run(runId, id);
    },
    pruneRegionRunRecords: (sourceId, region, keepRunId) => {
      db.prepare(
        `DELETE FROM import_run_records WHERE import_run_id IN
           (SELECT id FROM import_runs WHERE source_id = ? AND json_extract(scope_json, '$.region') = ? AND id <> ?)`,
      ).run(sourceId, region, keepRunId);
    },
    runRecords: (runId) =>
      (
        db
          .prepare(
            "SELECT r.* FROM import_run_records m JOIN source_records r ON r.id = m.record_id WHERE m.import_run_id = ? ORDER BY r.id",
          )
          .all(runId) as Row[]
      ).map(toRecord),
  };
}

/**
 * Area filter: with a bbox, records inside it (R*Tree prefilter, then an exact check because R*Tree stores 32-bit
 * floats); records without coordinates match by state + (city or ZIP) (spec-R203). Without a bbox: state + city/ZIP.
 */
function areaSql(area: SearchArea, params: Row): string {
  const noGeo: string[] = [];
  if (area.state) {
    noGeo.push("r.state = @areaState");
    params.areaState = area.state;
    const alt: string[] = [];
    if (area.city) {
      alt.push("lower(r.city) = @areaCity");
      params.areaCity = area.city.toLowerCase();
    }
    if (area.postcodes && area.postcodes.length > 0) {
      alt.push(`substr(r.postcode, 1, 5) IN (${area.postcodes.map((_, i) => `@zip${i}`).join(", ")})`);
      area.postcodes.forEach((z, i) => {
        params[`zip${i}`] = z;
      });
    }
    if (alt.length > 0) noGeo.push(`(${alt.join(" OR ")})`);
  }
  const noGeoSql = noGeo.length > 0 ? noGeo.join(" AND ") : "0";
  if (!area.bbox) return `(${noGeoSql})`;
  Object.assign(params, { bs: area.bbox.s, bn: area.bbox.n, bw: area.bbox.w, be: area.bbox.e });
  return `((r.id IN (SELECT id FROM source_records_geo WHERE min_lat >= @bs - 1e-4 AND max_lat <= @bn + 1e-4 AND min_lon >= @bw - 1e-4 AND max_lon <= @be + 1e-4)
     AND r.lat BETWEEN @bs AND @bn AND r.lon BETWEEN @bw AND @be) OR (r.lat IS NULL AND ${noGeoSql}))`;
}

function importRunsRepo(db: Db): ImportRunsRepo {
  return {
    start: (r) =>
      (
        db
          .prepare(
            `INSERT INTO import_runs(operation_id, source_id, kind, scope_json, request_hash, url, file_name, bytes, sha256, etag, last_modified,
               vintage, data_timestamp, mapping_json, expires_at, truncated)
             VALUES (@operationId, @sourceId, @kind, @scope, @requestHash, @url, @fileName, @bytes, @sha256, @etag, @lastModified,
               @vintage, @dataTimestamp, @mapping, @expiresAt, @truncated) RETURNING id`,
          )
          .get({
            ...r,
            scope: json(r.scope),
            mapping: r.mapping === null ? null : JSON.stringify(r.mapping),
            truncated: b(r.truncated),
          }) as { id: number }
      ).id,
    finish: (id, f, at) => {
      const s = setClause(
        { ...f, finishedAt: at },
        {
          status: "status",
          errorKind: "error_kind",
          errorMessage: "error_message",
          rowsIn: "rows_in",
          rowsUpserted: "rows_upserted",
          rowsRejected: "rows_rejected",
          rowsStale: "rows_stale",
          vintage: "vintage",
          dataTimestamp: "data_timestamp",
          bytes: "bytes",
          sha256: "sha256",
          truncated: "truncated",
          finishedAt: "finished_at",
        },
      );
      db.prepare(`UPDATE import_runs SET ${s.sql} WHERE id = @id`).run({ ...s.params, id });
    },
    get: (id) => {
      const r = db.prepare("SELECT * FROM import_runs WHERE id = ?").get(id) as Row | undefined;
      return r ? toImportRun(r) : null;
    },
    list: (f) => {
      const where: string[] = [];
      const params: Row = { limit: f.limit };
      if (f.sourceId !== undefined) {
        where.push("source_id = @sourceId");
        params.sourceId = f.sourceId;
      }
      if (f.beforeId !== undefined) {
        where.push("id < @beforeId");
        params.beforeId = f.beforeId;
      }
      const sql = `SELECT * FROM import_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT @limit`;
      return (db.prepare(sql).all(params) as Row[]).map(toImportRun);
    },
    lastSucceeded: (sourceId, scopeKey) => {
      const r = db
        .prepare(
          "SELECT * FROM import_runs WHERE source_id = ? AND status = 'succeeded' AND scope_json = ? ORDER BY id DESC LIMIT 1",
        )
        .get(sourceId, json(scopeKey)) as Row | undefined;
      return r ? toImportRun(r) : null;
    },
    cacheHit: (sourceId, requestHash, nowIso) => {
      // newest succeeded online run for the key, unexpired, whose link set is complete (review F08 hit guard)
      const r = db
        .prepare(
          `SELECT * FROM import_runs i WHERE kind = 'online_query' AND source_id = ? AND request_hash = ? AND status = 'succeeded'
             AND expires_at > ? AND (SELECT count(*) FROM import_run_records m WHERE m.import_run_id = i.id) = i.rows_upserted
           ORDER BY id DESC LIMIT 1`,
        )
        .get(sourceId, requestHash, nowIso) as Row | undefined;
      return r ? toImportRun(r) : null;
    },
    failRunning: (at) =>
      db
        .prepare(
          "UPDATE import_runs SET status = 'failed', error_kind = 'interrupted', finished_at = ? WHERE status = 'running'",
        )
        .run(at).changes,
    delete: (id) => db.prepare("DELETE FROM import_runs WHERE id = ?").run(id).changes === 1,
    latestBySha256: (sourceId, sha256) => {
      const r = db
        .prepare(
          "SELECT * FROM import_runs WHERE source_id = ? AND sha256 = ? AND status = 'succeeded' ORDER BY id DESC LIMIT 1",
        )
        .get(sourceId, sha256) as Row | undefined;
      return r ? toImportRun(r) : null;
    },
  };
}

function runsRepo(db: Db): RunsRepo {
  return {
    start: (r) =>
      (
        db
          .prepare(
            `INSERT INTO search_runs(operation_id, location_input, location_query, location_resolved_json, types_json, mode, sources_json,
               search_provider, llm_provider, llm_model, prompt_version, planned_queries)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
          )
          .get(
            r.operationId,
            r.locationInput,
            r.locationQuery,
            r.locationResolved === null ? null : JSON.stringify(r.locationResolved),
            JSON.stringify(r.types),
            r.mode,
            JSON.stringify(r.sources),
            r.searchProvider,
            r.llmProvider,
            r.llmModel,
            r.promptVersion,
            r.planned,
          ) as { id: number }
      ).id,
    finish: (id, status, f, at) => {
      const s = setClause(
        { ...f, status, finishedAt: at },
        {
          status: "status",
          finishedAt: "finished_at",
          errorKind: "error_kind",
          errorMessage: "error_message",
          planned: "planned_queries",
          suggested: "suggested_count",
          inserted: "inserted_count",
          duplicate: "duplicate_count",
          rejected: "rejected_count",
          skippedTrashed: "skipped_trashed_count",
          moreAvailable: "more_available_count",
        },
      );
      db.prepare(`UPDATE search_runs SET ${s.sql} WHERE id = @id`).run({ ...s.params, id });
    },
    setSearchProvider: (id, provider) => {
      db.prepare("UPDATE search_runs SET search_provider = ? WHERE id = ?").run(provider, id);
    },
    get: (id) => {
      const r = db.prepare("SELECT * FROM search_runs WHERE id = ?").get(id) as Row | undefined;
      return r ? toRun(r) : null;
    },
    list: (limit, before) =>
      (
        (before
          ? db
              .prepare(
                "SELECT * FROM search_runs WHERE (started_at, id) < (?, ?) ORDER BY started_at DESC, id DESC LIMIT ?",
              )
              .all(before.startedAt, before.id, limit)
          : db.prepare("SELECT * FROM search_runs ORDER BY started_at DESC, id DESC LIMIT ?").all(limit)) as Row[]
      ).map(toRun),
    failRunning: (at) =>
      db
        .prepare(
          "UPDATE search_runs SET status = 'failed', error_kind = 'interrupted', finished_at = ? WHERE status = 'running'",
        )
        .run(at).changes,
  };
}

const PROSPECT_COLS: Record<string, string> = {
  name: "name",
  type: "type",
  location: "location",
  description: "description",
  eventName: "event_name",
  eventDate: "event_date",
  eventDateText: "event_date_text",
  website: "website",
  calendarFeedUrl: "calendar_feed_url",
  mainEmail: "main_email",
  mainPhone: "main_phone",
  address: "address",
  provenance: "provenance",
  fieldSources: "field_sources_json",
  searchRunId: "search_run_id",
  status: "status",
  notes: "notes",
  deletedAt: "deleted_at",
  updatedVia: "updated_via",
};

function prospectsRepo(db: Db): ProspectsRepo {
  return {
    insertIfNew: (p, at) => {
      const r = db
        .prepare(
          `INSERT INTO prospects(name, type, location, description, event_name, event_date, event_date_text, website, calendar_feed_url,
             main_email, main_phone, address, provenance, field_sources_json, search_run_id, status, notes, dedupe_key, created_via,
             created_at, updated_at)
           VALUES (@name, @type, @location, @description, @eventName, @eventDate, @eventDateText, @website, @calendarFeedUrl,
             @mainEmail, @mainPhone, @address, @provenance, @fieldSources, @searchRunId, @status, @notes, @dedupeKey, @createdVia,
             @at, @at)
           ON CONFLICT(dedupe_key) DO NOTHING RETURNING id`,
        )
        .get({
          ...p,
          fieldSources: json(p.fieldSources),
          status: p.status ?? "new",
          notes: p.notes ?? null,
          createdVia: p.createdVia ?? "app",
          at,
        }) as { id: number } | undefined;
      return r ? r.id : null;
    },
    findByDedupeKey: (key) => {
      const r = db.prepare("SELECT id, name, deleted_at FROM prospects WHERE dedupe_key = ?").get(key) as
        | Row
        | undefined;
      return r ? { id: r.id as number, name: r.name as string, deletedAt: str(r.deleted_at) } : null;
    },
    get: (id, opts = {}) => {
      const r = db.prepare("SELECT * FROM prospects WHERE id = ?").get(id) as Row | undefined;
      if (!r) return null;
      const p = toProspect(r);
      return p.deletedAt !== null && !opts.includeTrashed ? null : p;
    },
    list: (f) => {
      const where: string[] = [];
      const params: Row = { limit: f.limit };
      const trashed = f.trashed ?? "exclude";
      if (trashed === "exclude") where.push("deleted_at IS NULL");
      if (trashed === "only") where.push("deleted_at IS NOT NULL");
      if (f.status) {
        where.push("status = @status");
        params.status = f.status;
      }
      if (f.type) {
        where.push("type = @type");
        params.type = f.type;
      }
      if (f.q && f.q.trim() !== "") {
        // spec-R091: case-insensitive substring over name, location, description and notes
        where.push(
          "(name LIKE @q ESCAPE '\\' OR location LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\' OR notes LIKE @q ESCAPE '\\')",
        );
        params.q = `%${f.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      }
      if (f.before) {
        where.push("(created_at, id) < (@bAt, @bId)");
        params.bAt = f.before.createdAt;
        params.bId = f.before.id;
      }
      const sql = `SELECT * FROM prospects ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT @limit`;
      return (db.prepare(sql).all(params) as Row[]).map(toProspect);
    },
    stats: () => {
      const out: Record<ProspectStatus, number> = {
        new: 0,
        researching: 0,
        contacted: 0,
        qualified: 0,
        converted: 0,
        lost: 0,
      };
      for (const r of db
        .prepare("SELECT status, count(*) AS n FROM prospects WHERE deleted_at IS NULL GROUP BY status")
        .all() as Row[]) {
        out[r.status as ProspectStatus] = r.n as number;
      }
      return out;
    },
    update: (id, patch, at) => {
      const s = setClause(patch, PROSPECT_COLS);
      if (!s.sql) return db.prepare("SELECT 1 FROM prospects WHERE id = ?").get(id) !== undefined;
      return (
        db.prepare(`UPDATE prospects SET ${s.sql}, updated_at = @at WHERE id = @id`).run({ ...s.params, id, at })
          .changes === 1
      );
    },
    trash: (id, at) =>
      db
        .prepare("UPDATE prospects SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
        .run(at, at, id).changes === 1,
    restore: (id, at) =>
      db
        .prepare("UPDATE prospects SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL")
        .run(at, id).changes === 1,
    purge: (id) => db.prepare("DELETE FROM prospects WHERE id = ? AND deleted_at IS NOT NULL").run(id).changes === 1,
    purgeTrashedBefore: (cutoff) =>
      db.prepare("DELETE FROM prospects WHERE deleted_at IS NOT NULL AND deleted_at < ?").run(cutoff).changes,
    linkRecords: (prospectId, links, at) => {
      const ins = db.prepare(
        "INSERT INTO prospect_records(prospect_id, record_id, role, linked_at) VALUES (?, ?, ?, ?) ON CONFLICT(prospect_id, record_id) DO NOTHING",
      );
      for (const l of links) ins.run(prospectId, l.recordId, l.role, at);
    },
    sourcesOf: (prospectId) =>
      (db.prepare("SELECT * FROM prospect_sources WHERE prospect_id = ? ORDER BY id").all(prospectId) as Row[]).map(
        (r) => ({
          id: r.id as number,
          prospectId: r.prospect_id as number,
          searchRunId: (r.search_run_id as number | null) ?? null,
          url: r.url as string,
          title: str(r.title),
          snippet: str(r.snippet),
          kind: r.kind as string,
          provider: r.provider as string,
          retrievedAt: r.retrieved_at as string,
        }),
      ),
    recordsOf: (prospectId) =>
      (
        db
          .prepare(
            `SELECT pr.record_id, pr.role, pr.linked_at, sr.source_id, sr.source_key FROM prospect_records pr
             JOIN source_records sr ON sr.id = pr.record_id WHERE pr.prospect_id = ?
             ORDER BY pr.role = 'primary' DESC, pr.record_id`,
          )
          .all(prospectId) as Row[]
      ).map((r) => ({
        recordId: r.record_id as number,
        role: r.role as "primary" | "merged",
        sourceId: r.source_id as SourceId,
        sourceKey: r.source_key as string,
        linkedAt: r.linked_at as string,
      })),
    linkedProspects: (recordIds) => {
      if (recordIds.length === 0) return [];
      const out: { recordId: number; prospectId: number; role: "primary" | "merged" }[] = [];
      const q = db.prepare("SELECT prospect_id, role FROM prospect_records WHERE record_id = ? ORDER BY prospect_id");
      for (const id of recordIds) {
        for (const r of q.all(id) as Row[])
          out.push({ recordId: id, prospectId: r.prospect_id as number, role: r.role as "primary" | "merged" });
      }
      return out;
    },
    createdByImportRun: (runId) =>
      (
        db
          .prepare(
            `SELECT pr.prospect_id FROM prospect_records pr JOIN source_records sr ON sr.id = pr.record_id
             WHERE pr.role = 'primary' AND sr.import_run_id = ? ORDER BY pr.prospect_id`,
          )
          .all(runId) as Row[]
      ).map((r) => r.prospect_id as number),
    remove: (id) => db.prepare("DELETE FROM prospects WHERE id = ?").run(id).changes === 1,
    addSources: (prospectId, searchRunId, sources) => {
      const ins = db.prepare(
        `INSERT INTO prospect_sources(prospect_id, search_run_id, url, title, snippet, kind, provider, retrieved_at)
         VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(prospect_id, url) DO NOTHING`,
      );
      for (const s of sources)
        ins.run(prospectId, searchRunId, s.url, s.title, s.snippet, s.kind, s.provider, s.retrievedAt);
    },
    moveSources: (fromId, toId) => {
      const moved = db
        .prepare("UPDATE OR IGNORE prospect_sources SET prospect_id = ? WHERE prospect_id = ?")
        .run(toId, fromId).changes;
      // the rows left behind are urls the target already has: ignored (the target's evidence wins)
      db.prepare("DELETE FROM prospect_sources WHERE prospect_id = ?").run(fromId);
      return moved;
    },
    moveRecords: (fromId, toId, at) => {
      const added = db
        .prepare(
          `INSERT INTO prospect_records(prospect_id, record_id, role, linked_at)
           SELECT ?, record_id, 'merged', ? FROM prospect_records WHERE prospect_id = ? ORDER BY record_id
           ON CONFLICT(prospect_id, record_id) DO NOTHING`,
        )
        .run(toId, at, fromId).changes;
      db.prepare("DELETE FROM prospect_records WHERE prospect_id = ?").run(fromId);
      return added;
    },
  };
}

function contactsRepo(db: Db): ContactsRepo {
  const one = (sql: string, ...p: unknown[]) => {
    const r = db.prepare(sql).get(...p) as Row | undefined;
    return r ? toContact(r) : null;
  };
  return {
    listFor: (pid) =>
      (db.prepare("SELECT * FROM contacts WHERE prospect_id = ? ORDER BY is_primary DESC, id").all(pid) as Row[]).map(
        toContact,
      ),
    get: (id) => one("SELECT * FROM contacts WHERE id = ?", id),
    findByKey: (pid, key) => one("SELECT * FROM contacts WHERE prospect_id = ? AND dedupe_key = ?", pid, key),
    insert: (c, at) =>
      (
        db
          .prepare(
            `INSERT INTO contacts(prospect_id, name, title, email, phone, provenance, source_url, verified, is_primary, notes, dedupe_key,
               created_via, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
          )
          .get(
            c.prospectId,
            c.name,
            c.title,
            c.email,
            c.phone,
            c.provenance,
            c.sourceUrl,
            b(c.verified),
            b(c.isPrimary),
            c.notes,
            c.dedupeKey,
            c.createdVia ?? "app",
            at,
            at,
          ) as {
          id: number;
        }
      ).id,
    fillNulls: (id, patch, at) => {
      const cols: Record<string, string> = { title: "title", email: "email", phone: "phone", sourceUrl: "source_url" };
      const parts: string[] = [];
      const params: Row = { id, at };
      for (const [k, v] of Object.entries(patch)) {
        const col = cols[k];
        if (!col || v === null || v === undefined) continue;
        parts.push(`${col} = coalesce(${col}, @${k})`);
        params[k] = v;
      }
      if (parts.length === 0) return false;
      const before = one("SELECT * FROM contacts WHERE id = ?", id);
      db.prepare(`UPDATE contacts SET ${parts.join(", ")} WHERE id = @id`).run(params);
      const after = one("SELECT * FROM contacts WHERE id = ?", id);
      const changed = JSON.stringify(before) !== JSON.stringify(after);
      if (changed) db.prepare("UPDATE contacts SET updated_at = ? WHERE id = ?").run(at, id);
      return changed;
    },
    update: (id, patch, at) => {
      const s = setClause(patch, {
        name: "name",
        title: "title",
        email: "email",
        phone: "phone",
        provenance: "provenance",
        sourceUrl: "source_url",
        verified: "verified",
        isPrimary: "is_primary",
        notes: "notes",
        dedupeKey: "dedupe_key",
        updatedVia: "updated_via",
      });
      if (!s.sql) return db.prepare("SELECT 1 FROM contacts WHERE id = ?").get(id) !== undefined;
      return (
        db.prepare(`UPDATE contacts SET ${s.sql}, updated_at = @at WHERE id = @id`).run({ ...s.params, id, at })
          .changes === 1
      );
    },
    delete: (id) => db.prepare("DELETE FROM contacts WHERE id = ?").run(id).changes === 1,
    setPrimary: (pid, cid, at) => {
      db.prepare(
        "UPDATE contacts SET is_primary = 0, updated_at = ? WHERE prospect_id = ? AND is_primary = 1 AND id <> ?",
      ).run(at, pid, cid);
      db.prepare("UPDATE contacts SET is_primary = 1, updated_at = ? WHERE prospect_id = ? AND id = ?").run(
        at,
        pid,
        cid,
      );
    },
    move: (id, toPid, isPrimary, at) =>
      db
        .prepare("UPDATE contacts SET prospect_id = ?, is_primary = ?, updated_at = ? WHERE id = ?")
        .run(toPid, b(isPrimary), at, id).changes === 1,
  };
}

function outreachRepo(db: Db): OutreachRepo {
  return {
    listFor: (pid) =>
      (
        db.prepare("SELECT * FROM outreach WHERE prospect_id = ? ORDER BY created_at DESC, id DESC").all(pid) as Row[]
      ).map(toOutreach),
    get: (id) => {
      const r = db.prepare("SELECT * FROM outreach WHERE id = ?").get(id) as Row | undefined;
      return r ? toOutreach(r) : null;
    },
    insert: (o, at) =>
      (
        db
          .prepare(
            `INSERT INTO outreach(prospect_id, contact_id, recipient_name, recipient_email, subject, body, origin, prompt_version, notes,
               created_via, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
          )
          .get(
            o.prospectId,
            o.contactId,
            o.recipientName,
            o.recipientEmail,
            o.subject,
            o.body,
            o.origin,
            o.promptVersion,
            o.notes,
            o.createdVia ?? "app",
            at,
            at,
          ) as {
          id: number;
        }
      ).id,
    update: (id, patch, at) => {
      const s = setClause(patch, {
        subject: "subject",
        body: "body",
        notes: "notes",
        status: "status",
        sentAt: "sent_at",
        updatedVia: "updated_via",
      });
      if (!s.sql) return db.prepare("SELECT 1 FROM outreach WHERE id = ?").get(id) !== undefined;
      return (
        db.prepare(`UPDATE outreach SET ${s.sql}, updated_at = @at WHERE id = @id`).run({ ...s.params, id, at })
          .changes === 1
      );
    },
    delete: (id) => db.prepare("DELETE FROM outreach WHERE id = ?").run(id).changes === 1,
    moveAll: (fromPid, toPid, at) =>
      db.prepare("UPDATE outreach SET prospect_id = ?, updated_at = ? WHERE prospect_id = ?").run(toPid, at, fromPid)
        .changes,
    repointContact: (fromCid, toCid, at) =>
      db.prepare("UPDATE outreach SET contact_id = ?, updated_at = ? WHERE contact_id = ?").run(toCid, at, fromCid)
        .changes,
  };
}

function usageRepo(db: Db): UsageRepo {
  return {
    insert: (e, at) => {
      db.prepare(
        `INSERT INTO api_usage(operation_id, operation_kind, service, provider, outcome, prospect_id, search_run_id, input_tokens, output_tokens,
           duration_ms, bytes, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        e.operationId,
        e.operationKind,
        e.service,
        e.provider,
        e.outcome,
        e.prospectId ?? null,
        e.searchRunId ?? null,
        e.inputTokens ?? null,
        e.outputTokens ?? null,
        e.durationMs ?? null,
        e.bytes ?? null,
        at,
      );
    },
    meter: (service, provider, sinceIso) => {
      const r = db
        .prepare(
          "SELECT count(*) AS n, coalesce(sum(bytes), 0) AS bytes FROM api_usage WHERE service = ? AND provider = ? AND at > ? AND outcome <> 'skipped_budget'",
        )
        .get(service, provider, sinceIso) as { n: number; bytes: number };
      return { requests: r.n, bytes: r.bytes };
    },
    forOperation: (operationId) =>
      (db.prepare("SELECT * FROM api_usage WHERE operation_id = ? ORDER BY id").all(operationId) as Row[]).map(toUsage),
    between: (sinceIso, untilIso) =>
      (
        db.prepare("SELECT * FROM api_usage WHERE at >= ? AND at < ? ORDER BY at, id").all(sinceIso, untilIso) as Row[]
      ).map(toUsage),
  };
}

function toCsvMapping(r: Row): CsvMappingRow {
  return {
    id: r.id as number,
    name: r.name as string,
    headerFingerprint: r.header_fingerprint as string,
    mapping: parse(r.mapping_json, {}),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function csvMappingsRepo(db: Db): CsvMappingsRepo {
  return {
    get: (fp) => {
      const r = db.prepare("SELECT * FROM csv_mappings WHERE header_fingerprint = ?").get(fp) as Row | undefined;
      return r ? toCsvMapping(r) : null;
    },
    save: (name, fp, mapping) =>
      (
        db
          .prepare(
            `INSERT INTO csv_mappings(name, header_fingerprint, mapping_json) VALUES (?, ?, ?)
             ON CONFLICT(header_fingerprint) DO UPDATE SET name = excluded.name, mapping_json = excluded.mapping_json,
               updated_at = ${NOW_SQL} RETURNING id`,
          )
          .get(name, fp, JSON.stringify(mapping)) as { id: number }
      ).id,
    list: () => (db.prepare("SELECT * FROM csv_mappings ORDER BY name, id").all() as Row[]).map(toCsvMapping),
  };
}

function toUsage(r: Row): UsageEntry & { at: string } {
  return {
    operationId: r.operation_id as string,
    operationKind: r.operation_kind as never,
    service: r.service as never,
    provider: r.provider as string,
    outcome: r.outcome as never,
    prospectId: (r.prospect_id as number | null) ?? null,
    searchRunId: (r.search_run_id as number | null) ?? null,
    inputTokens: (r.input_tokens as number | null) ?? null,
    outputTokens: (r.output_tokens as number | null) ?? null,
    durationMs: (r.duration_ms as number | null) ?? null,
    bytes: (r.bytes as number | null) ?? null,
    at: r.at as string,
  };
}

export function createRepos(db: Db): UnitOfWork {
  return {
    config: configRepo(db),
    catalogue: catalogueRepo(db),
    sources: sourcesRepo(db),
    records: recordsRepo(db),
    importRuns: importRunsRepo(db),
    runs: runsRepo(db),
    prospects: prospectsRepo(db),
    contacts: contactsRepo(db),
    outreach: outreachRepo(db),
    usage: usageRepo(db),
    csvMappings: csvMappingsRepo(db),
  };
}
