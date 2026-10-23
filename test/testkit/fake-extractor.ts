// InProcessExtractor (spec-M36): the HtmlExtractor port over the pure domain extractor, in-process (the worker-thread
// adapter arrives with the worker host at MS11). `slowMs` / `fail` script overruns for tests.
import { htmlToText } from "../../src/domain/heuristics/html.js";
import type { ExtractOptions, ExtractOutcome, HtmlExtractor } from "../../src/ports/html.js";

export class InProcessExtractor implements HtmlExtractor {
  readonly calls: number[] = [];
  constructor(private readonly fail: ((html: string) => ExtractOutcome | null) | null = null) {}
  async extract(
    html: string,
    opts: ExtractOptions & { budgetMs: number },
    signal: AbortSignal,
  ): Promise<ExtractOutcome> {
    this.calls.push(html.length);
    if (signal.aborted) return { kind: "error", error: "cancelled", message: "Cancelled" };
    const scripted = this.fail?.(html);
    if (scripted) return scripted;
    const o: ExtractOptions = {};
    if (opts.maxInputChars !== undefined) o.maxInputChars = opts.maxInputChars;
    if (opts.maxChars !== undefined) o.maxChars = opts.maxChars;
    return { kind: "ok", page: htmlToText(html, o) };
  }
}
