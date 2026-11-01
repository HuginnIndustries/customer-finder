// spec-M34 server/api-types — the JSON shapes of the local HTTP API that the web UI (MS15) imports type-only.
// Service row types are re-exported as types; the UI never imports runtime code from the server.

import type { SecretsStatus as SecretsStatus_ } from "../app/container.js";
import type { CsvPreview as CsvPreview_ } from "../services/csv-import/index.js";
import type { DiscoveryPlan as DiscoveryPlan_ } from "../services/discovery/index.js";
import type { ProspectDetail as ProspectDetail_ } from "../services/pipeline/index.js";
import type { Config as Config_ } from "../services/settings/index.js";
import type { SourceStatement as SourceStatement_ } from "../services/sources/index.js";

export type { SecretsStatus } from "../app/container.js";
export type { Suggestion } from "../domain/decode/index.js";
export type { CreatedVia, OperationReport, ProspectProvenance, ProspectStatus } from "../domain/model/index.js";
export type { Estimate, PlanDestination, TypeCoverage } from "../domain/planner/index.js";
export type {
  ContactRow,
  ImportRunRow,
  OutreachRow,
  ProspectRecordLink,
  ProspectRow,
  ProspectSourceRow,
  SearchRunRow,
} from "../ports/store.js";
export type { CatalogueTypeView } from "../services/catalogue/index.js";
export type { CsvImportValue, CsvPreview, DbMatch, UndoResult } from "../services/csv-import/index.js";
export type { DiscoveryPlan, DiscoveryValue } from "../services/discovery/index.js";
export type { AttributionEntry } from "../services/export/index.js";
export type { ResolveValue } from "../services/geocode/index.js";
export type { MergeReport } from "../services/merge/index.js";
export type { OperationInfo, ProgressEvent } from "../services/operations/index.js";
export type { GeneratedDraft } from "../services/outreach/index.js";
export type { ProspectDetail } from "../services/pipeline/index.js";
export type { Config, HealthRecord, TestResult } from "../services/settings/index.js";
export type { RecordView, SourceStatement, SourceView } from "../services/sources/index.js";
export type { ApproveResult, SuggestValue } from "../services/type-suggest/index.js";
export type { UsageAggregateRow } from "../services/usage/index.js";

/** Every error response (spec-R157). */
export interface ErrorEnvelope {
  error: {
    kind: string;
    message: string;
    fields?: { path: string; message: string }[];
    operationId?: string;
    details?: Record<string, unknown>;
  };
  existingId?: number;
}

export interface SessionInfo {
  csrfToken: string;
  version: string;
  schemaVersion: number;
}

/** `202` of every operation route. */
export interface OperationAccepted {
  operationId: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface NeedsConfirmation {
  needsConfirmation: true;
  message?: string;
}

/** `GET /api/v1/config`. */
export interface ConfigView {
  config: Config_;
  secrets: Record<string, { present: boolean }>;
  secretBackend: string;
  secretsStatus: SecretsStatus_;
}

/** Attribution block of `GET /api/v1/prospects/:id` (spec-R241, R242, R252, R255). */
export interface ProspectAttribution {
  statements: SourceStatement_[];
  osmCredit: { text: string; url: string; note: string } | null;
  badges: { label: string; url: string }[];
  caveats: string[];
  labels: string[];
}

/** `GET /api/v1/prospects/:id`. */
export type ProspectDetailResponse = ProspectDetail_ & {
  attribution: ProspectAttribution;
};

/** `POST /api/v1/imports/csv`. */
export interface CsvUploadResponse {
  uploadId: string;
  preview: CsvPreview_;
  encoding: string;
  delimiter: string;
  suggestedMapping: Record<string, string>;
  fingerprint: string;
}

/** `POST /api/v1/discovery/runs` when the plan is above the confirmation threshold. */
export interface DiscoveryNeedsConfirmation {
  needsConfirmation: true;
  plan: DiscoveryPlan_;
}
