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
  opts: { at?: string; scope?: Record<string, unknown>; vintage?: string; url?: string } = {},
): SeedResult {
  const at = opts.at ?? "2026-10-06T08:00:00.000Z";
  const sourceId = (records[0]?.sourceId ?? "osm_extract") as SourceId;
  const csv = sourceId === "csv_import";
  if (sourceId === "osm_overpass" || sourceId === "npi_registry") {
    throw new Error("seedRecords: online sources are served only from their own query runs (review F08)");
  }
  return store.transaction((tx) => {
    const importRunId = tx.importRuns.start({
      operationId: null,
      sourceId,
      kind: csv ? "csv" : "download",
      scope: opts.scope ?? (csv ? {} : { region: "north-america/us/kansas" }),
      requestHash: null,
      url: csv ? null : (opts.url ?? "https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf"),
      fileName: "seed",
      bytes: null,
      sha256: csv ? "0".repeat(64) : null,
      etag: null,
      lastModified: null,
      vintage: csv ? null : (opts.vintage ?? "2026-10-04T20:20:21Z"),
      dataTimestamp: null,
      mapping: csv ? { name: "name" } : null,
      expiresAt: null,
    });
    const recordIds = csv
      ? tx.records.insertBatch(importRunId, records)
      : tx.records.upsertBatch(importRunId, records, at);
    // classification via the catalogue mappings (spec-R214), the same rule the importers apply
    const mappings = tx.catalogue.listMappings({ sourceId });
    // every record of the source (earlier seeds included): the replacement covers the whole source (spec-R214)
    const rows: { recordId: number; orgTypeId: string }[] = [];
    for (const r of tx.records.classificationInputs(sourceId)) {
      for (const t of classifyRecord(sourceId, r.codes, r.name, mappings)) rows.push({ recordId: r.id, orgTypeId: t });
    }
    tx.records.replaceClassification(sourceId, rows);
    tx.importRuns.finish(
      importRunId,
      { status: "succeeded", rowsIn: records.length, rowsUpserted: records.length },
      at,
    );
    return { importRunId, recordIds };
  });
}
