// A05 spec-M51 mcp/schemas — the zod shapes of the MCP tools (§5, §8): the result envelope (success and error), the
// shared row shapes (§8.3: ProspectSummary, ProspectDetail, ContactRow and OutreachRow with `createdVia`), the plan,
// projections from the store rows (explicit field lists, so a column added to a row never leaks into a result
// unannounced), and the JSON Schema the SDK advertises: zod's 2020-12 output, compacted without changing its meaning
// (safe-integer bounds dropped, `anyOf [T, null]` → `type: [T, "null"]`, no `$schema` — 2020-12 is the MCP default
// dialect) because every byte of `tools/list` is read by the client's model (D061 ruling 2).
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CONTACT_PROVENANCES,
  CREATED_VIA,
  ERROR_KINDS,
  OUTREACH_ORIGINS,
  OUTREACH_STATUSES,
  PROSPECT_PROVENANCES,
  PROSPECT_STATUSES,
  RECORD_STATUSES,
  RUN_MODES,
  RUN_STATUSES,
} from "../domain/model/index.js";
import type { TypeCoverage } from "../domain/planner/index.js";
import type {
  ContactRow,
  ImportRunRow,
  OutreachRow,
  ProspectRecordLink,
  ProspectRow,
  ProspectSourceRow,
  SearchRunRow,
} from "../ports/store.js";
import type { CsvPreview } from "../services/csv-import/index.js";
import type { MergeReport } from "../services/merge/index.js";
import type { RecordView, SourceView } from "../services/sources/index.js";

// ---------------------------------------------------------------- JSON Schema for the SDK

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Semantics-preserving compaction of zod's 2020-12 output (see the header). Exported for the tests. */
export function compactJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((n) => compactJsonSchema(n));
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$schema") continue;
    // `properties` / `$defs` hold schemas keyed by name: compact the values, keep the keys
    if ((k === "properties" || k === "$defs") && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, compactJsonSchema(pv)]));
      continue;
    }
    out[k] = compactJsonSchema(v);
  }
  if (out.type === "integer") {
    if (out.minimum === -MAX_SAFE) delete out.minimum;
    if (out.maximum === MAX_SAFE) delete out.maximum;
  }
  const pn = out.propertyNames as Record<string, unknown> | undefined;
  if (pn && Object.keys(pn).length === 1 && pn.type === "string") delete out.propertyNames;
  const any = out.anyOf;
  if (Array.isArray(any) && any.length === 2 && Object.keys(out).length === 1) {
    const [a, b] = any as Record<string, unknown>[];
    const nullFirst = a?.type === "null" && Object.keys(a).length === 1;
    const nullSecond = b?.type === "null" && Object.keys(b).length === 1;
    const other = nullFirst ? b : nullSecond ? a : null;
    if (other && typeof other.type === "string" && other.const === undefined && other.$ref === undefined) {
      const merged: Record<string, unknown> = { ...other, type: [other.type, "null"] };
      if (Array.isArray(other.enum)) merged.enum = [...other.enum, null];
      return merged;
    }
  }
  return out;
}

/** zod → the compact 2020-12 JSON Schema the SDK lists (input or output view). */
export function jsonSchemaOf(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  return compactJsonSchema(z.toJSONSchema(schema, { target: "draft-2020-12", io })) as Record<string, unknown>;
}

/**
 * The tool's `inputSchema` as the SDK sees it: the zod JSON Schema for `tools/list`, but a validator that lets every
 * argument object through — the handler validates with the same zod schema and answers a failure with the §6
 * envelope (`validation`, exit code 2) as a tool execution error. The SDK's own input validation would answer with a
 * bare text error instead (measured on 2.4.0).
 */
export function listedInput(schema: z.ZodType): StandardSchemaWithJSON {
  const json = jsonSchemaOf(schema, "input");
  return {
    "~standard": {
      version: 1,
      vendor: "customer-finder",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => json, output: () => json },
    },
  } as StandardSchemaWithJSON;
}

/** The tool's `outputSchema`: zod validation (the SDK checks successes with it) and the compact JSON Schema. */
export function listedOutput(schema: z.ZodType): StandardSchemaWithJSON {
  const json = jsonSchemaOf(schema, "output");
  return {
    "~standard": {
      version: 1,
      vendor: "zod",
      validate: (value: unknown) => schema["~standard"].validate(value),
      jsonSchema: { input: () => json, output: () => json },
    },
  } as StandardSchemaWithJSON;
}

