// TEST ONLY extractor fixture (T-OPS-04): behaves like the real HTML worker, except that a page containing the
// marker `<!--cf-test:spin-->` keeps the thread busy forever, so the host's 2 000 ms per-page budget must terminate
// it. Other markers: `<!--cf-test:throw-->` throws, `<!--cf-test:exit-->` exits without a result.
import { parentPort, workerData } from "node:worker_threads";
import { htmlToText } from "../../../src/domain/heuristics/html.js";

const input = workerData;
if (input.html.includes("<!--cf-test:spin-->")) {
  for (;;) {
    // busy forever
  }
}
if (input.html.includes("<!--cf-test:throw-->")) throw new Error("extractor fixture failure");
if (input.html.includes("<!--cf-test:exit-->")) process.exit(3);
const started = performance.now();
const opts = {};
if (input.maxInputChars !== undefined) opts.maxInputChars = input.maxInputChars;
if (input.maxChars !== undefined) opts.maxChars = input.maxChars;
const page = htmlToText(input.html, opts);
parentPort.postMessage({ cfWorker: "result", value: { page, elapsedMs: performance.now() - started } });
