// MS1 exit gate (spec-SP1): the real pinned `@earendil-works/pi-ai@1.0.4` through `adapters/llm-pi` against the
// 127.0.0.1 `llm-recorder-server` — T-LLM-01..09, T-LLM-12..15, plus the per-provider custom-fetch acceptance and the
// library-level ambient-credential lock-out the spike names. No test touches the internet: built-in providers are
// pointed at the recorder through the adapter's test-only `builtinBaseUrl`; `openai_compatible` uses its configured
// base URL. Sentinel key `sk-SEN…0001` (spec §Acceptance Scenarios).
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createLockedModels,
  FETCH_REFUSING_PROVIDERS,
  KEYLESS_PLACEHOLDER,
  PiLlmClient,
  type PiLlmSettings,
  parseStatus,
} from "../../src/adapters/llm-pi/index.js";
import { decodeDiscovery, outcomeMessage } from "../../src/domain/decode/index.js";
import type { LlmCallResult, LlmOutcome, LlmProviderId, LlmRaw } from "../../src/domain/model/index.js";
import type { LlmRequest } from "../../src/ports/llm.js";
import { LlmRecorderServer } from "../testkit/llm-recorder-server.js";
import { MemorySecretStore } from "../testkit/memory-secrets.js";

const SENTINEL = "sk-SENTINEL-0001";
const ANTHROPIC_MODEL = "claude-sonnet-4-5";

let rec: LlmRecorderServer;
beforeAll(async () => {
  rec = await LlmRecorderServer.start();
});
afterAll(async () => {
  await rec.close();
});
afterEach(() => {
  rec.requests.length = 0;
});

function settings(p: Partial<PiLlmSettings> = {}): PiLlmSettings {
  return { provider: "anthropic", model: ANTHROPIC_MODEL, baseUrl: null, maxRetries: 0, ...p };
}

function req(p: Partial<LlmRequest> = {}): LlmRequest {
  return {
    promptId: "discovery@2",
    system: "You are a test.",
    user: "Say OK.",
    signal: new AbortController().signal,
    timeoutMs: 120_000,
    maxOutputTokens: 256,
    ...p,
  };
}

function anthropic(secrets = new MemorySecretStore({ "llm:anthropic": SENTINEL }), extra: Partial<PiLlmSettings> = {}) {
  return new PiLlmClient(settings(extra), secrets, { builtinBaseUrl: rec.origin });
}

function compatible(secrets = new MemorySecretStore(), model = "llama3.1") {
  return new PiLlmClient(settings({ provider: "openai_compatible", model, baseUrl: `${rec.origin}/v1` }), secrets);
}

function rawOf(r: LlmCallResult): LlmRaw {
  if (r.kind !== "raw") throw new Error(`expected a raw result, got ${JSON.stringify(r)}`);
  return r.raw;
}

const header = (i: number, name: string) => rec.requests[i]?.headers[name];

