// spec-M12 ports/llm (spec §LLM protocol). The shapes live in domain/model so the decoder (M11) can use them; this
// port re-exports them and adds the client interface implemented by adapters/llm-pi (MS1).
import type { LlmCallResult, LlmProviderId, LlmRaw } from "../domain/model/index.js";

export type { LlmCallResult, LlmProviderId, LlmRaw };

export interface LlmRequest {
  promptId: `${string}@${number}`; // e.g. "discovery@2" — stored on runs/drafts
  system: string;
  user: string;
  signal: AbortSignal;
  timeoutMs: number;
  maxOutputTokens: number;
  temperature?: number;
}

/** One instance per config generation, shared by Test Connection and every feature (spec-R110). */
export interface LlmClient {
  readonly provider: LlmProviderId;
  readonly model: string;
  /** Never rejects; the adapter catches everything (C02). */
  complete(req: LlmRequest): Promise<LlmCallResult>;
}
