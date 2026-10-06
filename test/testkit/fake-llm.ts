// FakeLlm (spec-M36): scripted `LlmCallResult` per call; records every request (prompts) for assertions.
import type { LlmCallResult, LlmClient, LlmProviderId, LlmRequest } from "../../src/ports/llm.js";

export type LlmScript = LlmCallResult | ((req: LlmRequest) => LlmCallResult | Promise<LlmCallResult>);

export class FakeLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  readonly #script: LlmScript[];
  constructor(
    script: LlmScript[] = [],
    readonly provider: LlmProviderId = "anthropic",
    readonly model = "fake-model",
  ) {
    this.#script = [...script];
  }
  /** Shorthand for a successful text answer. */
  static text(text: string, usage = { input: 10, output: 20 }): LlmCallResult {
    return { kind: "raw", raw: { stopReason: "stop", text, usage } };
  }
  push(...s: LlmScript[]): void {
    this.#script.push(...s);
  }
  get calls(): number {
    return this.requests.length;
  }
  async complete(req: LlmRequest): Promise<LlmCallResult> {
    this.requests.push(req);
    if (req.signal.aborted) return { kind: "raw", raw: { stopReason: "aborted", text: "" } };
    const next = this.#script.shift();
    if (next === undefined)
      return { kind: "raw", raw: { stopReason: "error", text: "", errorMessage: "FakeLlm: no scripted answer" } };
    const out = typeof next === "function" ? await next(req) : next;
    if (req.signal.aborted) return { kind: "raw", raw: { stopReason: "aborted", text: "" } };
    return out;
  }
}