describe("MS1 gate — real pi-ai 1.0.4 against the recorder (spec-SP1)", () => {
  it("pins: the installed library is exactly @earendil-works/pi-ai 1.0.4", () => {
    const pkg = JSON.parse(readFileSync("node_modules/@earendil-works/pi-ai/package.json", "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe("1.0.4");
  });

  it("T-LLM-01 key is sent: x-api-key (Anthropic) / Authorization: Bearer (OpenAI-compatible); stop + text", async () => {
    rec.reply({ kind: "text", text: "OK from anthropic" });
    const a = rawOf(await anthropic().complete(req()));
    expect(a.stopReason).toBe("stop");
    expect(a.text).toBe("OK from anthropic");
    expect(rec.requests[0]?.method).toBe("POST");
    expect(rec.requests[0]?.path).toMatch(/^\/v1\/messages(\?|$)/);
    expect(header(0, "x-api-key")).toBe(SENTINEL);
    expect(header(0, "authorization")).toBeUndefined();
    const body = rec.requests[0]?.json as { model: string; max_tokens: number; stream: boolean };
    expect(body.model).toBe(ANTHROPIC_MODEL);
    expect(body.max_tokens).toBe(256);

    rec.reply({ kind: "text", text: "OK from compat" });
    const o = rawOf(await compatible(new MemorySecretStore({ "llm:openai_compatible": SENTINEL })).complete(req()));
    expect(o).toMatchObject({ stopReason: "stop", text: "OK from compat" });
    expect(rec.requests[1]?.path).toBe("/v1/chat/completions");
    expect(header(1, "authorization")).toBe(`Bearer ${SENTINEL}`);
    expect(header(1, "x-api-key")).toBeUndefined();
    const ob = rec.requests[1]?.json as { model: string; messages: { role: string; content: string }[] };
    expect(ob.model).toBe("llama3.1");
    expect(ob.messages).toEqual([
      { role: "system", content: "You are a test." },
      { role: "user", content: "Say OK." },
    ]);
  });

  it("T-LLM-02 invalid key → provider_error{status:401}, no sentinel in the message, complete() resolves", async () => {
    rec.reply({ kind: "status", status: 401, body: { error: { message: `invalid x-api-key ${SENTINEL}` } } });
    const p = anthropic().complete(req());
    await expect(p).resolves.toBeDefined();
    const r = rawOf(await p);
    expect(r.stopReason).toBe("error");
    expect(r.status).toBe(401);
    expect(r.errorMessage).toContain("invalid x-api-key");
    expect(r.errorMessage).not.toContain(SENTINEL);
    expect((r.errorMessage ?? "").length).toBeLessThanOrEqual(501);
    const o = decodeDiscovery(
      { kind: "raw", raw: r },
      { provider: "anthropic", typeIds: new Set(), sourcedHosts: new Set(), resultIds: new Set(), mode: "web" },
    );
    expect(o).toMatchObject({ kind: "provider_error", status: 401 });
    expect(outcomeMessage(o)).toMatch(/^AI provider error \(anthropic\): /);
    expect(outcomeMessage(o)).not.toContain(SENTINEL);

    // OpenAI-compatible error envelope too
    rec.reply({ kind: "status", status: 401, body: { error: { message: `Incorrect API key provided: ${SENTINEL}` } } });
    const c = rawOf(await compatible(new MemorySecretStore({ "llm:openai_compatible": SENTINEL })).complete(req()));
    expect(c).toMatchObject({ stopReason: "error", status: 401 });
    expect(c.errorMessage).not.toContain(SENTINEL);
  });

  it("T-LLM-03 no silent retries: 429 with maxRetries 0 → exactly one request; provider_error (retryable status)", async () => {
    rec.reply(
      { kind: "status", status: 429, body: { error: { message: "rate limited" } } },
      { kind: "status", status: 429, body: { error: { message: "rate limited" } } },
    );
    const r = rawOf(await anthropic().complete(req()));
    expect(rec.requests).toHaveLength(1);
    expect(r).toMatchObject({ stopReason: "error", status: 429 });
    const c = rawOf(await compatible().complete(req()));
    expect(rec.requests).toHaveLength(2);
    expect(c).toMatchObject({ stopReason: "error", status: 429 });
  });

  it("T-LLM-04 network failure (port closed) → provider_error ~network, no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const spy = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", spy);
    try {
      const closed = await LlmRecorderServer.start();
      const port = closed.port;
      await closed.close();
      const r = rawOf(
        await new PiLlmClient(
          settings({ provider: "openai_compatible", model: "m", baseUrl: `http://127.0.0.1:${port}/v1` }),
          new MemorySecretStore(),
        ).complete(req()),
      );
      expect(r.stopReason).toBe("error");
      expect(r.errorMessage).toMatch(/network/i);
      const a = rawOf(
        await new PiLlmClient(settings(), new MemorySecretStore({ "llm:anthropic": SENTINEL }), {
          builtinBaseUrl: `http://127.0.0.1:${port}`,
        }).complete(req()),
      );
      expect(a.errorMessage).toMatch(/network/i);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", spy);
    }
  });

  it("T-LLM-05 no ambient credentials: empty SecretStore + env sentinels → config_error missing_api_key, zero requests", async () => {
    const saved = {
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
    };
    process.env.ANTHROPIC_API_KEY = "ambient-SENTINEL-anthropic";
    process.env.OPENAI_API_KEY = "ambient-SENTINEL-openai";
    process.env.GEMINI_API_KEY = "ambient-SENTINEL-gemini";
    process.env.ANTHROPIC_AUTH_TOKEN = "ambient-SENTINEL-token";
    process.env.OPENROUTER_API_KEY = "ambient-SENTINEL-openrouter";
    process.env.GROQ_API_KEY = "ambient-SENTINEL-groq";
    try {
      const empty = new MemorySecretStore();
      expect(await anthropic(empty).complete(req())).toEqual({
        kind: "config_error",
        cause: "missing_api_key",
        provider: "anthropic",
      });
      for (const [provider, model] of [
        ["openai", "gpt-4o-mini"],
        ["openrouter", "openai/gpt-4o-mini"],
        ["groq", "llama-3.1-8b-instant"],
      ] as const) {
        const r = await new PiLlmClient(settings({ provider, model }), empty, {
          builtinBaseUrl: `${rec.origin}/v1`,
        }).complete(req());
        expect(r).toEqual({ kind: "config_error", cause: "missing_api_key", provider });
      }
      expect(rec.requests).toHaveLength(0);

      // the library-level lock-out itself (spec-R111): pi-ai's own auth resolution sees no ambient credential, and a
      // request through pi-ai without an explicit key fails as unconfigured before any network access
      const models = createLockedModels(empty);
      const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
      for (const p of builtinProviders()) models.setProvider(p);
      for (const id of ["anthropic", "openai", "google", "openrouter", "groq"]) {
        expect(await models.getAuth(id), id).toBeUndefined();
      }
      const model = models.getModel("anthropic", ANTHROPIC_MODEL);
      expect(model).toBeDefined();
      const msg = await models.completeSimple(
        { ...(model as NonNullable<typeof model>), baseUrl: rec.origin },
        { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      );
      expect(msg.stopReason).toBe("error");
      expect(msg.errorMessage).toMatch(/not configured/i);
      expect(rec.requests).toHaveLength(0);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("T-LLM-06 cancel: abort 100 ms into a 5 s delay → cancelled within 1 s; the recorder sees the connection closed", async () => {
    rec.reply({ kind: "text", text: "too late", delayMs: 5_000 });
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 100);
    const call = await anthropic().complete(req({ signal: ac.signal }));
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(rawOf(call).stopReason).toBe("aborted");
    const o = decodeDiscovery(call, {
      provider: "anthropic",
      typeIds: new Set(),
      sourcedHosts: new Set(),
      resultIds: new Set(),
      mode: "web",
      aborted: true,
    });
    expect(o).toEqual({ kind: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rec.requests).toHaveLength(1);
    expect(rec.requests[0]?.closedEarly).toBe(true);
  });

  it("T-LLM-07 timeout: timeoutMs 2000 against a 10 s delay → provider_error ~timeout within 3 s", async () => {
    rec.reply({ kind: "text", text: "too late", delayMs: 10_000 });
    const t0 = Date.now();
    const r = rawOf(await compatible().complete(req({ timeoutMs: 2_000 })));
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1_900);
    expect(took).toBeLessThan(3_000);
    expect(r.stopReason).toBe("error");
    expect(r.errorMessage).toMatch(/timeout/i);
    expect(rec.requests).toHaveLength(1);
  });

  it("T-LLM-08 keyless local endpoint over plain HTTP: request sent with the placeholder only; ok", async () => {
    rec.reply({ kind: "text", text: '{"prospects":[]}' });
    const r = rawOf(await compatible().complete(req()));
    expect(r).toMatchObject({ stopReason: "stop", text: '{"prospects":[]}' });
    expect(rec.requests).toHaveLength(1);
    expect(header(0, "authorization")).toBe(`Bearer ${KEYLESS_PLACEHOLDER}`);
    const all = JSON.stringify(rec.requests[0]?.headers);
    expect(all).not.toContain("SENTINEL");
    expect(all).not.toMatch(/sk-/);
    // the compat fields every local server accepts (BUILD-LOG §MS1)
    const body = rec.requests[0]?.json as Record<string, unknown>;
    expect(body.max_tokens).toBe(256);
    expect(body).not.toHaveProperty("store");
    expect(body).not.toHaveProperty("max_completion_tokens");
  });

  it("T-LLM-09 truncation: finish_reason length with half a JSON object → unparseable{truncated}", async () => {
    rec.reply({ kind: "text", text: '{"prospects":[{"name":"Emporia High","descr', finish: "length" });
    const call = await compatible().complete(req());
    expect(rawOf(call).stopReason).toBe("length");
    const o = decodeDiscovery(call, {
      provider: "openai_compatible",
      typeIds: new Set(["school"]),
      sourcedHosts: new Set(),
      resultIds: new Set(),
      mode: "web",
    });
    expect(o).toEqual({ kind: "unparseable", reason: "truncated" });
    expect(outcomeMessage(o)).toBe("The AI response was cut off — raise the output-token limit in Settings");

    // and through Anthropic's stop_reason "max_tokens"
    rec.reply({ kind: "text", text: '{"prospects":[', finish: "length" });
    expect(rawOf(await anthropic().complete(req())).stopReason).toBe("length");
  });

  it("T-LLM-12 outcome table (unit): one LlmRaw per row of §LLM outcomes → kind and user message", () => {
    const ctx = {
      provider: "anthropic",
      typeIds: new Set(["school", "other"]),
      sourcedHosts: new Set<string>(),
      resultIds: new Set<string>(),
      mode: "ai_knowledge" as const,
    };
    const raw = (r: Partial<LlmRaw>): LlmCallResult => ({ kind: "raw", raw: { stopReason: "stop", text: "", ...r } });
    const rows: [string, LlmCallResult, boolean, LlmOutcome<unknown>["kind"], RegExp][] = [
      [
        "config_error",
        { kind: "config_error", cause: "missing_api_key", provider: "anthropic" },
        false,
        "config_error",
        /^AI provider not ready: missing API key for anthropic$/,
      ],
      [
        "stopReason error",
        raw({ stopReason: "error", errorMessage: "401 bad key", status: 401 }),
        false,
        "provider_error",
        /^AI provider error \(anthropic\): 401 bad key$/,
      ],
      ["stopReason aborted", raw({ stopReason: "aborted" }), false, "cancelled", /^Cancelled$/],
      ["signal aborted", raw({ text: '{"prospects":[]}' }), true, "cancelled", /^Cancelled$/],
      ["length + decode fails", raw({ stopReason: "length", text: '{"pro' }), false, "unparseable", /cut off/],
      ["stop + empty text", raw({ text: "  " }), false, "unparseable", /^The AI returned an empty response$/],
      ["decode failure", raw({ text: "no json here" }), false, "unparseable", /^The AI response could not be read$/],
      ["root failure", raw({ text: '{"nope":1}' }), false, "unparseable", /^The AI response could not be read$/],
      ["valid root, zero items", raw({ text: '{"prospects":[]}' }), false, "empty", /^No prospects found$/],
      [
        "valid root, ≥ 1 valid item",
        raw({ text: '{"prospects":[{"name":"Emporia High"},{"x":1}]}' }),
        false,
        "ok",
        /^1 saved, 1 skipped \(invalid\)$/,
      ],
      [
        "valid root, all items invalid",
        raw({ text: '{"prospects":[{"x":1}]}' }),
        false,
        "unparseable",
        /no valid items/,
      ],
      ["toolUse", raw({ stopReason: "toolUse" }), false, "provider_error", /unexpected_stop:toolUse$/],
      ["pending", raw({ stopReason: "pending" }), false, "provider_error", /unexpected_stop:pending$/],
      ["deferred", raw({ stopReason: "deferred" }), false, "provider_error", /unexpected_stop:deferred$/],
    ];
    for (const [label, call, aborted, kind, message] of rows) {
      const o = decodeDiscovery(call, { ...ctx, aborted });
      expect(o.kind, label).toBe(kind);
      expect(outcomeMessage(o), label).toMatch(message);
    }
    // a provider error is never shown as "no results" (C02)
    expect(outcomeMessage(decodeDiscovery(raw({ stopReason: "error", errorMessage: "boom" }), ctx))).not.toMatch(
      /No prospects/,
    );
    expect(parseStatus("401 {...}")).toBe(401);
    expect(parseStatus("429: {...}")).toBe(429);
    expect(parseStatus("Mistral API error (403): nope")).toBe(403);
    expect(parseStatus("Connection error.")).toBeUndefined();
  });

  it("T-LLM-13 no credential replay on redirect: 307 to another 127.0.0.1 server → nothing reaches it; provider_error", async () => {
    const other = await LlmRecorderServer.start();
    try {
      rec.reply({ kind: "redirect", status: 307, location: `${other.origin}/v1/messages` });
      const a = rawOf(await anthropic().complete(req()));
      rec.reply({ kind: "redirect", status: 307, location: `${other.origin}/v1/chat/completions` });
      const c = rawOf(await compatible(new MemorySecretStore({ "llm:openai_compatible": SENTINEL })).complete(req()));
      rec.reply({ kind: "redirect", status: 302, location: `${other.origin}/v1/chat/completions` });
      const c2 = rawOf(await compatible(new MemorySecretStore({ "llm:openai_compatible": SENTINEL })).complete(req()));
      for (const r of [a, c, c2]) {
        expect(r.stopReason).toBe("error");
        expect(r.errorMessage).toMatch(/redirect refused/);
      }
      expect(rec.requests).toHaveLength(3);
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("T-LLM-13 providers whose SDK refuses the custom fetch are documented and not offered: google → config_error, no request", async () => {
    expect([...FETCH_REFUSING_PROVIDERS]).toEqual(["google"]);
    const r = await new PiLlmClient(
      settings({ provider: "google", model: "gemini-2.5-flash" }),
      new MemorySecretStore({ "llm:google": SENTINEL }),
      { builtinBaseUrl: rec.origin },
    ).complete(req());
    expect(r).toEqual({ kind: "config_error", cause: "unsupported_provider", provider: "google" });
    expect(rec.requests).toHaveLength(0);
    expect(outcomeMessage({ kind: "config_error", cause: "unsupported_provider", provider: "google" })).toMatch(
      /^AI provider not ready: this provider cannot be used directly/,
    );
  });

  it("spec-SP1 custom fetch acceptance per offered provider: every request goes through the injected fetch", async () => {
    const offered: [LlmProviderId, string][] = [
      ["anthropic", ANTHROPIC_MODEL],
      ["openai", "gpt-4o-mini"],
      ["openrouter", "openai/gpt-4o-mini"],
      ["groq", "llama-3.1-8b-instant"],
      ["xai", "grok-4.3"],
      ["mistral", "mistral-small-latest"],
      ["deepseek", "deepseek-v4-pro"],
    ];
    for (const [provider, model] of offered) {
      rec.requests.length = 0;
      let fetches = 0;
      const counting: typeof fetch = (input, init) => {
        fetches++;
        return fetch(input, init);
      };
      rec.reply({ kind: "status", status: 401, body: { error: { message: "nope" } } });
      const client = new PiLlmClient(
        settings({ provider, model }),
        new MemorySecretStore({ [`llm:${provider}`]: SENTINEL }),
        { builtinBaseUrl: `${rec.origin}/v1`, fetch: counting },
      );
      const r = await client.complete(req());
      expect(r.kind, `${provider} ${JSON.stringify(r)}`).toBe("raw");
      expect(rec.requests.length, provider).toBe(1);
      expect(fetches, provider).toBe(1);
      expect(rawOf(r).stopReason, provider).toBe("error");
      expect(rawOf(r).status, provider).toBe(401);
      const h = JSON.stringify(rec.requests[0]?.headers);
      expect(h, provider).toContain(SENTINEL); // the key travelled only to the configured (recorder) origin
    }
  });

  it("T-LLM-14 usage reported by the adapter equals the recorder's numbers (both wire protocols)", async () => {
    rec.reply({ kind: "text", text: "OK", usage: { input: 123, output: 45 } });
    expect(rawOf(await anthropic().complete(req())).usage).toEqual({ input: 123, output: 45 });
    rec.reply({ kind: "text", text: "OK", usage: { input: 67, output: 8 } });
    expect(rawOf(await compatible().complete(req())).usage).toEqual({ input: 67, output: 8 });
  });

  it("T-LLM-15 one client per config generation: two calls, identical URL / auth header / model; new generation → new instance", async () => {
    const secrets = new MemorySecretStore({ "llm:anthropic": SENTINEL });
    const builds: PiLlmClient[] = [];
    let generation = 0;
    let cached: { generation: number; client: PiLlmClient } | null = null;
    const clientFor = () => {
      if (!cached || cached.generation !== generation) {
        cached = { generation, client: anthropic(secrets) };
        builds.push(cached.client);
      }
      return cached.client;
    };
    const first = clientFor();
    await first.complete(req({ promptId: "connection_test@1" }));
    const second = clientFor();
    await second.complete(req({ promptId: "discovery@2" }));
    expect(second).toBe(first);
    expect(builds).toHaveLength(1);
    const [a, b] = rec.requests;
    expect(a?.path).toBe(b?.path);
    expect(a?.headers["x-api-key"]).toBe(b?.headers["x-api-key"]);
    expect((a?.json as { model?: string } | undefined)?.model).toBe((b?.json as { model?: string } | undefined)?.model);
    expect((a?.json as { model?: string } | undefined)?.model).toBe(ANTHROPIC_MODEL);
    generation++;
    const third = clientFor();
    expect(third).not.toBe(first);
    expect(third.id).not.toBe(first.id);
  });

  it("spec-R112 configuration resolved before any request: no provider, unknown model, bad base URL", async () => {
    const s = new MemorySecretStore({ "llm:anthropic": SENTINEL });
    expect(await new PiLlmClient(settings({ provider: null }), s).complete(req())).toEqual({
      kind: "config_error",
      cause: "no_provider",
    });
    expect(
      await new PiLlmClient(settings({ model: "no-such-model-xyz" }), s, { builtinBaseUrl: rec.origin }).complete(
        req(),
      ),
    ).toEqual({ kind: "config_error", cause: "unknown_model", provider: "anthropic" });
    for (const baseUrl of [null, "ftp://127.0.0.1/v1", "not a url"]) {
      expect(
        await new PiLlmClient(settings({ provider: "openai_compatible", model: "m", baseUrl }), s).complete(req()),
      ).toEqual({ kind: "config_error", cause: "invalid_base_url", provider: "openai_compatible" });
    }
    expect(rec.requests).toHaveLength(0);
  });

  it("spec-R113 temperature passed when set; the signal already aborted → aborted without a request", async () => {
    rec.reply({ kind: "text", text: "OK" });
    await compatible().complete(req({ temperature: 0.3 }));
    expect((rec.requests[0]?.json as { temperature?: number } | undefined)?.temperature).toBe(0.3);
    rec.reply({ kind: "text", text: "OK" });
    await compatible().complete(req());
    expect(rec.requests[1]?.json as object).not.toHaveProperty("temperature");
    const ac = new AbortController();
    ac.abort();
    expect(rawOf(await compatible().complete(req({ signal: ac.signal }))).stopReason).toBe("aborted");
    expect(rec.requests).toHaveLength(2);
  });

  it("the credential bridge is read-only: pi-ai can never write or delete an app secret", async () => {
    const secrets = new MemorySecretStore({ "llm:anthropic": SENTINEL });
    const models = createLockedModels(secrets);
    await expect(models.logout("anthropic")).rejects.toThrow();
    expect(await secrets.get("llm:anthropic")).toBe(SENTINEL);
  });
});
