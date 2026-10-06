// spec-M30 services/usage — the egress ledger over `api_usage` (R-SEM-07, spec-R129): every call is recorded outside
// batch transactions; queries for per-operation summaries and (A01) rolling 24 h meters per endpoint (spec-R231).
// Layer S0.
import type { UsageService } from "../../domain/model/index.js";
import type { Clock } from "../../ports/clock.js";
import type { Store } from "../../ports/store.js";
import type { UsageEntry, UsageLedger } from "../../ports/usage.js";

export const DAY_MS = 86_400_000;

export interface UsageSummary {
  requests: number;
  byService: Record<string, { requests: number; ok: number; error: number; skipped: number; bytes: number }>;
  inputTokens: number;
  outputTokens: number;
}

/** `UsageLedger` over the store: each entry is its own autocommit insert (never rolled back with a batch). */
export class StoreUsageLedger implements UsageLedger {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  record(entry: UsageEntry): void {
    this.store.repos.usage.insert(entry, this.clock.nowIso());
  }

  meter(service: UsageService, provider: string, sinceIso: string): { requests: number; bytes: number } {
    return this.store.repos.usage.meter(service, provider, sinceIso);
  }

  /** Rolling 24 h meter (spec-R231). */
  meter24h(service: UsageService, provider: string): { requests: number; bytes: number } {
    return this.meter(service, provider, new Date(this.clock.now().getTime() - DAY_MS).toISOString());
  }

  /** Spend of one operation (run history, spec-R054). */
  summary(operationId: string): UsageSummary {
    return summarise(this.store.repos.usage.forOperation(operationId));
  }
}

export type UsageGroupBy = "service" | "provider" | "operation_kind" | "day";

export interface UsageAggregateRow {
  key: string;
  requests: number;
  ok: number;
  error: number;
  skipped: number;
  bytes: number;
  inputTokens: number;
  outputTokens: number;
}

/** Aggregates over `[since, until)` grouped by service, provider, operation kind or UTC day (GET /api/v1/usage). */
export function aggregateUsage(
  store: Store,
  q: { since: string; until: string; groupBy: UsageGroupBy },
): UsageAggregateRow[] {
  const rows = new Map<string, UsageAggregateRow>();
  for (const e of store.repos.usage.between(q.since, q.until)) {
    const key =
      q.groupBy === "service"
        ? e.service
        : q.groupBy === "provider"
          ? `${e.service}:${e.provider}`
          : q.groupBy === "operation_kind"
            ? e.operationKind
            : e.at.slice(0, 10);
    const r = rows.get(key) ?? {
      key,
      requests: 0,
      ok: 0,
      error: 0,
      skipped: 0,
      bytes: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    r.requests++;
    if (e.outcome === "ok") r.ok++;
    else if (e.outcome === "skipped_budget") r.skipped++;
    else r.error++;
    r.bytes += e.bytes ?? 0;
    r.inputTokens += e.inputTokens ?? 0;
    r.outputTokens += e.outputTokens ?? 0;
    rows.set(key, r);
  }
  return [...rows.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function summarise(entries: readonly UsageEntry[]): UsageSummary {
  const out: UsageSummary = { requests: 0, byService: {}, inputTokens: 0, outputTokens: 0 };
  for (const e of entries) {
    out.requests++;
    const s = out.byService[e.service] ?? { requests: 0, ok: 0, error: 0, skipped: 0, bytes: 0 };
    s.requests++;
    if (e.outcome === "ok") s.ok++;
    else if (e.outcome === "skipped_budget") s.skipped++;
    else s.error++;
    s.bytes += e.bytes ?? 0;
    out.byService[e.service] = s;
    out.inputTokens += e.inputTokens ?? 0;
    out.outputTokens += e.outputTokens ?? 0;
  }
  return out;
}
