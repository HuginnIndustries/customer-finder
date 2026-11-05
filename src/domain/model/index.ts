// spec-M01 domain/model — value types, enums, SM1/SM3 transition tables, OperationReport, SearchOutcome,
// LlmOutcome, error kinds; A01: run mode `sources`, provenance osm/dataset/user_list, contact provenance `dataset`,
// SourceOutcome, ImportRun status (SM6, SM7). Pure: no I/O.
import { z } from "zod";

// ---------------------------------------------------------------- enums (mirrors the CHECK lists of 0001_init.sql)

export const PROSPECT_STATUSES = ["new", "researching", "contacted", "qualified", "converted", "lost"] as const;
export type ProspectStatus = (typeof PROSPECT_STATUSES)[number];
export const ProspectStatusSchema = z.enum(PROSPECT_STATUSES);

export const PROSPECT_PROVENANCES = ["web_search", "ai_knowledge", "manual", "osm", "dataset", "user_list"] as const;
export type ProspectProvenance = (typeof PROSPECT_PROVENANCES)[number];

export const CONTACT_PROVENANCES = ["website", "search", "ai_guess", "manual", "dataset"] as const;
export type ContactProvenance = (typeof CONTACT_PROVENANCES)[number];

export const OUTREACH_STATUSES = ["drafted", "sent", "replied", "bounced"] as const;
export type OutreachStatus = (typeof OUTREACH_STATUSES)[number];
export const OUTREACH_ORIGINS = ["llm", "manual"] as const;
export type OutreachOrigin = (typeof OUTREACH_ORIGINS)[number];

/** Which shell wrote a contact, draft or prospect (A05 §9.3, migration 0003; spec-R277). */
export const CREATED_VIA = ["app", "agent"] as const;
export type CreatedVia = (typeof CREATED_VIA)[number];
/** Who edited a prospect field: the `field_sources` value a patch writes (A05 §9.1; spec-R275). */
export const FIELD_EDITORS = ["manual", "agent"] as const;
export type FieldEditor = (typeof FIELD_EDITORS)[number];
/**
 * PR #2 review P2-2: the `updated_via` value an edit records — the shell of the editor (`manual` edits come from the
 * CLI or the web app, `agent` edits from an MCP client).
 */
export function editorShell(editor: FieldEditor): CreatedVia {
  return editor === "agent" ? "agent" : "app";
}
/**
 * Editable prospect fields → their `field_sources_json` key: the snake_case column names discovery and the export use
 * (spec-R204). `status` is workflow state, not a sourced value, so it has no entry (A05 §9.1, §9.4).
 */
export const FIELD_SOURCE_KEYS = Object.freeze({
  name: "name",
  type: "type",
  location: "location",
  description: "description",
  website: "website",
  calendarFeedUrl: "calendar_feed_url",
  mainEmail: "main_email",
  mainPhone: "main_phone",
  address: "address",
  eventName: "event_name",
  eventDate: "event_date",
  eventDateText: "event_date_text",
  notes: "notes",
} as const);
export type SourcedProspectField = keyof typeof FIELD_SOURCE_KEYS;

export const RUN_MODES = ["web", "ai_knowledge", "sources"] as const;
export type RunMode = (typeof RUN_MODES)[number];
export const RUN_STATUSES = ["running", "succeeded", "empty", "failed", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const SEARCH_PROVIDERS = ["serper", "serpapi", "google_cse"] as const;
export type SearchProviderId = (typeof SEARCH_PROVIDERS)[number];

/**
 * The only origins the search clients ever contact (spec-R120 class 3). Pure constants here so the planner can name
 * them (A05 §9.5, spec-R279); `adapters/search` re-exports them as `SEARCH_ORIGINS`.
 */
export const SEARCH_PROVIDER_ORIGINS = Object.freeze({
  serper: "https://google.serper.dev",
  serpapi: "https://serpapi.com",
  google_cse: "https://www.googleapis.com",
} as const satisfies Record<SearchProviderId, string>);

/** The NPI Registry's fixed host (spec-R120 class 3); `adapters/npi-registry` re-exports it as `NPI_HOST`. */
export const NPI_REGISTRY_HOST = "npiregistry.cms.hhs.gov";

export const LLM_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "groq",
  "xai",
  "mistral",
  "deepseek",
  "openai_compatible",
] as const;
export type LlmProviderId = (typeof LLM_PROVIDERS)[number];

