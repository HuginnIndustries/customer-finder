// adapters/llm-unavailable — placeholder `LlmClient` wired by the app container until the real pi-ai adapter
// (spec-M16, MS1) lands; @earendil-works/pi-ai@1.0.4 waits for pnpm 12's release-age window (D043). Every call returns
// the spec's `config_error` outcome naming the provider (convention C02: never an empty result), so Test Connection,
// discovery, contacts, drafts and type suggestions all fail visibly with the same text. MS1 replaces this module in
// the container's `llmFactory` (one line) and deletes it.
import type { LlmProviderId } from "../../domain/model/index.js";
import type { LlmCallResult, LlmClient, LlmRequest } from "../../ports/llm.js";

export const LLM_NOT_INSTALLED_TEXT = "AI provider support is not installed in this build yet";

export class UnavailableLlmClient implements LlmClient {
  constructor(
    readonly provider: LlmProviderId,
    readonly model: string,
  ) {}

  async complete(_req: LlmRequest): Promise<LlmCallResult> {
    return { kind: "config_error", cause: "not_installed", provider: this.provider };
  }
}
