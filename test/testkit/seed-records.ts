// seedRecords() (spec-M36, A01): writes NormalisedRecords through the Store port's records repo inside one import
// run, for service tests that run before the real importers exist (OSM records until MS20).
import { classifyRecord } from "../../src/domain/catalogue/index.js";
import type { NormalisedRecord, SourceId } from "../../src/domain/model/index.js";
import type { Store } from "../../src/ports/store.js";
import { emporiaOsmRecords } from "./osm-synthetic.js";

export interface SeedResult {
  importRunId: number;
  recordIds: number[];
}

export function seedRecords(
  store: Store,
  records: readonly NormalisedRecord[] = emporiaOsmRecords(),
  opts: { at?: string; scope?: Record<string, unknown>; vintage?: string } = {},
): SeedResult {
  const at = opts.at ?? "2026-10-06T08:00:00.000Z";
  const sourceId = (records[0]?.sourceId ?? "osm_extract") as SourceId;
  return store.transaction((tx) => {
    const importRunId = tx.importRuns.start({
      operationId: null,
      sourceId,
      kind: sourceId === "csv_import" ? "csv" : "download",
      scope: opts.scope ?? { region: "north-america/us/kansas" },
      requestHash: null,
      url: null,
      fileName: "seed",
      bytes: null,
      sha256: null,
      etag: null,
      lastModified: null,
      vintage: opts.vintage ?? null,
      dataTimestamp: null,
      mapping: null,
      expiresAt: null,
    });
    const recordIds = tx.records.upsertBatch(importRunId, records, at);
    // classification via the catalogue mappings (spec-R214), the same rule the importers apply
    const mappings = tx.catalogue.listMappings({ sourceId });
    const rows: { recordId: number; orgTypeId: string }[] = [];
    records.forEach((r, i) => {
      for (const t of classifyRecord(sourceId, r.codes, r.name, mappings))
        rows.push({ recordId: recordIds[i] as number, orgTypeId: t });
    });
    tx.records.replaceClassification(sourceId, rows);
    tx.importRuns.finish(
      importRunId,
      { status: "succeeded", rowsIn: records.length, rowsUpserted: records.length },
      at,
    );
    return { importRunId, recordIds };
  });
}
