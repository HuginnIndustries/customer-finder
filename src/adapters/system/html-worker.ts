// spec-M19 adapters/system — worker entry of the HTML extractor (spec-R130, R-SEM-05): runs the pure streaming
// extractor of spec-M09 off the main thread and posts one result. Started by `WorkerHtmlExtractor` through the
// `WorkerHost`; the host enforces the time budget and heap limit and terminates this thread on overrun.
import { parentPort, workerData } from "node:worker_threads";
import { type ExtractOptions, htmlToText } from "../../domain/heuristics/html.js";
import { resultMessage } from "./worker-protocol.js";

export interface HtmlWorkerInput {
  html: string;
  maxInputChars?: number;
  maxChars?: number;
}

const input = workerData as HtmlWorkerInput;
const started = performance.now();
const opts: ExtractOptions = {};
if (input.maxInputChars !== undefined) opts.maxInputChars = input.maxInputChars;
if (input.maxChars !== undefined) opts.maxChars = input.maxChars;
const page = htmlToText(input.html, opts);
parentPort?.postMessage(resultMessage({ page, elapsedMs: performance.now() - started }));
