// FakeProspectSource (spec-M36, A01): scripted SourceOutcomes per call; optional delay honouring the abort signal.
import type { ProspectSource, SearchArea, SourceId, SourceOutcome, SourceSelector } from "../../src/ports/sources.js";

export type SourceScript = SourceOutcome | ((area: SearchArea, selectors: readonly SourceSelector[]) => SourceOutcome);

export class FakeProspectSource implements ProspectSource {
  readonly calls: { area: SearchArea; selectors: readonly SourceSelector[] }[] = [];
  readonly #script: SourceScript[];
  constructor(
    readonly id: SourceId,
    script: SourceScript[] = [],
    private readonly delayMs = 0,
  ) {
    this.#script = [...script];
  }
  push(...s: SourceScript[]): void {
    this.#script.push(...s);
  }
  async query(area: SearchArea, selectors: readonly SourceSelector[], signal: AbortSignal): Promise<SourceOutcome> {
    this.calls.push({ area, selectors });
    const cancelled: SourceOutcome = { kind: "error", message: "Cancelled", retryable: false };
    if (signal.aborted) return cancelled;
    if (this.delayMs > 0) {
      const aborted = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), this.delayMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve(true);
          },
          { once: true },
        );
      });
      if (aborted) return cancelled;
    }
    const next = this.#script.shift();
    if (next === undefined) return { kind: "error", message: "FakeProspectSource: nothing scripted", retryable: false };
    return typeof next === "function" ? next(area, selectors) : next;
  }
}
