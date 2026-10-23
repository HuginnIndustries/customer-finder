# spec-SP1 — pi-ai 1.0.4 runtime gate (MS1)

**Date:** 2026-10-06 (≈ 22:10Z, after `@earendil-works/pi-ai@1.0.4` — published 2026-10-05T21:44:42Z — cleared
pnpm 12's default 24 h `minimumReleaseAge`). **Node:** 22.22.3 locally; CI runs the same suite on 22.19.0 and 24.21.0.
**Verdict: PI-1 confirmed — the PI-2 trigger was not hit.** Every gate behaviour is pi-ai's own and mappable by the
adapter; no request was wrong, no ambient credential was used, the injected fetch / abort signal / timeout were honoured.

## Method

The real pinned library (installed under the default release-age policy, no override) driven through
`src/adapters/llm-pi` against `test/testkit/llm-recorder-server.ts` (node:http on 127.0.0.1, emulating Anthropic
`/v1/messages` and OpenAI-compatible `/v1/chat/completions` as SSE, recording method / path / headers / body). Built-in
providers are pointed at the recorder by replacing the catalogue model's `baseUrl` (test-only adapter option); the
`openai_compatible` provider uses its configured base URL. No test touches the internet. A throw-away spike script ran
the same calls directly on `createModels()` first; its observations are below and are now asserted by
`test/integration/llm-pi.test.ts`.

## Observed behaviour (pi-ai 1.0.4)

| Probe | Observation | Gate test |
|---|---|---|
| Anthropic, key in the request | `POST /v1/messages?beta=true`, `x-api-key: <key>`, no `Authorization`; `anthropic-version: 2023-06-01`; body `stream: true`, `max_tokens`, system + user with `cache_control: ephemeral`; `stopReason "stop"`, text block | T-LLM-01 |
| OpenAI-compatible | `POST /v1/chat/completions`, `Authorization: Bearer <key>`; body `stream: true`, `stream_options.include_usage`, system + user | T-LLM-01, T-LLM-08 |
| 401 | resolves (never rejects) `stopReason "error"`, `errorMessage` = `401 {…provider body…}` (Anthropic SDK) / `401: {…}` (OpenAI SDK) — the provider body can echo the key → the adapter redacts | T-LLM-02 |
| 429, `maxRetries: 0` | exactly one request; `errorMessage` `429 …` | T-LLM-03 |
| port closed | `stopReason "error"`, `errorMessage "Connection error."` → adapter names it `network error: …` | T-LLM-04 |
| empty SecretStore + `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / … set | with the locked `AuthContext` (`env()` → `undefined`, `fileExists()` → `false`) `models.getAuth(id)` is `undefined` for anthropic, openai, google, openrouter, groq; a `completeSimple` without a key ends `stopReason "error"` "Provider is not configured: anthropic" with **zero** requests. The Anthropic client is built with `authToken: null`, so `ANTHROPIC_AUTH_TOKEN` is not read by the SDK either | T-LLM-05 |
| abort 100 ms into a 5 s delay | `stopReason "aborted"` ("Request aborted") after ≈ 100 ms; the recorder sees the connection closed | T-LLM-06 |
| `timeoutMs: 2000`, 10 s delay | `stopReason "error"`, "Request timed out." after ≈ 2 000 ms → adapter names it `timeout after 2 s (…)` | T-LLM-07 |
| `finish_reason: "length"` / `stop_reason: "max_tokens"` | `stopReason "length"` with the partial text | T-LLM-09 |
| 307 / 302 to a second 127.0.0.1 server, fetch wrapper with `redirect: "error"` | the second server receives nothing; pi-ai reports "Connection error." — the adapter's per-call wrapper sees the redirect error and names it `redirect refused` | T-LLM-13 |
| usage | `usage.input` / `usage.output` equal the recorder's numbers on both protocols | T-LLM-14 |
| custom fetch per provider | anthropic, openai (`openai-responses`), openrouter, groq, xai, mistral (`mistral-conversations`), deepseek: every request goes through the injected fetch (counted). **google** (`google-generative-ai`): the adapter throws "Custom fetch is not supported by the Google Generative AI adapter" — documented library behaviour (`ProviderRequestOptions.fetch`: "Provider adapters that cannot inject a custom implementation may reject it"), not a PI-2 trigger | spec-SP1 row, T-LLM-13 |

## Consequences in the adapter (no PI-2)

- `google` is **not offered** (spec-R118 "a provider adapter that rejects a custom fetch is not offered until
  handled"): `config_error{cause:"unsupported_provider"}` before any request; the web UI no longer lists it; Gemini
  models stay reachable through OpenRouter. Handling it later = an own Google adapter or Google's OpenAI-compatible
  endpoint behind the same injected fetch (needs a live check).
- `openai_compatible` descriptor: `api "openai-completions"`, `compat {maxTokensField: "max_tokens", supportsStore:
  false, supportsDeveloperRole: false, supportsReasoningEffort: false}` — the field set local servers (Ollama, LM
  Studio, llama.cpp, vLLM) accept; keyless servers get `local-no-key`.
- Unknown model ids for built-in providers → `config_error{cause:"unknown_model"}` (spec-R112): pi-ai's static
  catalogue is the source of truth (e.g. `claude-sonnet-4-5`, `gpt-4o-mini`, `deepseek-v4-pro`, `grok-4.3`).
- Egress the SDKs add to every LLM request (documented in docs/privacy.md): `x-stainless-*` headers (OS, arch,
  runtime + version, SDK version), `User-Agent: pi (<os> <release>; <arch>)`; Anthropic adds
  `anthropic-beta: server-side-fallback-…` and, for some models, a `fallbacks` list of other Anthropic models.
