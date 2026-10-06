// spec-M12 ports/html — HTML → text extraction, run off the main thread by the worker host (spec-R130).
import type { ExtractOptions, PageText } from "../domain/heuristics/html.js";

export type { ExtractOptions, PageText };

export type ExtractOutcome =
  | {
      kind: "ok";
      page: PageText /** Parse time measured inside the worker (excludes thread start-up). */;
      elapsedMs?: number;
    }
  | { kind: "error"; error: "timeout" | "crash" | "cancelled"; message: string };

export interface HtmlExtractor {
  /** Never rejects; an overrun terminates the worker and reports `timeout` (page skipped with a warning). */
  extract(html: string, opts: ExtractOptions & { budgetMs: number }, signal: AbortSignal): Promise<ExtractOutcome>;
}