/**
 * API host of each built-in LLM provider (pi-ai 1.0.4's provider descriptors; checked against the pinned library by
 * T-DISC-24). `openai_compatible` uses the host of `llm.baseUrl`. Used to name plan destinations (spec-R279).
 */
export const LLM_PROVIDER_HOSTS = Object.freeze({
  anthropic: "api.anthropic.com",
  openai: "api.openai.com",
  google: "generativelanguage.googleapis.com",
  openrouter: "openrouter.ai",
  groq: "api.groq.com",
  xai: "api.x.ai",
  mistral: "api.mistral.ai",
  deepseek: "api.deepseek.com",
} as const satisfies Record<Exclude<LlmProviderId, "openai_compatible">, string>);

/** Structured key-free sources (spec §ProspectSource port). */
export const SOURCE_IDS = [
  "osm_extract",
  "osm_overpass",
  "nces_ccd",
  "nces_pss",
  "ipeds_hd",
  "irs_bmf",
  "usgs_structures",
  "npi_registry",
  "csv_import",
] as const;
export type SourceId = (typeof SOURCE_IDS)[number];
/** Every row of the `sources` registry (structured sources + the two LLM modes). */
export const REGISTRY_SOURCE_IDS = [...SOURCE_IDS, "web_search", "ai_knowledge"] as const;
export type RegistrySourceId = (typeof REGISTRY_SOURCE_IDS)[number];
export const SOURCE_KINDS = [
  "web_search",
  "ai_knowledge",
  "osm_offline",
  "osm_online",
  "dataset",
  "registry_api",
  "user_list",
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export const NETWORK_CLASSES = ["none", "configured_endpoint", "fixed_host"] as const;
export type NetworkClass = (typeof NETWORK_CLASSES)[number];

export const IMPORT_RUN_KINDS = ["download", "rest", "online_query", "csv"] as const;
export type ImportRunKind = (typeof IMPORT_RUN_KINDS)[number];
/** SM7 import run status. */
export const IMPORT_RUN_STATUSES = ["running", "succeeded", "failed", "cancelled"] as const;
export type ImportRunStatus = (typeof IMPORT_RUN_STATUSES)[number];
export const IMPORT_ERROR_KINDS = [
  "schema_drift",
  "too_large_unconfirmed",
  "network",
  "checksum_mismatch",
  "unsupported_pbf",
  "cancelled",
  "up_to_date",
] as const;
export type ImportErrorKind = (typeof IMPORT_ERROR_KINDS)[number];

export const RECORD_STATUSES = ["open", "closed", "inactive", "unknown"] as const;
export type RecordStatus = (typeof RECORD_STATUSES)[number];

export const USAGE_OPERATION_KINDS = [
  "discover",
  "enrich",
  "find_contacts",
  "draft",
  "test_search",
  "test_llm",
  "geocode",
  "dataset_import",
  "source_query",
  "suggest_types",
] as const;
export type UsageOperationKind = (typeof USAGE_OPERATION_KINDS)[number];
export const USAGE_SERVICES = ["search", "fetch", "llm", "geocode", "overpass", "download", "registry"] as const;
export type UsageService = (typeof USAGE_SERVICES)[number];
export const USAGE_OUTCOMES = ["ok", "error", "cancelled", "skipped_budget", "blocked_gate"] as const;
export type UsageOutcome = (typeof USAGE_OUTCOMES)[number];

/** Organisation-type id rule (spec-R033, DDL CHECK). */
export const TYPE_ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const TypeIdSchema = z.string().regex(TYPE_ID_RE);

// ---------------------------------------------------------------- error kinds and operation reports (spec-R004, C02)

export const ERROR_KINDS = [
  "config_error",
  "provider_error",
  "unparseable",
  "cancelled",
  "timeout",
  "not_found",
  "conflict",
  "operation_busy",
  "duplicate",
  "validation",
  "needs_confirmation",
  "needs_coverage",
  "no_data_source",
  "blocked_gate",
  "network",
  "schema_drift",
  "internal",
] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

export type StepOutcome = "ok" | "empty" | "warning" | "error" | "skipped" | "cancelled";
export interface OperationStep {
  step: string;
  outcome: StepOutcome;
  message: string;
}
export type OperationStatus = "succeeded" | "empty" | "failed" | "cancelled" | "needs_confirmation";
/** Every operation returns one (spec-R004): status, counts, per-step outcomes and warnings — never a silent empty. */
export interface OperationReport {
  status: OperationStatus;
  counts: Record<string, number>;
  steps: OperationStep[];
  warnings: string[];
  /** Set when `status` is `failed` / `cancelled`: the cause kind and its redacted user-visible message. */
  error?: { kind: ErrorKind; message: string };
}

// ---------------------------------------------------------------- exit codes (spec-R185; A05 §6, D054)

/**
 * The CLI exit codes (spec-R185). The MCP error envelope carries the same number (A05 §6), so the mapping lives here
 * where both shells read it without importing each other (spec-M51, D049).
 */
export const EXIT_CODES = { ok: 0, failed: 1, usage: 2, config: 3, busy: 4, cancelled: 130 } as const;

/**
 * Error kind → exit code: invalid input and confirmations without consent are usage errors (2); configuration problems
 * (incl. `needs_coverage`: no source is ready, and `no_data_source`) are 3; a held lock or a running operation of the
 * same kind is 4; a cancel is 130; everything else is an operation failure (1).
 */
export function exitCodeOfKind(kind: ErrorKind): number {
  switch (kind) {
    case "validation":
    case "needs_confirmation":
      return EXIT_CODES.usage;
    case "config_error":
    case "needs_coverage":
    case "no_data_source":
      return EXIT_CODES.config;
    case "operation_busy":
      return EXIT_CODES.busy;
    case "cancelled":
      return EXIT_CODES.cancelled;
    default:
      return EXIT_CODES.failed;
  }
}

/** Final operation report → exit code (0 also for "nothing found"; spec-R004). */
export function exitCodeOfReport(r: OperationReport): number {
  switch (r.status) {
    case "succeeded":
    case "empty":
      return EXIT_CODES.ok;
    case "cancelled":
      return EXIT_CODES.cancelled;
    case "needs_confirmation":
      return EXIT_CODES.usage;
    case "failed":
      return r.error?.kind === "config_error" || r.error?.kind === "needs_coverage"
        ? EXIT_CODES.config
        : EXIT_CODES.failed;
  }
}

/** `customer-finder mcp --egress …` (A05 §7.3, D052): how egress consent is given to an MCP client. */
export const EGRESS_MODES = ["ask", "allow", "off"] as const;
export type EgressMode = (typeof EGRESS_MODES)[number];

// ---------------------------------------------------------------- web search (bundle §P-SEARCH)

export type SearchResultKind = "organic" | "local" | "events" | "news";
export interface SearchResult {
  id: string; // "R1".."Rn", unique within one operation
  title: string;
  snippet: string;
  url: string | null; // null (never "") when a place has no website
  kind: SearchResultKind;
  provider: SearchProviderId;
  sourceTag: string; // serpapi | serpapi_local | serpapi_events | serper | serper_local | serper_news | google_custom
  query: string;
  rank: number; // position within its section
  retrievedAt: string; // ISO-8601 UTC, ms, "Z"
  extra?: { address?: string; phone?: string; date?: string; category?: string };
}
export type SearchErrorReason = "http" | "redirect" | "timeout" | "too_large" | "network";

export type SearchOutcome =
  | { kind: "ok"; results: SearchResult[]; driftCount?: number }
  | { kind: "empty" }
  | {
      kind: "provider_error";
      provider: string;
      status?: number;
      message: string;
      retryable: boolean;
      /** Transport detail of the real adapters (spec-M15): `provider_error{timeout}`, `{too_large}`, … */
      reason?: SearchErrorReason;
    }
  | { kind: "shape_drift"; provider: string; detail: string }
  | { kind: "config_error"; cause: string }
  | { kind: "budget_exhausted" }
  | { kind: "cancelled" };

// ---------------------------------------------------------------- LLM (spec §LLM protocol; ports/llm re-exports)

export type LlmStopReason = "stop" | "length" | "toolUse" | "error" | "aborted" | "pending" | "deferred";
export interface LlmRaw {
  stopReason: LlmStopReason;
  text: string;
  errorMessage?: string;
  status?: number;
  usage?: { input: number; output: number };
}
/**
 * `unsupported_provider` (MS1 addition, spec-R118): the provider's pi-ai adapter refuses the injected redirect-safe
 * fetch (Google Generative AI), so it is not offered until handled (docs/BUILD-LOG.md §MS1).
 */
export type LlmConfigCause =
  | "no_provider"
  | "missing_api_key"
  | "unknown_model"
  | "invalid_base_url"
  | "unsupported_provider";
export type LlmCallResult =
  | { kind: "config_error"; cause: LlmConfigCause; provider?: string }
  | { kind: "raw"; raw: LlmRaw };

export type UnparseableReason = "truncated" | "empty" | "json" | "root" | "all_items_invalid";
/** spec §LLM outcomes. `rejected` counts invalid items dropped by the per-item validators. */
export type LlmOutcome<T> =
  | { kind: "config_error"; cause: LlmConfigCause; provider?: string }
  | { kind: "provider_error"; provider: string; status?: number; message: string }
  | { kind: "cancelled" }
  | { kind: "unparseable"; reason: UnparseableReason }
  | { kind: "empty"; rejected: number }
  | { kind: "ok"; items: T[]; rejected: number };

// ---------------------------------------------------------------- key-free sources (A01; spec §ProspectSource port)

export interface SearchArea {
  label: string; // location_query
  state?: string; // USPS code, e.g. "KS"
  city?: string; // normalised city name
  postcodes?: string[]; // ZIP5 list when known
  bbox?: { s: number; w: number; n: number; e: number };
  centre?: { lat: number; lon: number };
  radiusKm?: number;
  osmRelationId?: number; // Overpass area id = 3600000000 + this
}

/** One row of source_records (spec-M38). */
export interface NormalisedRecord {
  sourceId: SourceId;
  sourceKey: string;
  name: string;
  altNames?: string[];
  street?: string;
  city?: string;
  state?: string;
  postcode?: string;
  countyFips?: string;
  lat?: number;
  lon?: number;
  phone?: string;
  website?: string;
  email?: string;
  contactName?: string;
  contactTitle?: string;
  status: RecordStatus;
  verifyFlag: boolean;
  chainFlag: boolean;
  codes: Record<string, string | number>; // raw codes / OSM tags the selectors read
  codesText: string;
  extra?: Record<string, unknown>;
}

export type SourceSkipReason = "needs_area" | "needs_opt_in" | "budget" | "busy" | "area_too_large";
export type SourceOutcome =
  | {
      kind: "ok";
      records: NormalisedRecord[];
      truncated: boolean;
      warnings: string[];
      vintage?: string;
      dataTimestamp?: string;
    }
  | { kind: "skipped"; reason: SourceSkipReason }
  | { kind: "error"; message: string; retryable: boolean }; // redacted; never an empty "ok"

/** Per-type coverage status of a source (spec-R201). */
export const COVERAGE_STATUSES = [
  "ready",
  "not_imported",
  "disabled",
  "needs_opt_in",
  "needs_area",
  "no_mapping",
] as const;
export type CoverageStatus = (typeof COVERAGE_STATUSES)[number];

// ---------------------------------------------------------------- state machines (spec §State machines)

/** SM1: any status → any other while active; refused while trashed; same status = no-op (spec-R090). */
export type ProspectTransition = { ok: true; noop: boolean } | { ok: false; reason: "trashed" | "unknown_status" };
export function prospectTransition(from: ProspectStatus, to: string, trashed: boolean): ProspectTransition {
  if (!(PROSPECT_STATUSES as readonly string[]).includes(to)) return { ok: false, reason: "unknown_status" };
  if (trashed) return { ok: false, reason: "trashed" };
  return { ok: true, noop: from === to };
}

/** SM3 outreach (drafts-only, D027). */
export type OutreachEvent = "edit" | "delete" | "mark_sent" | "mark_replied" | "mark_bounced";
export const OUTREACH_EVENTS: readonly OutreachEvent[] = [
  "edit",
  "delete",
  "mark_sent",
  "mark_replied",
  "mark_bounced",
];
const SM3: Record<OutreachStatus, Partial<Record<OutreachEvent, OutreachStatus | "removed">>> = {
  drafted: { edit: "drafted", delete: "removed", mark_sent: "sent" },
  sent: { mark_replied: "replied", mark_bounced: "bounced" },
  replied: {},
  bounced: {},
};
/** Returns the next state, or `null` when the event is refused (409, spec-R083). */
export function outreachTransition(from: OutreachStatus, event: OutreachEvent): OutreachStatus | "removed" | null {
  return SM3[from][event] ?? null;
}

/** SM4 discovery run (web / AI knowledge) and SM6 sources-mode run states. */
export const SM4_STATES = [
  "idle",
  "planned",
  "searching",
  "extracting",
  "enriching",
  "persisting",
  "succeeded",
  "empty",
  "failed",
  "cancelled",
] as const;
export const SM6_STATES = [
  "planned",
  "querying_local",
  "querying_online",
  "merging",
  "persisting",
  "enriching",
  "succeeded",
  "empty",
  "failed",
  "cancelled",
] as const;

// ---------------------------------------------------------------- service errors (MS7)

const HTTP_STATUS: Readonly<Record<ErrorKind, number>> = {
  config_error: 422,
  provider_error: 502,
  unparseable: 502,
  cancelled: 499,
  timeout: 504,
  not_found: 404,
  conflict: 409,
  operation_busy: 409,
  duplicate: 409,
  validation: 422,
  needs_confirmation: 200,
  needs_coverage: 422,
  no_data_source: 422,
  blocked_gate: 403,
  network: 502,
  schema_drift: 422,
  internal: 500,
};

export interface FieldErrorDetail {
  path: string;
  message: string;
}

/**
 * The one error type services throw for refusals the shells map to HTTP / exit codes (spec-R157): `kind`, a
 * redacted user-visible `message`, optional zod-style `fields` (422) and `details` (e.g. `{existingId}` on 409).
 */
export class ServiceError extends Error {
  readonly kind: ErrorKind;
  readonly httpStatus: number;
  readonly fields: FieldErrorDetail[] | undefined;
  readonly details: Record<string, unknown> | undefined;
  constructor(
    kind: ErrorKind,
    message: string,
    opts: { fields?: FieldErrorDetail[]; details?: Record<string, unknown>; httpStatus?: number } = {},
  ) {
    super(message);
    this.name = "ServiceError";
    this.kind = kind;
    this.httpStatus = opts.httpStatus ?? HTTP_STATUS[kind];
    this.fields = opts.fields;
    this.details = opts.details;
  }
}

export function isServiceError(e: unknown, kind?: ErrorKind): e is ServiceError {
  return e instanceof ServiceError && (kind === undefined || e.kind === kind);
}

// ---------------------------------------------------------------- resolved location (LOC:1, spec-R046)

/** A chosen Nominatim candidate as stored in `search_runs.location_resolved_json` (spec-R046; A01 bbox + state). */
export interface ResolvedLocation {
  osm_type: string;
  osm_id: number;
  display_name: string;
  lat: number;
  lon: number;
  short_name: string;
  /** `[south, north, west, east]`. */
  boundingbox: [number, number, number, number] | null;
  /** USPS state code when the candidate is in the US. */
  state_code: string | null;
}