// ---------------------------------------------------------------- primitives

const str = z.string();
const nstr = z.string().nullable();
const int = z.number().int();
const nint = z.number().int().nullable();
const num = z.number();
const nnum = z.number().nullable();
const strs = z.array(z.string());

/** Positive ids (store rows). */
export const IdSchema = z.number().int().min(1);

// ---------------------------------------------------------------- envelope (§5, §6)

export const AttributionSchema = z.strictObject({
  source: str,
  text: str,
  url: nstr,
  licence: str,
  data_timestamp: nstr,
});
export type Attribution = z.infer<typeof AttributionSchema>;

export const FieldErrorSchema = z.strictObject({ path: str, message: str });

export const ErrorBodySchema = z.strictObject({
  kind: z.enum(ERROR_KINDS),
  message: str,
  fields: z.array(FieldErrorSchema).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  exitCode: int,
  httpStatus: int,
  operationId: str.optional(),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

/** Review R18: `untrusted` = RFC 6901 pointers into `error` (message, details, field messages). */
export const ErrorEnvelopeSchema = z.strictObject({ ok: z.literal(false), error: ErrorBodySchema, untrusted: strs });

/** Every tool's output schema: `{ok: true, data, untrusted, attribution, warnings}` or the §6 error. */
export function envelopeSchema<D extends z.ZodType>(data: D) {
  return z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      data,
      untrusted: strs,
      attribution: z.array(AttributionSchema),
      warnings: strs,
    }),
    ErrorEnvelopeSchema,
  ]);
}

/** Opaque list cursor (§5 Pagination): the existing `before {…, id}` key, base64url-encoded. */
export const CursorSchema = z.string().min(1).max(200);
export const LimitSchema = z.number().int().min(1).max(200).default(50);

// ---------------------------------------------------------------- locations

export const ResolvedLocationSchema = z.strictObject({
  osm_type: z.string().max(20),
  osm_id: z.number().int(),
  display_name: z.string().max(500),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  short_name: z.string().max(300),
  boundingbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  state_code: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullable(),
});

// ---------------------------------------------------------------- prospects (§8.3)

export const ProspectSummarySchema = z.strictObject({
  id: int,
  name: str,
  type: str,
  status: z.enum(PROSPECT_STATUSES),
  location: nstr,
  website: nstr,
  mainEmail: nstr,
  mainPhone: nstr,
  provenance: z.enum(PROSPECT_PROVENANCES),
  fieldSources: z.record(z.string(), z.string()),
  trashed: z.boolean(),
  createdAt: str,
  updatedAt: str,
});

