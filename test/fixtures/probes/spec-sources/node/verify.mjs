// spec-sources probe, part 2: parse the A01 fixtures with the EXACT pinned packages the spec locks
// (osm-pbf-parser-node 1.1.4, csv-parse 7.0.3, yauzl 3.4.0) on the local Node, and print a JSON summary.
// Mirrors the adapter algorithms the spec describes (two-pass PBF POI filter; streaming decode -> csv-parse;
// ZIP entry chosen by regex). Read-only except stdout.
import { createOSMStream } from 'osm-pbf-parser-node';
import { parse } from 'csv-parse';
import yauzl from 'yauzl';
import { createReadStream, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const FX = path.resolve(process.argv[2]);
const out = { node: process.version, pbf: {}, raw_blob: {}, csv: {}, zip: {} };

// ---- 1. two-pass POI filter (spec §OSM offline extract) -------------------------------------
const POI_KEYS = ['amenity', 'shop', 'office', 'craft', 'healthcare', 'club', 'tourism', 'leisure'];
const isPoi = (t) => !!t && !!t.name && (POI_KEYS.some((k) => k in t) || t.man_made === 'works' || t.place === 'farm');
const file = path.join(FX, 'osm/emporia-synthetic.osm.pbf');
let header = null; const pois = []; const wayRefs = new Map(); let relSkipped = 0;
for await (const item of createOSMStream(file, { withTags: true, withInfo: false })) {
  if (!item.type) { header = item; continue; }
  if (item.type === 'node' && isPoi(item.tags)) pois.push({ key: `node/${item.id}`, tags: item.tags, lat: item.lat, lon: item.lon });
  else if (item.type === 'way' && isPoi(item.tags)) { pois.push({ key: `way/${item.id}`, tags: item.tags }); wayRefs.set(item.id, item.refs); }
  else if (item.type === 'relation' && isPoi(item.tags)) relSkipped++;
}
const needed = new Set([...wayRefs.values()].flat()); const coords = new Map();
for await (const item of createOSMStream(file, { withTags: false })) {
  if (item.type === 'node' && needed.has(item.id)) coords.set(item.id, [item.lat, item.lon]);
}
for (const p of pois) {
  if (p.key.startsWith('way/')) {
    const pts = wayRefs.get(Number(p.key.slice(4))).map((r) => coords.get(r));
    const lats = pts.map((x) => x[0]); const lons = pts.map((x) => x[1]);
    p.lat = (Math.min(...lats) + Math.max(...lats)) / 2; p.lon = (Math.min(...lons) + Math.max(...lons)) / 2;  // Overpass `out center` = bbox centre
  }
}
out.pbf = {
  header: { replication_timestamp: header?.osmosis_replication_timestamp, writingprogram: header?.writingprogram, required: header?.required_features },
  poi_keys: pois.map((p) => p.key), relations_skipped: relSkipped,
  way2001_center: pois.find((p) => p.key === 'way/2001') && [pois.find((p) => p.key === 'way/2001').lat, pois.find((p) => p.key === 'way/2001').lon],
  node1005_tags: pois.find((p) => p.key === 'node/1005')?.tags,
  node1001_lat: pois.find((p) => p.key === 'node/1001')?.lat,
};

// ---- 2. raw (uncompressed) OSMData blob must fail loudly -------------------------------------
// Observed on first run: the parser throws inside Transform._transform, which escapes for-await as an
// UNCAUGHT exception and kills the process. So the probe (like the spec's adapter) parses in a worker thread
// and treats the worker 'error' event as a failed import.
out.raw_blob = await new Promise((resolve) => {
  const w = new Worker(new URL('./pbf-worker.mjs', import.meta.url), { workerData: path.join(FX, 'osm/raw-blob.osm.pbf') });
  w.on('message', (m) => resolve({ threw: false, ...m }));
  w.on('error', (e) => resolve({ threw: true, contained_in_worker: true, message: String(e.message).slice(0, 120) }));
});

// ---- 3. tabular parsing: bytes -> TextDecoder(encoding) -> csv-parse ------------------------
async function table(rel, { encoding = 'utf-8', delimiter = ',', columns = true, bom = true } = {}) {
  const dec = new TextDecoder(encoding, { fatal: false, ignoreBOM: false });
  const text = Readable.from((async function* () { for await (const c of createReadStream(path.join(FX, rel))) yield dec.decode(c, { stream: true }); yield dec.decode(); })());
  const rows = [];
  const parser = text.pipe(parse({ delimiter, columns, bom, relax_quotes: true, relax_column_count: false, skip_empty_lines: true }));
  for await (const r of parser) rows.push(r);
  return rows;
}
const T = {
  ccd: ['datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.csv', { encoding: 'latin1' }],
  lea: ['datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv', { encoding: 'latin1' }],
  edge: ['datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_sample.TXT', { delimiter: '|', columns: false }],
  edge_drift: ['datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_drift.TXT', { delimiter: '|', columns: false }],
  pss: ['datasets/nces_pss/pss2324_pu_sample.csv', {}],
  ipeds: ['datasets/ipeds_hd/hd2025_sample.csv', {}],
  bmf: ['datasets/irs_bmf/eo_ks_sample.csv', {}],
  n990: ['datasets/irs_990n/data-download-epostcard_sample.txt', { delimiter: '|', columns: false }],
  user_utf8: ['csv/user-list-utf8-bom.csv', {}],
  user_cp1252: ['csv/user-list-cp1252.csv', { encoding: 'windows-1252', delimiter: ';' }],
  user_tsv: ['csv/user-list.tsv', { delimiter: '\t' }],
};
for (const [k, [rel, opt]] of Object.entries(T)) {
  try {
    const rows = await table(rel, opt);
    const first = rows[0];
    out.csv[k] = { rows: rows.length, fields: Array.isArray(first) ? first.length : Object.keys(first).length,
                   first_key: Array.isArray(first) ? first[0] : Object.keys(first)[0], sample: Array.isArray(first) ? first.slice(0, 3) : Object.values(first).slice(0, 3),
                   field_counts: [...new Set(rows.map((r) => (Array.isArray(r) ? r.length : Object.keys(r).length)))] };
  } catch (e) { out.csv[k] = { error: String(e.message).slice(0, 160) }; }
}

// ---- 4. ZIP entry selection with yauzl, streamed into csv-parse --------------------------------
out.zip = await new Promise((resolve) => {
  yauzl.open(path.join(FX, 'datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.zip'), { lazyEntries: true, validateEntrySizes: true }, (err, zip) => {
    if (err) return resolve({ error: String(err) });
    const names = []; let picked = null;
    zip.readEntry();
    zip.on('entry', (e) => {
      names.push(e.fileName);
      if (/^ccd_sch_029_\d{4}_w_[0-9a-z]+_\w*\.csv$/i.test(e.fileName)) {
        picked = e.fileName;
        zip.openReadStream(e, async (err2, rs) => {
          const dec = new TextDecoder('latin1');
          const rows = [];
          const text = Readable.from((async function* () { for await (const c of rs) yield dec.decode(c, { stream: true }); yield dec.decode(); })());
          for await (const r of text.pipe(parse({ columns: true, bom: true }))) rows.push(r);
          resolve({ entries: names, picked, rows: rows.length, name1: rows[1].SCH_NAME });
        });
      } else zip.readEntry();
    });
    zip.on('end', () => { if (!picked) resolve({ entries: names, picked: null }); });
  });
});

console.log(JSON.stringify(out, null, 1));
