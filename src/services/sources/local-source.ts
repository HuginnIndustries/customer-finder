// spec-M47 services/sources — `LocalRecordSource`: the `ProspectSource` over local records (OSM extract, datasets)
// served from SQLite through the Store port (FTS5 / R*Tree / `source_record_types`; spec-R199, R203). It never serves
// `osm_overpass` / `npi_registry` records (review F08). Contract suite: T-KIT-04.
import { areaSatisfies, recordInArea } from "../../domain/catalogue/index.js";
import type { SearchArea, SourceId, SourceOutcome, SourceSkipReason } from "../../domain/model/index.js";
import type { ProspectSource, SourceSelector } from "../../ports/sources.js";
import type { Store, StoredRecord } from "../../ports/store.js";

export const MATCHED_BY_CITY = "Matched by city — no map position";
export const LOCAL_MAX_RECORDS = 10_000;

export interface LocalQueryResult {
  outcome: SourceOutcome;
  /** record id → the selector type ids whose query returned it. */
  matches: Map<number, { record: StoredRecord; typeIds: string[] }>;
}

export interface LocalSourceOptions {
  /** Pre-flight refusal (source disabled / opt-in / budget), decided by the owning service. */
  gate?: (area: SearchArea) => SourceSkipReason | null;
  filters?: () => { includeUnverified: boolean; excludeChains: boolean };
  /** Records per type at most; more → `truncated` with a warning. */
  maxRecords?: number;
  /** Yield point between per-type queries (cancellation; default: one macrotask). */
  pace?: (signal: AbortSignal) => Promise<void>;
}

const yieldTurn = () => new Promise<void>((r) => setTimeout(r, 0));
const CANCELLED: SourceOutcome = { kind: "error", message: "Cancelled", retryable: false };

export class LocalRecordSource implements ProspectSource {
  constructor(
    readonly id: SourceId,
    private readonly store: Store,
    private readonly opts: LocalSourceOptions = {},
  ) {
    if (id === "osm_overpass" || id === "npi_registry") throw new Error(`${id} records are served by their own source`);
  }

  async query(area: SearchArea, selectors: readonly SourceSelector[], signal: AbortSignal): Promise<SourceOutcome> {
    return (await this.queryStored(area, selectors, signal)).outcome;
  }

  /** As `query`, plus the stored rows and which selected types matched each (classification by mapping). */
  async queryStored(
    area: SearchArea,
    selectors: readonly SourceSelector[],
    signal: AbortSignal,
  ): Promise<LocalQueryResult> {
    const matches = new Map<number, { record: StoredRecord; typeIds: string[] }>();
    const done = (outcome: SourceOutcome): LocalQueryResult => ({ outcome, matches });
    if (signal.aborted) return done(CANCELLED);
    const skip = this.opts.gate?.(area) ?? (areaSatisfies(this.id, area) ? null : "needs_area");
    if (skip) return done({ kind: "skipped", reason: skip });
    const max = this.opts.maxRecords ?? LOCAL_MAX_RECORDS;
    const filters = this.opts.filters?.() ?? { includeUnverified: true, excludeChains: false };
    const warnings: string[] = [];
    let truncated = false;
    try {
      for (const typeId of [...new Set(selectors.map((s) => s.typeId))]) {
        await (this.opts.pace ?? yieldTurn)(signal);
        if (signal.aborted) return done(CANCELLED);
        const rows = this.store.repos.records.query({ sourceIds: [this.id], typeIds: [typeId], area, limit: max + 1 });
        if (rows.length > max) {
          truncated = true;
          rows.length = max;
        }
        for (const r of rows) {
          if (!recordInArea(r, area, filters)) continue;
          const m = matches.get(r.id);
          if (m) m.typeIds.push(typeId);
          else matches.set(r.id, { record: r, typeIds: [typeId] });
        }
      }
    } catch (e) {
      if (signal.aborted) return done(CANCELLED);
      return done({ kind: "error", message: `Local records unavailable: ${(e as Error).message}`, retryable: false });
    }
    if (signal.aborted) return done(CANCELLED);
    if (truncated) warnings.push(`More than ${max} matching records — narrow the area`);
    return done({ kind: "ok", records: [...matches.values()].map((m) => m.record), truncated, warnings });
  }
}
