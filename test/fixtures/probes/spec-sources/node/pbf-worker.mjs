// Worker used by verify.mjs: counts entities in a PBF; any parser exception surfaces as the worker 'error' event.
import { createOSMStream } from 'osm-pbf-parser-node';
import { workerData, parentPort } from 'node:worker_threads';
let n = 0; for await (const _ of createOSMStream(workerData)) n++;
parentPort.postMessage({ items: n });