export function prospectSummary(p: ProspectRow): z.infer<typeof ProspectSummarySchema> {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    status: p.status,
    location: p.location,
    website: p.website,
    mainEmail: p.mainEmail,
    mainPhone: p.mainPhone,
    provenance: p.provenance,
    fieldSources: { ...p.fieldSources },
    trashed: p.deletedAt !== null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export const ProspectRowSchema = z.strictObject({
  id: int,
  name: str,
  type: str,
  status: z.enum(PROSPECT_STATUSES),
  location: nstr,
  description: nstr,
  eventName: nstr,
  eventDate: nstr,
  eventDateText: nstr,
  website: nstr,
  calendarFeedUrl: nstr,
  mainEmail: nstr,
  mainPhone: nstr,
  address: nstr,
  notes: nstr,
  provenance: z.enum(PROSPECT_PROVENANCES),
  fieldSources: z.record(z.string(), z.string()),
  searchRunId: nint,
  createdVia: z.enum(CREATED_VIA),
  /** PR #2 review P2-2: who edited the row last (null = not edited since written). */
  updatedVia: z.enum(CREATED_VIA).nullable(),
  deletedAt: nstr,
  createdAt: str,
  updatedAt: str,
});

export function prospectRow(p: ProspectRow): z.infer<typeof ProspectRowSchema> {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    status: p.status,
    location: p.location,
    description: p.description,
    eventName: p.eventName,
    eventDate: p.eventDate,
    eventDateText: p.eventDateText,
    website: p.website,
    calendarFeedUrl: p.calendarFeedUrl,
    mainEmail: p.mainEmail,
    mainPhone: p.mainPhone,
    address: p.address,
    notes: p.notes,
    provenance: p.provenance,
    fieldSources: { ...p.fieldSources },
    searchRunId: p.searchRunId,
    createdVia: p.createdVia,
    updatedVia: p.updatedVia,
    deletedAt: p.deletedAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export const ContactRowSchema = z.strictObject({
  id: int,
  prospectId: int,
  name: str,
  title: nstr,
  email: nstr,
  phone: nstr,
  provenance: z.enum(CONTACT_PROVENANCES),
  sourceUrl: nstr,
  verified: z.boolean(),
  isPrimary: z.boolean(),
  notes: nstr,
  createdVia: z.enum(CREATED_VIA),
  /** PR #2 review P2-2: who edited the row last (null = not edited since written). */
  updatedVia: z.enum(CREATED_VIA).nullable(),
  createdAt: str,
  updatedAt: str,
});

export function contactRow(c: ContactRow): z.infer<typeof ContactRowSchema> {
  return {
    id: c.id,
    prospectId: c.prospectId,
    name: c.name,
    title: c.title,
    email: c.email,
    phone: c.phone,
    provenance: c.provenance,
    sourceUrl: c.sourceUrl,
    verified: c.verified,
    isPrimary: c.isPrimary,
    notes: c.notes,
    createdVia: c.createdVia,
    updatedVia: c.updatedVia,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

export const OutreachRowSchema = z.strictObject({
  id: int,
  prospectId: int,
  contactId: nint,
  recipientName: nstr,
  recipientEmail: nstr,
  subject: nstr,
  body: nstr,
  status: z.enum(OUTREACH_STATUSES),
  origin: z.enum(OUTREACH_ORIGINS),
  promptVersion: nstr,
  sentAt: nstr,
  notes: nstr,
  createdVia: z.enum(CREATED_VIA),
  /** PR #2 review P2-2: who edited the row last (null = not edited since written). */
  updatedVia: z.enum(CREATED_VIA).nullable(),
  createdAt: str,
  updatedAt: str,
});

export function outreachRow(o: OutreachRow): z.infer<typeof OutreachRowSchema> {
  return {
    id: o.id,
    prospectId: o.prospectId,
    contactId: o.contactId,
    recipientName: o.recipientName,
    recipientEmail: o.recipientEmail,
    subject: o.subject,
    body: o.body,
    status: o.status,
    origin: o.origin,
    promptVersion: o.promptVersion,
    sentAt: o.sentAt,
    notes: o.notes,
    createdVia: o.createdVia,
    updatedVia: o.updatedVia,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

export const ProspectSourceRowSchema = z.strictObject({
  id: int,
  url: str,
  title: nstr,
  snippet: nstr,
  kind: str,
  provider: str,
  searchRunId: nint,
  retrievedAt: str,
});

export function prospectSourceRow(s: ProspectSourceRow): z.infer<typeof ProspectSourceRowSchema> {
  return {
    id: s.id,
    url: s.url,
    title: s.title,
    snippet: s.snippet,
    kind: s.kind,
    provider: s.provider,
    searchRunId: s.searchRunId,
    retrievedAt: s.retrievedAt,
  };
}

export const ProspectRecordLinkSchema = z.strictObject({
  recordId: int,
  role: z.enum(["primary", "merged"]),
  sourceId: str,
  sourceKey: str,
  linkedAt: str,
});

export function recordLink(l: ProspectRecordLink): z.infer<typeof ProspectRecordLinkSchema> {
  return { recordId: l.recordId, role: l.role, sourceId: l.sourceId, sourceKey: l.sourceKey, linkedAt: l.linkedAt };
}

export const ProspectDetailSchema = z.strictObject({
  prospect: ProspectRowSchema,
  contacts: z.array(ContactRowSchema),
  outreach: z.array(OutreachRowSchema),
  sources: z.array(ProspectSourceRowSchema),
  records: z.array(ProspectRecordLinkSchema),
});

// ---------------------------------------------------------------- records (`records_search`)

const CodeValue = z.union([z.string(), z.number()]);

export const RecordRowSchema = z.strictObject({
  id: int,
  sourceId: str,
  sourceKey: str,
  name: str,
  altNames: strs,
  street: nstr,
  city: nstr,
  state: nstr,
  postcode: nstr,
  lat: nnum,
  lon: nnum,
  phone: nstr,
  website: nstr,
  email: nstr,
  contactName: nstr,
  contactTitle: nstr,
  status: z.enum(RECORD_STATUSES),
  chain: z.boolean(),
  codes: z.record(z.string(), CodeValue),
  types: strs,
  badges: strs,
  osm: z.strictObject({ label: str, url: str }).nullable(),
  statement: str,
  linkedProspectId: nint,
  stale: z.boolean(),
  lastSeenAt: str,
});

export function recordRow(r: RecordView): z.infer<typeof RecordRowSchema> {
  return {
    id: r.id,
    sourceId: r.sourceId,
    sourceKey: r.sourceKey,
    name: r.name,
    altNames: [...(r.altNames ?? [])],
    street: r.street ?? null,
    city: r.city ?? null,
    state: r.state ?? null,
    postcode: r.postcode ?? null,
    lat: r.lat ?? null,
    lon: r.lon ?? null,
    phone: r.phone ?? null,
    website: r.website ?? null,
    email: r.email ?? null,
    contactName: r.contactName ?? null,
    contactTitle: r.contactTitle ?? null,
    status: r.status,
    chain: r.chainFlag,
    codes: { ...r.codes },
    types: [...r.types],
    badges: [...r.badges],
    osm: r.osm ? { label: r.osm.label, url: r.osm.url } : null,
    statement: r.statement.text,
    linkedProspectId: r.linkedProspectId,
    stale: r.staleSince !== null,
    lastSeenAt: r.lastSeenAt,
  };
}

// ---------------------------------------------------------------- coverage, sources, types

export const TypeCoverageSchema = z.strictObject({
  typeId: str,
  label: str,
  coverageNote: nstr,
  status: z.enum(["ready", "not_ready", "no_mapping"]),
  sources: z.array(z.strictObject({ sourceId: str, status: str })),
  message: nstr,
  actions: strs,
  notes: strs,
});

export function typeCoverage(c: TypeCoverage): z.infer<typeof TypeCoverageSchema> {
  return {
    typeId: c.typeId,
    label: c.label,
    coverageNote: c.coverageNote,
    status: c.status,
    sources: c.sources.map((s) => ({ sourceId: s.sourceId, status: s.status })),
    message: c.message ?? null,
    actions: [...c.actions],
    notes: [...(c.notes ?? [])],
  };
}

export const SourceItemSchema = z.strictObject({
  id: str,
  kind: str,
  title: str,
  publisher: str,
  licence: str,
  attributionText: nstr,
  attributionUrl: nstr,
  network: z.enum(["none", "configured_endpoint", "fixed_host"]),
  optIn: z.boolean(),
  optedIn: z.boolean(),
  enabled: z.boolean(),
  precedence: int,
  disclosure: nstr,
  classificationPending: z.boolean(),
  scopes: z.array(
    z.strictObject({
      scope: z.record(z.string(), z.unknown()),
      vintage: nstr,
      importRunId: int,
      finishedAt: nstr,
      records: int,
    }),
  ),
});

export function sourceItem(s: SourceView, records: (scope: Record<string, unknown>) => number) {
  return {
    id: s.id,
    kind: s.kind,
    title: s.title,
    publisher: s.publisher,
    licence: s.licence,
    attributionText: s.attributionText,
    attributionUrl: s.attributionUrl,
    network: s.network,
    optIn: s.optIn,
    optedIn: s.optedIn,
    enabled: s.enabled,
    precedence: s.precedence,
    disclosure: s.disclosure ?? null,
    classificationPending: s.classificationPending,
    scopes: s.scopes.map((x) => ({
      scope: { ...x.scope },
      vintage: x.vintage,
      importRunId: x.importRunId,
      finishedAt: x.finishedAt,
      records: records(x.scope),
    })),
  } satisfies z.infer<typeof SourceItemSchema>;
}

export const TypeItemSchema = z.strictObject({
  id: str,
  label: str,
  plural: str,
  enabled: z.boolean(),
  origin: z.enum(["seed", "user", "suggested"]),
  templates: int,
});

// ---------------------------------------------------------------- runs

const SpendSchema = z.strictObject({ requests: int, inputTokens: int, outputTokens: int });

export const DiscoveryRunSchema = z.strictObject({
  run: z.literal("discovery"),
  id: int,
  mode: z.enum(RUN_MODES),
  status: z.enum(RUN_STATUSES),
  locationInput: str,
  locationQuery: str,
  types: strs,
  sources: strs,
  searchProvider: nstr,
  llmProvider: nstr,
  llmModel: nstr,
  counts: z.record(z.string(), int),
  errorKind: nstr,
  errorMessage: nstr,
  startedAt: str,
  finishedAt: nstr,
  spend: SpendSchema,
});

export function discoveryRun(
  r: SearchRunRow & { spend: { requests: number; inputTokens: number; outputTokens: number } },
): z.infer<typeof DiscoveryRunSchema> {
  return {
    run: "discovery",
    id: r.id,
    mode: r.mode,
    status: r.status,
    locationInput: r.locationInput,
    locationQuery: r.locationQuery,
    types: [...r.types],
    sources: [...r.sources],
    searchProvider: r.searchProvider,
    llmProvider: r.llmProvider,
    llmModel: r.llmModel,
    counts: { ...r.counts },
    errorKind: r.errorKind,
    errorMessage: r.errorMessage,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    spend: { requests: r.spend.requests, inputTokens: r.spend.inputTokens, outputTokens: r.spend.outputTokens },
  };
}

export const ImportRunSchema = z.strictObject({
  run: z.literal("import"),
  id: int,
  sourceId: str,
  importKind: str,
  status: str,
  scope: z.record(z.string(), z.unknown()),
  vintage: nstr,
  fileName: nstr,
  rowsIn: int,
  rowsUpserted: int,
  rowsRejected: int,
  rowsStale: int,
  truncated: z.boolean(),
  errorKind: nstr,
  errorMessage: nstr,
  startedAt: str,
  finishedAt: nstr,
});

export function importRun(r: ImportRunRow): z.infer<typeof ImportRunSchema> {
  return {
    run: "import",
    id: r.id,
    sourceId: r.sourceId,
    importKind: r.kind,
    status: r.status,
    scope: { ...r.scope },
    vintage: r.vintage,
    fileName: r.fileName,
    rowsIn: r.rowsIn,
    rowsUpserted: r.rowsUpserted,
    rowsRejected: r.rowsRejected,
    rowsStale: r.rowsStale,
    truncated: r.truncated,
    errorKind: r.errorKind,
    errorMessage: r.errorMessage,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

// ---------------------------------------------------------------- plan (§8.1)

export const EstimateSchema = z.strictObject({
  searchCalls: int,
  onlineSourceCalls: int,
  maxEnrichmentSearches: int,
  maxFetches: int,
  llmCalls: int,
  total: int,
});

export const DestinationSchema = z.strictObject({
  host: str,
  egressClass: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  purpose: str,
  /** `null`: decided by what the host publishes at run time (a dataset's file list). */
  maxRequests: nint,
  sends: strs,
});

export const PLAN_ACTIONS = ["geocode", "discover", "contacts_find", "datasets_import", "osm_import"] as const;

export const PlanSchema = z.strictObject({
  action: z.enum(PLAN_ACTIONS),
  planToken: nstr,
  expiresAt: nstr,
  needsConsent: z.boolean(),
  destinations: z.array(DestinationSchema),
  estimate: EstimateSchema,
  coverage: z.array(TypeCoverageSchema).optional(),
  warnings: strs,
});

// ---------------------------------------------------------------- operations (§8.3; MS21d fills them)

export const OperationReportSchema = z.strictObject({
  status: z.enum(["succeeded", "empty", "failed", "cancelled", "needs_confirmation"]),
  counts: z.record(z.string(), num),
  steps: z.array(z.strictObject({ step: str, outcome: str, message: str })),
  warnings: strs,
  error: z.strictObject({ kind: z.enum(ERROR_KINDS), message: str }).optional(),
});

export const OperationStateSchema = z.strictObject({
  operationId: str,
  kind: str,
  status: z.enum(["running", "succeeded", "empty", "failed", "cancelled", "needs_confirmation"]),
  progress: z.array(z.strictObject({ event: str, data: z.record(z.string(), z.unknown()).nullable() })),
  report: OperationReportSchema.optional(),
  value: z.unknown().optional(),
  followUpPlanToken: str.optional(),
});

// ---------------------------------------------------------------- local writes (§8.2, MS21c)

/**
 * §5 batch shape: one result per input item, in input order — `{index, ok: true, value}` or `{index, ok: false,
 * error}` with the §6 error body — plus the counts. A partial failure is not `isError`.
 */
export function batchSchema<V extends z.ZodType>(value: V) {
  return z.strictObject({
    results: z.array(
      z.discriminatedUnion("ok", [
        z.strictObject({ index: int, ok: z.literal(true), value }),
        z.strictObject({ index: int, ok: z.literal(false), error: ErrorBodySchema }),
      ]),
    ),
    succeeded: int,
    failed: int,
  });
}

export type BatchItemResult<V> = { index: number; ok: true; value: V } | { index: number; ok: false; error: ErrorBody };
export interface BatchData<V> {
  results: BatchItemResult<V>[];
  succeeded: number;
  failed: number;
}

/** §9.4 `MergeReport` (with MS21a's `dryRun` and `warnings`). */
export const MergeReportSchema = z.strictObject({
  keepId: int,
  mergeId: int,
  dryRun: z.boolean(),
  moved: z.strictObject({
    contacts: int,
    contactsMergedInto: z.array(z.strictObject({ from: int, into: int })),
    outreach: int,
    sources: int,
    records: int,
  }),
  filledFields: strs,
  conflicts: z.array(z.strictObject({ field: str, kept: str, dropped: str })),
  warnings: strs,
});

export function mergeReport(r: MergeReport): z.infer<typeof MergeReportSchema> {
  return {
    keepId: r.keepId,
    mergeId: r.mergeId,
    dryRun: r.dryRun,
    moved: {
      contacts: r.moved.contacts,
      contactsMergedInto: r.moved.contactsMergedInto.map((m) => ({ from: m.from, into: m.into })),
      outreach: r.moved.outreach,
      sources: r.moved.sources,
      records: r.moved.records,
    },
    filledFields: [...r.filledFields],
    conflicts: r.conflicts.map((c) => ({ field: c.field, kept: c.kept, dropped: c.dropped })),
    warnings: [...r.warnings],
  };
}

/** `csv_import` dry run: the service preview (first 20 rows, sniffed encoding / delimiter, suggested mapping). */
export const CsvPreviewSchema = z.strictObject({
  fileName: str,
  bytes: int,
  sha256: str,
  encoding: z.enum(["utf-8", "windows-1252"]),
  delimiter: str,
  headers: strs,
  rows: z.array(strs),
  fingerprint: str,
  mapping: z.record(z.string(), z.string()),
  savedMapping: z.strictObject({ id: int, name: str }).nullable(),
  previousImport: z.strictObject({ runId: int, date: str }).nullable(),
});

/** A header mapping without unset entries. */
export function headerMapping(m: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m)) if (typeof v === "string" && v !== "") out[k] = v;
  return out;
}

export function csvPreview(p: CsvPreview): z.infer<typeof CsvPreviewSchema> {
  return {
    fileName: p.fileName,
    bytes: p.bytes,
    sha256: p.sha256,
    encoding: p.encoding,
    delimiter: p.delimiter,
    headers: [...p.headers],
    rows: p.rows.map((r) => [...r]),
    fingerprint: p.fingerprint,
    mapping: headerMapping(p.mapping),
    savedMapping: p.savedMapping ? { id: p.savedMapping.id, name: p.savedMapping.name } : null,
    previousImport: p.previousImport ? { runId: p.previousImport.runId, date: p.previousImport.date } : null,
  };
}

export const CsvMatchSchema = z.strictObject({
  row: int,
  name: str,
  prospectId: int,
  by: z.enum(["website", "phone", "name_zip"]),
});

export const ExportResultSchema = z.strictObject({
  file: str,
  bytes: int,
  attributionFile: nstr,
  warning: nstr,
});
