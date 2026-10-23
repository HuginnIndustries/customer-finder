// spec-M21 services/settings — load / validate / migrate / save the config (spec-R010, R011, R023), secrets
// set / clear / presence (spec-R015…R017), one LlmClient per config generation shared by Test Connection and every
// feature (spec-R018, R110), truthful connection tests (spec-R019), provider health records (spec-R020).
// Layer S1: imports operations / usage (S0), domain and ports.
import { outcomeMessage } from "../../domain/decode/index.js";
import type { LlmConfigCause, LlmProviderId, SearchOutcome, SearchProviderId } from "../../domain/model/index.js";
import { LLM_PROVIDERS, SEARCH_PROVIDERS, ServiceError } from "../../domain/model/index.js";
import { PROFILE_REQUIRED_MESSAGE, profileReady } from "../../domain/prompts/index.js";
import type { Redactor } from "../../domain/redact/index.js";
import { redactAndTruncate } from "../../domain/redact/index.js";
import type { Clock } from "../../ports/clock.js";
import type { LlmCallResult, LlmClient } from "../../ports/llm.js";
import type { Logger } from "../../ports/logger.js";
import type { SearchProvider } from "../../ports/search.js";
import type { SecretSlot, SecretStore } from "../../ports/secrets.js";
import type { Store } from "../../ports/store.js";
import type { UsageLedger } from "../../ports/usage.js";
import { emptyReport, type OperationManager, type OperationResult } from "../operations/index.js";
import {
  CONFIG_VERSION,
  type Config,
  DEFAULT_CONFIG,
  GOOGLE_CX_MESSAGE,
  type LlmSettings,
  migrateConfig,
  validateConfig,
  validateStoredConfig,
} from "./config.js";

export * from "./config.js";

export type LlmFactory = (llm: LlmSettings, ctx: { secrets: SecretStore; generation: number }) => LlmClient;
export type SearchFactory = (
  provider: SearchProviderId,
  opts: { key: string; googleCx: string | null; resultsPerQuery: number },
) => SearchProvider;

export const CONNECTION_OK = "Connection successful";
export const SEARCH_REQUIRED_MESSAGE = "Provider and API key are required";
export const LLM_TEST_SYSTEM = "You are a connection test.";
export const LLM_TEST_USER = "Reply with the single word OK.";
export const SEARCH_TEST_QUERY = "test";

export interface TestResult {
  ok: boolean;
  message: string;
}

export interface HealthRecord {
  kind: "llm" | "search";
  provider: string;
  lastOutcome: string;
  at: string;
  message: string | null;
  driftCount: number;
}

export type LlmReadiness =
  | { ok: true; client: LlmClient; provider: LlmProviderId }
  | { ok: false; cause: LlmConfigCause; provider?: string; message: string };

export type SearchReadiness =
  | { ok: true; provider: SearchProvider; id: SearchProviderId }
  | { ok: false; message: string; reason: "not_configured" | "missing_key" | "missing_cx" };

const KEYLESS: ReadonlySet<string> = new Set(["openai_compatible"]);
/**
 * Providers the LLM adapter cannot serve (MS1, spec-R118: pi-ai's Google adapter refuses an injected fetch). Mirrors
 * `adapters/llm-pi` FETCH_REFUSING_PROVIDERS so readiness names the cause before asking for a key.
 */
export const UNSUPPORTED_LLM_PROVIDERS: ReadonlySet<string> = new Set(["google"]);

export function isSecretSlot(slot: string): slot is SecretSlot {
  const [kind, id] = slot.split(":");
  if (kind === "llm") return (LLM_PROVIDERS as readonly string[]).includes(id ?? "");
  if (kind === "search") return (SEARCH_PROVIDERS as readonly string[]).includes(id ?? "");
  return false;
}

/** "Web search failed (<provider>): <redacted message>" (spec-R056) — also the search test's failure text. */
export function searchFailureMessage(outcome: SearchOutcome, provider: string, redactor: Redactor): string {
  switch (outcome.kind) {
    case "provider_error":
      return `Web search failed (${provider}): ${redactAndTruncate(redactor, outcome.message)}`;
    case "shape_drift":
      return `Web search failed (${provider}): unexpected response shape (${redactAndTruncate(redactor, outcome.detail)})`;
    case "config_error":
      return `Web search failed (${provider}): ${redactAndTruncate(redactor, outcome.cause)}`;
    case "budget_exhausted":
      return `Web search failed (${provider}): budget exhausted`;
    case "cancelled":
      return "Cancelled";
    default:
      return `Web search failed (${provider})`;
  }
}

