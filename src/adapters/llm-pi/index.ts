// spec-M16 adapters/llm-pi — the `LlmClient` over the real pinned `@earendil-works/pi-ai@1.0.4` (D029, PI-1; MS1 gate,
// spec-SP1). One instance per config generation (spec-R110) owns one `MutableModels` collection built with
// `createModels()` (never `/compat`):
//
// - a read-only `CredentialStore` bridged to the app's `SecretStore` (`llm:<provider>` slots; `modify` / `delete`
//   throw — the app, not pi-ai, owns secrets) and an `AuthContext` whose `env()` is always `undefined` and whose
//   `fileExists()` is always `false`, so no ambient credential (env var, AWS profile, ADC file) can resolve
//   (spec-R111, T-LLM-05);
// - only the configured provider registered: the pi-ai built-in of that id, or for `openai_compatible` a
//   `createProvider()` descriptor for `config.llm.baseUrl` over pi-ai's OpenAI-completions API (keyless servers get the
//   placeholder key `local-no-key`, T-LLM-08);
// - configuration resolved before any request (spec-R112): `no_provider`, `unknown_model` (not in pi-ai's catalogue
//   for a built-in provider), `invalid_base_url`, `missing_api_key`, and `unsupported_provider` for a provider whose
//   pi-ai adapter refuses an injected fetch (spec-R118: Google Generative AI — "Custom fetch is not supported";
//   docs/BUILD-LOG.md §MS1);
// - every call passes the key explicitly plus `signal`, `timeoutMs`, `maxRetries`, `maxTokens`, `temperature` (when
//   set) and a per-call `fetch` wrapper with `redirect: "error"`, so a credential is never replayed to another host
//   (spec-R113, R118; T-LLM-13);
// - the `AssistantMessage` is mapped to `LlmRaw` (text blocks concatenated, usage, HTTP status parsed from the
//   provider message, the message redacted and truncated to 500 characters — spec-R117) with transport failures named
//   (`timeout`, `network`, `redirect refused`). `complete()` never rejects (C02).
import { type Api, createModels, createProvider, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { LlmConfigCause, LlmProviderId, LlmRaw, LlmStopReason } from "../../domain/model/index.js";
import { Redactor, redactAndTruncate } from "../../domain/redact/index.js";
import type { LlmCallResult, LlmClient, LlmRequest } from "../../ports/llm.js";
import type { SecretSlot, SecretStore } from "../../ports/secrets.js";

/** The settings this adapter reads (structurally `Config["llm"]`; adapters do not import services). */
export interface PiLlmSettings {
  provider: LlmProviderId | null;
  model: string | null;
  baseUrl: string | null;
  maxRetries: number;
}

export interface PiLlmOptions {
  /** Base fetch the redirect-refusing wrapper calls (default `globalThis.fetch`). Tests count calls through it. */
  fetch?: typeof globalThis.fetch;
  /**
   * Test seam (MS1 gate): replaces a built-in provider model's base URL so the real pi-ai request reaches the
   * 127.0.0.1 recorder. Never set by the app container.
   */
  builtinBaseUrl?: string;
  /** Instance id (T-LLM-15); default a per-process counter. */
  id?: string;
}

/** Keyless OpenAI-compatible servers still need an `apiKey` for pi-ai's auth contract (spec §LLM protocol). */
export const KEYLESS_PLACEHOLDER = "local-no-key";
/** Providers whose pi-ai adapter rejects an injected fetch (spec-R118) — not offered until handled. */
export const FETCH_REFUSING_PROVIDERS: ReadonlySet<LlmProviderId> = new Set<LlmProviderId>(["google"]);
const OPENAI_COMPATIBLE = "openai_compatible";
const STOP_REASONS: ReadonlySet<string> = new Set([
  "stop",
  "length",
  "toolUse",
  "error",
  "aborted",
  "pending",
  "deferred",
]);

let instanceCounter = 0;

/** The read-only credential bridge: pi-ai sees `llm:<provider>` slots, can never write them. */
export function secretCredentialStore(secrets: SecretStore) {
  return {
    async read(providerId: string) {
      const key = await secrets.get(`llm:${providerId}` as SecretSlot);
      return key === null ? undefined : { type: "api_key" as const, key };
    },
    async list() {
      const slots = await secrets.list();
      return slots
        .filter((s) => s.startsWith("llm:"))
        .map((s) => ({ providerId: s.slice(4), type: "api_key" as const }));
    },
    async modify(): Promise<never> {
      throw new Error("customer-finder owns its secrets; the LLM library cannot write them");
    },
    async delete(): Promise<never> {
      throw new Error("customer-finder owns its secrets; the LLM library cannot delete them");
    },
  };
}

/** The ambient-credential lock-out (spec-R111): no environment variable, no credential file is ever visible. */
export const LOCKED_AUTH_CONTEXT = {
  env: async (_name: string): Promise<string | undefined> => undefined,
  fileExists: async (_path: string): Promise<boolean> => false,
};

/** A `Models` collection with the lock-out applied and nothing registered yet. */
export function createLockedModels(secrets: SecretStore): MutableModels {
  return createModels({ credentials: secretCredentialStore(secrets), authContext: LOCKED_AUTH_CONTEXT });
}

function validHttpUrl(u: string | null): URL | null {
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function openAiCompatibleModel(baseUrl: string, modelId: string): Model<"openai-completions"> {
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: OPENAI_COMPATIBLE,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 200_000,
    // the field set every local OpenAI-compatible server accepts (Ollama, LM Studio, llama.cpp, vLLM): `max_tokens`,
    // no `store`, no `developer` role, no `reasoning_effort` (docs/BUILD-LOG.md §MS1)
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
    },
  };
}

