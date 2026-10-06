// spec-M12 ports/usage — egress ledger (`api_usage`; R-SEM-07, spec-R129).
import type { UsageOperationKind, UsageOutcome, UsageService } from "../domain/model/index.js";

export interface UsageEntry {
  operationId: string;
  operationKind: UsageOperationKind;
  service: UsageService;
  /** Provider id, or the endpoint host for overpass / download / registry. */
  provider: string;
  outcome: UsageOutcome;
  prospectId?: number | null;
  searchRunId?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  durationMs?: number | null;
  bytes?: number | null;
}

export interface UsageLedger {
  /** Written per call, outside batch transactions. */
  record(entry: UsageEntry): void;
  /** Requests and bytes for `service`/`provider` after `sinceIso` (rolling caps, spec-R231); `skipped_budget` rows are
   * not requests and never count (MS20). */
  meter(service: UsageService, provider: string, sinceIso: string): { requests: number; bytes: number };
}
