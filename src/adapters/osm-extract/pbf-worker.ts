// spec-M43 adapters/osm-extract — worker entry of the two-pass PBF import (spec §OSM offline extract, spec-R221,
// R225). Runs in a worker thread (the pinned parser throws from inside `Transform._transform`, which would be an
// uncaught exception in the main process — PH19 / T-OSM-07). Everything it keeps goes to a scratch SQLite database
// next to the extract (bounded memory: no JS collections of way refs, spec-R221):
//   pass 1 (`withTags: true`)  → named POI nodes (with coordinates) and ways into `poi`, way→node refs into
//                                `way_refs`, POI relations counted and skipped;
//   pass 2 (`withTags: false`) → coordinates of the referenced nodes into `coords`; then each way's bbox centre
//                                (Overpass `out center` semantics) is written to its `poi` row.
// Progress messages `{ pass, elements, wayRefs? }`; one result message with the header and counts.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { createOSMStream } from "osm-pbf-parser-node";
import { isImportablePoi, type OsmTags } from "../../domain/osm/index.js";

export interface PbfWorkerInput {
  path: string;
  scratch: string;
}

export interface PbfWorkerResult {
  header: { replicationTimestamp?: string; writingProgram?: string };
  counts: { nodes: number; ways: number; relationsSkipped: number; records: number };
}

interface OsmItem {
  type?: "node" | "way" | "relation";
  id?: number;
  lat?: number;
  lon?: number;
  tags?: OsmTags;
  refs?: number[];
  osmosis_replication_timestamp?: number | string;
  writingprogram?: string;
}

const PROGRESS_EVERY = 100_000;
const BATCH = 10_000;

const input = workerData as PbfWorkerInput;
const db = new DatabaseSync(input.scratch);
db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;
  CREATE TABLE poi (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, id INTEGER NOT NULL, tags TEXT NOT NULL, lat REAL, lon REAL);
  CREATE TABLE way_refs (way_id INTEGER NOT NULL, seq INTEGER NOT NULL, node_id INTEGER NOT NULL);
  CREATE TABLE need (node_id INTEGER PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE coords (node_id INTEGER PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL) WITHOUT ROWID;`);
const insPoi = db.prepare("INSERT INTO poi(kind, id, tags, lat, lon) VALUES (?, ?, ?, ?, ?)");
const insRef = db.prepare("INSERT INTO way_refs(way_id, seq, node_id) VALUES (?, ?, ?)");
const insNeed = db.prepare("INSERT OR IGNORE INTO need(node_id) VALUES (?)");
const isNeeded = db.prepare("SELECT 1 AS x FROM need WHERE node_id = ?");
const insCoord = db.prepare("INSERT OR IGNORE INTO coords(node_id, lat, lon) VALUES (?, ?, ?)");

let pending = 0;
db.exec("BEGIN");
const tick = () => {
  if (++pending >= BATCH) {
    db.exec("COMMIT");
    db.exec("BEGIN");
    pending = 0;
  }
};

const header: PbfWorkerResult["header"] = {};
const counts: PbfWorkerResult["counts"] = { nodes: 0, ways: 0, relationsSkipped: 0, records: 0 };
let elements = 0;

// ---- pass 1
for await (const raw of createOSMStream(input.path, { withTags: true, withInfo: false })) {
  const item = raw as OsmItem;
  if (!item.type) {
    const ts = item.osmosis_replication_timestamp;
    if (typeof ts === "number" && Number.isFinite(ts)) {
      header.replicationTimestamp = new Date(ts * 1000).toISOString().replace(/\.000Z$/, "Z");
    } else if (typeof ts === "string" && ts !== "") header.replicationTimestamp = ts;
    if (item.writingprogram) header.writingProgram = item.writingprogram;
    continue;
  }
  if (++elements % PROGRESS_EVERY === 0) parentPort?.postMessage({ pass: 1, elements });
  const tags = item.tags;
  if (!tags || !isImportablePoi(tags)) continue;
  if (item.type === "node") {
    insPoi.run("node", item.id ?? 0, JSON.stringify(tags), item.lat ?? null, item.lon ?? null);
    counts.nodes++;
    tick();
  } else if (item.type === "way") {
    insPoi.run("way", item.id ?? 0, JSON.stringify(tags), null, null);
    counts.ways++;
    (item.refs ?? []).forEach((ref, i) => {
      insRef.run(item.id ?? 0, i, ref);
      insNeed.run(ref);
      tick();
    });
    tick();
  } else if (item.type === "relation") counts.relationsSkipped++;
}
db.exec("COMMIT");
const wayRefs = (db.prepare("SELECT count(*) AS n FROM way_refs").get() as { n: number }).n;
parentPort?.postMessage({ pass: 2, elements: 0, wayRefs });

// ---- pass 2 (only when some way needs coordinates)
if (wayRefs > 0) {
  pending = 0;
  db.exec("BEGIN");
  elements = 0;
  for await (const raw of createOSMStream(input.path, { withTags: false })) {
    const item = raw as OsmItem;
    if (item.type !== "node") continue;
    if (++elements % PROGRESS_EVERY === 0) parentPort?.postMessage({ pass: 2, elements });
    if (isNeeded.get(item.id ?? 0) && item.lat !== undefined && item.lon !== undefined) {
      insCoord.run(item.id ?? 0, item.lat, item.lon);
      tick();
    }
  }
  db.exec("COMMIT");
  db.exec("CREATE INDEX way_refs_way ON way_refs(way_id)");
  db.exec(`UPDATE poi SET
      lat = (SELECT (min(c.lat) + max(c.lat)) / 2 FROM way_refs r JOIN coords c ON c.node_id = r.node_id WHERE r.way_id = poi.id),
      lon = (SELECT (min(c.lon) + max(c.lon)) / 2 FROM way_refs r JOIN coords c ON c.node_id = r.node_id WHERE r.way_id = poi.id)
    WHERE kind = 'way'`);
}
counts.records = (db.prepare("SELECT count(*) AS n FROM poi").get() as { n: number }).n;
db.close();
// the worker-host protocol (adapters/system/worker-protocol.ts): exactly one `{ cfWorker: "result", value }` message
const result: PbfWorkerResult = { header, counts };
parentPort?.postMessage({ cfWorker: "result", value: result });
