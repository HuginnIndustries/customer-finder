// spec-M34 server/api-types — the JSON shapes of the local HTTP API that the web UI (MS15) imports type-only.
// Service row types are re-exported as types; the UI never imports runtime code from the server.

export type { OperationReport } from "../domain/model/index.js";
export type { CatalogueTypeView } from "../services/catalogue/index.js";
export type { DiscoveryPlan } from "../services/discovery/index.js";
export type { OperationInfo, ProgressEvent } from "../services/operations/index.js";
export type { ProspectDetail } from "../services/pipeline/index.js";
export type { Config, HealthRecord, TestResult } from "../services/settings/index.js";
export type { RecordView, SourceView } from "../services/sources/index.js";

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
