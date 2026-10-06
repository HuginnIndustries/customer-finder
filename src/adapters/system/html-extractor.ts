// spec-M19 adapters/system — the `HtmlExtractor` port over the worker host (spec-R130, R-SEM-05, PH16): the input
// is capped before it leaves the main thread, the worker runs with a 64 MB old-generation heap and the per-page
// budget as its deadline; an overrun terminates the thread and is reported as `timeout` (the caller skips the page
// with a warning). Never rejects.
import type { ExtractOptions, ExtractOutcome, HtmlExtractor, PageText } from "../../ports/html.js";
import type { WorkerHost } from "../../ports/worker.js";
import type { HtmlWorkerInput } from "./html-worker.js";

/** Heap limit of an extraction thread (PH16). */
export const HTML_WORKER_HEAP_MB = 64;

/** The worker entry next to this module (`.ts` when running from the sources, `.js` in `dist/`). */
export const HTML_WORKER_URL = new URL(
  `./html-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`,
  import.meta.url,
).href;

export interface WorkerHtmlExtractorOptions {
  host: WorkerHost;
  /** Worker entry (default `HTML_WORKER_URL`); tests point it at an extractor fixture. */
  moduleUrl?: string;
}

export class WorkerHtmlExtractor implements HtmlExtractor {
  readonly #host: WorkerHost;
  readonly #moduleUrl: string;

  constructor(opts: WorkerHtmlExtractorOptions) {
    this.#host = opts.host;
    this.#moduleUrl = opts.moduleUrl ?? HTML_WORKER_URL;
  }

  async extract(
    html: string,
    opts: ExtractOptions & { budgetMs: number },
    signal: AbortSignal,
  ): Promise<ExtractOutcome> {
    if (signal.aborted) return { kind: "error", error: "cancelled", message: "Cancelled" };
    const input: HtmlWorkerInput = {
      // input cap enforced before parsing and before the copy into the worker (R-SEM-05)
      html: opts.maxInputChars !== undefined ? html.slice(0, Math.max(0, opts.maxInputChars)) : html,
    };
    if (opts.maxInputChars !== undefined) input.maxInputChars = opts.maxInputChars;
    if (opts.maxChars !== undefined) input.maxChars = opts.maxChars;
    const out = await this.#host.run<HtmlWorkerInput, { page: PageText; elapsedMs: number }>(this.#moduleUrl, input, {
      deadlineMs: opts.budgetMs,
      resourceLimits: { maxOldGenerationSizeMb: HTML_WORKER_HEAP_MB },
      signal,
    });
    if (out.kind === "ok") return { kind: "ok", page: out.value.page, elapsedMs: out.value.elapsedMs };
    if (out.error === "cancelled") return { kind: "error", error: "cancelled", message: "Cancelled" };
    if (out.error === "timeout") {
      return { kind: "error", error: "timeout", message: `HTML extraction exceeded the ${opts.budgetMs} ms budget` };
    }
    return { kind: "error", error: "crash", message: `HTML extraction failed: ${out.message}` };
  }
}