export class SettingsService {
  #config: Config = DEFAULT_CONFIG;
  #generation = 0;
  #llm: { generation: number; client: LlmClient } | null = null;
  #search: { key: string; client: SearchProvider } | null = null;
  readonly #health = new Map<string, HealthRecord>();

  constructor(
    private readonly deps: {
      store: Store;
      secrets: SecretStore;
      redactor: Redactor;
      clock: Clock;
      ops: OperationManager;
      usage: UsageLedger;
      llmFactory: LlmFactory;
      searchFactory: SearchFactory;
      logger?: Logger;
    },
  ) {}

  /**
   * Loads the stored config (migrating older versions with the pure functions of config.ts), refuses a newer
   * version (spec-R023), writes the defaults on first start, and registers every stored secret with the redactor.
   */
  async init(): Promise<Config> {
    const row = this.deps.store.repos.config.load();
    if (row === null) {
      this.deps.store.repos.config.save(CONFIG_VERSION, DEFAULT_CONFIG);
      this.#config = DEFAULT_CONFIG;
    } else {
      const m = migrateConfig(row.value, row.configVersion);
      if (!m.ok) {
        throw new ServiceError(
          "config_error",
          m.error === "newer"
            ? `The configuration was written by a newer customer-finder (config version ${m.version}); update the app`
            : "The stored configuration cannot be read",
        );
      }
      const v = validateStoredConfig(m.value);
      if (!v.ok) throw new ServiceError("config_error", "The stored configuration is invalid", { fields: v.errors });
      if (m.from !== CONFIG_VERSION) this.deps.store.repos.config.save(CONFIG_VERSION, v.config);
      this.#config = v.config;
    }
    this.#generation++;
    for (const slot of await this.deps.secrets.list()) this.deps.redactor.register(await this.deps.secrets.get(slot));
    return this.#config;
  }

  /** The config in force; operations read it once at their start (hot reload, spec-R011). */
  current(): Config {
    return this.#config;
  }

  get generation(): number {
    return this.#generation;
  }