type Resolved = { ok: true; model: Model<Api> } | { ok: false; cause: LlmConfigCause; provider?: LlmProviderId };

export class PiLlmClient implements LlmClient {
  readonly provider: LlmProviderId;
  readonly model: string;
  readonly id: string;
  readonly #models: MutableModels;
  readonly #settings: PiLlmSettings;
  readonly #secrets: SecretStore;
  readonly #fetch: typeof globalThis.fetch;
  readonly #resolved: Resolved;

  constructor(settings: PiLlmSettings, secrets: SecretStore, opts: PiLlmOptions = {}) {
    this.provider = settings.provider ?? "anthropic";
    this.model = settings.model ?? "";
    this.id = opts.id ?? `llm-pi-${++instanceCounter}`;
    this.#settings = settings;
    this.#secrets = secrets;
    this.#fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#models = createLockedModels(secrets);
    this.#resolved = this.#register(opts.builtinBaseUrl);
  }

  /** Registers the configured provider and resolves its model (no request, no secret read). */
  #register(builtinBaseUrl: string | undefined): Resolved {
    const s = this.#settings;
    if (!s.provider) return { ok: false, cause: "no_provider" };
    const provider = s.provider;
    if (FETCH_REFUSING_PROVIDERS.has(provider)) return { ok: false, cause: "unsupported_provider", provider };
    if (!s.model) return { ok: false, cause: "unknown_model", provider };
    if (provider === OPENAI_COMPATIBLE) {
      const url = validHttpUrl(s.baseUrl);
      if (!url) return { ok: false, cause: "invalid_base_url", provider };
      const baseUrl = url.href.replace(/\/+$/, "");
      const model = openAiCompatibleModel(baseUrl, s.model);
      this.#models.setProvider(
        createProvider({
          id: OPENAI_COMPATIBLE,
          name: "OpenAI-compatible endpoint",
          baseUrl,
          auth: {
            apiKey: {
              name: "OpenAI-compatible API key (optional)",
              resolve: async ({ credential }) => ({
                auth: { apiKey: credential?.key ? credential.key : KEYLESS_PLACEHOLDER },
                source: credential?.key ? "stored credential" : "keyless placeholder",
              }),
            },
          },
          models: [model],
          api: openAICompletionsApi(),
        }),
      );
      return { ok: true, model };
    }
    const builtin = builtinProviders().find((p) => p.id === provider);
    if (!builtin) return { ok: false, cause: "no_provider", provider };
    this.#models.setProvider(builtin);
    const model = this.#models.getModel(provider, s.model);
    if (!model) return { ok: false, cause: "unknown_model", provider };
    return { ok: true, model: builtinBaseUrl ? { ...model, baseUrl: builtinBaseUrl } : model };
  }

  async complete(req: LlmRequest): Promise<LlmCallResult> {
    const redactor = new Redactor();
    try {
      const r = this.#resolved;
      if (!r.ok) {
        return r.provider
          ? { kind: "config_error", cause: r.cause, provider: r.provider }
          : { kind: "config_error", cause: r.cause };
      }
      let apiKey = await this.#secrets.get(`llm:${this.provider}` as SecretSlot);
      if (this.provider === OPENAI_COMPATIBLE) apiKey = apiKey || KEYLESS_PLACEHOLDER;
      else if (!apiKey) return { kind: "config_error", cause: "missing_api_key", provider: this.provider };
      redactor.register(apiKey);
      if (req.signal.aborted) return raw({ stopReason: "aborted", text: "" });

      const transport = { redirect: false };
      const base = this.#fetch;
      const noRedirectFetch: typeof globalThis.fetch = async (input, init) => {
        try {
          return await base(input, { ...init, redirect: "error" });
        } catch (e) {
          if (isRedirectError(e)) transport.redirect = true;
          throw e;
        }
      };
      const options: Parameters<MutableModels["completeSimple"]>[2] = {
        apiKey,
        signal: req.signal,
        timeoutMs: req.timeoutMs,
        maxRetries: this.#settings.maxRetries,
        maxTokens: req.maxOutputTokens,
        fetch: noRedirectFetch,
      };
      if (req.temperature !== undefined && options) options.temperature = req.temperature;
      const msg = await this.#models.completeSimple(
        r.model,
        { systemPrompt: req.system, messages: [{ role: "user", content: req.user, timestamp: Date.now() }] },
        options,
      );
      const stopReason: LlmStopReason = STOP_REASONS.has(msg.stopReason) ? (msg.stopReason as LlmStopReason) : "error";
      const text = msg.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("");
      const out: LlmRaw = { stopReason: req.signal.aborted ? "aborted" : stopReason, text };
      if (msg.usage && (msg.usage.input > 0 || msg.usage.output > 0)) {
        out.usage = { input: msg.usage.input, output: msg.usage.output };
      }
      if (out.stopReason === "error") {
        const message = msg.errorMessage ?? "request failed";
        const status = parseStatus(message);
        if (status !== undefined) out.status = status;
        out.errorMessage = redactAndTruncate(redactor, describeFailure(message, transport.redirect, req.timeoutMs));
      } else if (out.stopReason === "aborted") {
        out.text = "";
      }
      return raw(out);
    } catch (e) {
      // pi-ai resolves errors as messages; anything thrown here is still an outcome, never a rejection (C02)
      if (req.signal.aborted) return raw({ stopReason: "aborted", text: "" });
      return raw({ stopReason: "error", text: "", errorMessage: redactAndTruncate(redactor, redactor.redactError(e)) });
    }
  }
}

function raw(r: LlmRaw): LlmCallResult {
  return { kind: "raw", raw: r };
}

function isRedirectError(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur instanceof Error && depth < 4; cur = cur.cause, depth++) {
    if (/redirect/i.test(cur.message)) return true;
  }
  return false;
}

/** "401 {…}" (Anthropic SDK), "429: {…}" (OpenAI SDK), "… API error (403): …" (Mistral) → the HTTP status. */
export function parseStatus(message: string): number | undefined {
  const m = /^(\d{3})\b/.exec(message) ?? /\((\d{3})\)/.exec(message);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n >= 100 && n <= 599 ? n : undefined;
}

/** Names transport failures in the provider message so the user sees what happened (§LLM outcomes). */
function describeFailure(message: string, redirect: boolean, timeoutMs: number): string {
  if (redirect) return "redirect refused: the provider answered with a redirect and credentials are never forwarded";
  if (/timed out|timeout/i.test(message)) return `timeout after ${Math.round(timeoutMs / 1000)} s (${message})`;
  if (/^connection error\.?$/i.test(message.trim()) || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(message)) {
    return `network error: the provider could not be reached (${message})`;
  }
  return message;
}
