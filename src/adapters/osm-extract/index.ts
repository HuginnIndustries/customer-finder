// spec-M43 adapters/osm-extract (A01) — the `PbfImporter` of spec §OSM offline extract (spec-R221…R225): the two-pass
// import runs in a worker thread through the injected `WorkerHost` (review F04), keeping its state in a scratch SQLite
// database next to the extract (better-sqlite3, so memory stays bounded); the main thread then reads the kept POIs in
// batches of 10 000, maps them with the pure tag mapping of spec-M39 and awaits the sink for each batch
// (back-pressure). A worker `error` / non-zero exit is "Unsupported or corrupt PBF file" (spec-R225, T-OSM-07); an
// aborted signal terminates the worker (T-OSM-03). The scratch database is always removed.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { NormalisedRecord } from "../../domain/model/index.js";
import { type OsmTags, osmElementToRecord } from "../../domain/osm/index.js";
import type { PbfCounts, PbfFailure, PbfHeader, PbfImporter, RecordSink } from "../../ports/sources.js";
import type { WorkerHost } from "../../ports/worker.js";
import type { PbfWorkerInput, PbfWorkerResult } from "./pbf-worker.js";

export const UNSUPPORTED_PBF_MESSAGE = "Unsupported or corrupt PBF file";
export const PBF_BATCH = 10_000;
/** An import may run long (Texas ≈ minutes; spec-R258 gives dataset imports 2 h). */
export const PBF_DEADLINE_MS = 2 * 60 * 60 * 1000;

/** The worker entry next to this module (`.ts` from the sources, `.js` in `dist/`). */
export const PBF_WORKER_URL = new URL(`./pbf-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url)
  .href;

const fail = (f: PbfFailure) => new Error(f.message, { cause: f });

export interface WorkerPbfImporterOptions {
  host: WorkerHost;
  /** Directory of the scratch database (default: next to the extract). */
  scratchDir?: string;
  moduleUrl?: string;
  deadlineMs?: number;
}

export class WorkerPbfImporter implements PbfImporter {
  constructor(private readonly o: WorkerPbfImporterOptions) {}

  async run(file: string, sink: RecordSink, signal: AbortSignal): Promise<{ header: PbfHeader; counts: PbfCounts }> {
    if (signal.aborted) throw fail({ kind: "cancelled", message: "Cancelled" });
    const scratch = path.join(this.o.scratchDir ?? path.dirname(file), `.osm-scratch-${randomUUID()}.sqlite3`);
    try {
      const input: PbfWorkerInput = { path: file, scratch };
      const out = await this.o.host.run<PbfWorkerInput, PbfWorkerResult>(this.o.moduleUrl ?? PBF_WORKER_URL, input, {
        deadlineMs: this.o.deadlineMs ?? PBF_DEADLINE_MS,
        signal,
        onMessage: (m) => {
          const p = m as { pass?: unknown; elements?: unknown };
          if ((p.pass === 1 || p.pass === 2) && typeof p.elements === "number")
            sink.progress?.({ pass: p.pass, elements: p.elements });
        },
      });
      if (out.kind === "error") {
        if (out.error === "cancelled" || signal.aborted) throw fail({ kind: "cancelled", message: "Cancelled" });
        throw fail({ kind: "unsupported_pbf", message: UNSUPPORTED_PBF_MESSAGE });
      }
      const db = new Database(scratch, { readonly: true, fileMustExist: true });
      try {
        const page = db.prepare("SELECT seq, kind, id, tags, lat, lon FROM poi WHERE seq > ? ORDER BY seq LIMIT ?");
        let after = 0;
        for (;;) {
          if (signal.aborted) throw fail({ kind: "cancelled", message: "Cancelled" });
          const rows = page.all(after, PBF_BATCH) as {
            seq: number;
            kind: "node" | "way";
            id: number;
            tags: string;
            lat: number | null;
            lon: number | null;
          }[];
          if (rows.length === 0) break;
          after = rows[rows.length - 1]?.seq ?? after;
          const batch: NormalisedRecord[] = rows.map((r) =>
            osmElementToRecord(
              "osm_extract",
              r.kind,
              r.id,
              JSON.parse(r.tags) as OsmTags,
              r.lat !== null && r.lon !== null ? { lat: r.lat, lon: r.lon } : undefined,
            ),
          );
          await sink.write(batch);
        }
      } finally {
        db.close();
      }
      const header: PbfHeader = {};
      if (out.value.header.replicationTimestamp) header.replicationTimestamp = out.value.header.replicationTimestamp;
      if (out.value.header.writingProgram) header.writingProgram = out.value.header.writingProgram;
      return { header, counts: out.value.counts };
    } finally {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${scratch}${suffix}`, { force: true });
    }
  }
}