  /** Atomic save (spec-R010): an invalid config → 422 with field errors and the previous config stays in force. */
  save(candidate: unknown): Config {
    const v = validateConfig(candidate);
    if (!v.ok) throw new ServiceError("validation", "Invalid configuration", { fields: v.errors });
    this.deps.store.repos.config.save(CONFIG_VERSION, v.config);
    const llmChanged = JSON.stringify(v.config.llm) !== JSON.stringify(this.#config.llm);
    this.#config = v.config;
    if (llmChanged) {
      this.#generation++;
      this.#llm = null;
    }
    this.#search = null;
    return this.#config;
  }

  /** Applies `fn` to a copy of the current config and saves it. */
  update(fn: (c: Config) => void): Config {
    const copy = structuredClone(this.#config);
    fn(copy);
    return this.save(copy);
  }

  async view(): Promise<{ config: Config; secrets: Record<string, { present: boolean }>; secretBackend: string }> {
    const present = new Set(await this.deps.secrets.list());
    const secrets: Record<string, { present: boolean }> = {};
    for (const p of LLM_PROVIDERS) if (!KEYLESS.has(p)) secrets[`llm:${p}`] = { present: present.has(`llm:${p}`) };
    for (const p of SEARCH_PROVIDERS) secrets[`search:${p}`] = { present: present.has(`search:${p}`) };
    return { config: this.#config, secrets, secretBackend: this.deps.secrets.backend };
  }

  /** Write-only (spec-R016); the value is registered with the redactor before anything else sees it (spec-R017). */
  async setSecret(slot: string, value: string): Promise<void> {
    if (!isSecretSlot(slot)) throw new ServiceError("validation", `Unknown secret slot ${slot}`);
    if (typeof value !== "string" || value.trim() === "") throw new ServiceError("validation", "The secret is empty");
    this.deps.redactor.register(value);
    await this.deps.secrets.set(slot, value);
    this.#search = null;
  }

  async clearSecret(slot: string): Promise<void> {
    if (!isSecretSlot(slot)) throw new ServiceError("validation", `Unknown secret slot ${slot}`);
    await this.deps.secrets.delete(slot);
    this.#search = null;
  }

  /** spec-R030: the business profile is required before any LLM use case. */
  requireProfile(): void {
    if (!profileReady(this.#config.business)) throw new ServiceError("config_error", PROFILE_REQUIRED_MESSAGE);
  }

  /**
   * The LLM client of the current config generation (spec-R110). Configuration is resolved before any request
   * (spec-R112): no provider, no model, a keyless server without base URL, or a keyed provider without its key →
   * `config_error` with the same text Test Connection and features show.
   */
  async llm(): Promise<LlmReadiness> {
    const c = this.#config.llm;
    const fail = (cause: LlmConfigCause, provider?: string): LlmReadiness => {
      const r: LlmReadiness = {
        ok: false,
        cause,
        message: outcomeMessage(provider ? { kind: "config_error", cause, provider } : { kind: "config_error", cause }),
      };
      if (provider) r.provider = provider;
      return r;
    };
    if (!c.provider) return fail("no_provider");
    if (UNSUPPORTED_LLM_PROVIDERS.has(c.provider)) return fail("unsupported_provider", c.provider);
    if (!c.model) return fail("unknown_model", c.provider);
    if (KEYLESS.has(c.provider)) {
      if (!c.baseUrl) return fail("invalid_base_url", c.provider);
    } else if ((await this.deps.secrets.get(`llm:${c.provider}`)) === null) {
      return fail("missing_api_key", c.provider);
    }
    if (!this.#llm || this.#llm.generation !== this.#generation) {
      this.#llm = {
        generation: this.#generation,
        client: this.deps.llmFactory(c, { secrets: this.deps.secrets, generation: this.#generation }),
      };
    }
    return { ok: true, client: this.#llm.client, provider: c.provider };
  }

  /** The configured search provider (same instance for the test and features while key and config are unchanged). */
  async search(): Promise<SearchReadiness> {
    const c = this.#config.search;
    if (c.provider === "none") return { ok: false, reason: "not_configured", message: SEARCH_REQUIRED_MESSAGE };
    const key = await this.deps.secrets.get(`search:${c.provider}`);
    if (key === null) return { ok: false, reason: "missing_key", message: SEARCH_REQUIRED_MESSAGE };
    if (c.provider === "google_cse" && !c.googleCx)
      return { ok: false, reason: "missing_cx", message: GOOGLE_CX_MESSAGE };
    this.deps.redactor.register(key);
    const cacheKey = JSON.stringify([c.provider, key, c.googleCx, c.resultsPerQuery]);
    if (!this.#search || this.#search.key !== cacheKey) {
      this.#search = {
        key: cacheKey,
        client: this.deps.searchFactory(c.provider, { key, googleCx: c.googleCx, resultsPerQuery: c.resultsPerQuery }),
      };
    }
    return { ok: true, provider: this.#search.client, id: c.provider };
  }

  /** LLM Test Connection (spec-R018, R019) as an operation (1 min deadline). */
  testLlm(): { operationId: string; done: Promise<OperationResult<TestResult>> } {
    return this.deps.ops.start("test_llm", async (ctx) => {
      const ready = await this.llm();
      if (!ready.ok) return testOutcome({ ok: false, message: ready.message }, "config_error");
      const cfg = this.#config.llm;
      const started = this.deps.clock.now().getTime();
      const req = {
        promptId: "connection_test@1" as const,
        system: LLM_TEST_SYSTEM,
        user: LLM_TEST_USER,
        signal: ctx.signal,
        timeoutMs: cfg.timeoutMs,
        maxOutputTokens: Math.min(cfg.maxOutputTokens, 64),
      };
      const call: LlmCallResult = await ready.client.complete(
        cfg.temperature === null ? req : { ...req, temperature: cfg.temperature },
      );
      const result = this.classifyLlmProbe(call, ready.provider, ctx.signal.aborted);
      this.recordLlmUsage(ctx.id, "test_llm", ready.provider, call, result.ok, started, ctx.signal.aborted);
      const kind = call.kind === "config_error" ? "config_error" : ctx.signal.aborted ? "cancelled" : "provider_error";
      return testOutcome(result, result.ok ? null : kind);
    });
  }

  /** Search Test Connection (spec-R019): query `test`, num 1; ok or empty = success. */
  testSearch(): { operationId: string; done: Promise<OperationResult<TestResult>> } {
    return this.deps.ops.start("test_search", async (ctx) => {
      const ready = await this.search();
      if (!ready.ok) return testOutcome({ ok: false, message: ready.message }, "config_error");
      const started = this.deps.clock.now().getTime();
      const out = await ready.provider.search({
        query: SEARCH_TEST_QUERY,
        num: 1,
        maxResults: 1,
        idStart: 1,
        signal: ctx.signal,
      });
      this.noteSearchOutcome(ready.id, out);
      const ok = out.kind === "ok" || out.kind === "empty";
      this.deps.usage.record({
        operationId: ctx.id,
        operationKind: "test_search",
        service: "search",
        provider: ready.id,
        outcome: ok ? "ok" : out.kind === "cancelled" ? "cancelled" : "error",
        durationMs: this.deps.clock.now().getTime() - started,
      });
      return testOutcome(
        ok
          ? { ok: true, message: CONNECTION_OK }
          : { ok: false, message: searchFailureMessage(out, ready.id, this.deps.redactor) },
        ok ? null : out.kind === "cancelled" ? "cancelled" : "provider_error",
      );
    });
  }

  /** Success = `stopReason "stop"` and non-empty text (spec-R019). */
  classifyLlmProbe(call: LlmCallResult, provider: string, aborted: boolean): TestResult {
    if (call.kind === "config_error") {
      return {
        ok: false,
        message: outcomeMessage({ kind: "config_error", cause: call.cause, provider: call.provider ?? provider }),
      };
    }
    const raw = call.raw;
    let result: TestResult;
    if (aborted || raw.stopReason === "aborted") result = { ok: false, message: "Cancelled" };
    else if (raw.stopReason === "error") {
      result = {
        ok: false,
        message: `AI provider error (${provider}): ${redactAndTruncate(this.deps.redactor, raw.errorMessage ?? "request failed")}`,
      };
    } else if (raw.stopReason === "stop" && raw.text.trim() !== "") result = { ok: true, message: CONNECTION_OK };
    else if (raw.stopReason === "stop" || raw.stopReason === "length") {
      result = { ok: false, message: "The AI returned an empty response" };
    } else result = { ok: false, message: `AI provider error (${provider}): unexpected_stop:${raw.stopReason}` };
    this.noteHealth("llm", provider, result.ok ? "ok" : raw.stopReason, result.ok ? null : result.message);
    return result;
  }

  /** One `api_usage` row per LLM call, with the token counts the library reported (spec-R115). */
  recordLlmUsage(
    operationId: string,
    kind: "test_llm" | "discover" | "find_contacts" | "draft" | "suggest_types",
    provider: string,
    call: LlmCallResult,
    ok: boolean,
    startedMs: number,
    aborted: boolean,
    extra: { prospectId?: number | null; searchRunId?: number | null } = {},
  ): void {
    const usage = call.kind === "raw" ? call.raw.usage : undefined;
    this.deps.usage.record({
      operationId,
      operationKind: kind,
      service: "llm",
      provider,
      outcome: aborted ? "cancelled" : ok ? "ok" : "error",
      inputTokens: usage?.input ?? null,
      outputTokens: usage?.output ?? null,
      durationMs: this.deps.clock.now().getTime() - startedMs,
      ...extra,
    });
  }

  /** Health per provider (spec-R020): last outcome, time, redacted message, drift count since the last success. */
  noteHealth(kind: "llm" | "search", provider: string, outcome: string, message: string | null, drift = false): void {
    const key = `${kind}:${provider}`;
    const prev = this.#health.get(key);
    const ok = outcome === "ok" || outcome === "empty";
    this.#health.set(key, {
      kind,
      provider,
      lastOutcome: outcome,
      at: this.deps.clock.nowIso(),
      message: message === null ? null : redactAndTruncate(this.deps.redactor, message),
      driftCount: ok && !drift ? 0 : (prev?.driftCount ?? 0) + (drift ? 1 : 0),
    });
  }

  noteSearchOutcome(provider: string, out: SearchOutcome): void {
    if (out.kind === "cancelled") return;
    if (out.kind === "shape_drift") this.noteHealth("search", provider, "shape_drift", out.detail, true);
    else if (out.kind === "ok" && (out.driftCount ?? 0) > 0) {
      this.noteHealth("search", provider, "ok", `${out.driftCount} result(s) with an unexpected shape`, true);
    } else if (out.kind === "ok" || out.kind === "empty") this.noteHealth("search", provider, out.kind, null);
    else this.noteHealth("search", provider, out.kind, searchFailureMessage(out, provider, this.deps.redactor));
  }

  health(): HealthRecord[] {
    return [...this.#health.values()].sort((a, b) => (a.kind + a.provider).localeCompare(b.kind + b.provider));
  }
}

function testOutcome(
  result: TestResult,
  errorKind: "config_error" | "provider_error" | "cancelled" | null,
): OperationResult<TestResult> {
  const report = emptyReport(result.ok ? "succeeded" : errorKind === "cancelled" ? "cancelled" : "failed");
  report.steps.push({
    step: "test",
    outcome: result.ok ? "ok" : errorKind === "cancelled" ? "cancelled" : "error",
    message: result.message,
  });
  if (!result.ok && errorKind) report.error = { kind: errorKind, message: result.message };
  return { report, value: result };
}
