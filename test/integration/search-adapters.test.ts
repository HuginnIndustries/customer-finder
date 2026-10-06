// MS12 exit gate (part 1): the real search adapters (spec-M15) on their real hostnames under undici MockAgent —
// T-SRCH-01..03, T-SRCH-08..12, T-SEC-07 and T-KIT-01 (shared SearchProvider contract on each real adapter).
// MockAgent has net connect disabled: nothing leaves the process.
import { MockAgent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSearchProvider,
  GoogleCseSearch,
  SEARCH_ORIGINS,
  type SearchAdapterOptions,
  SerpApiSearch,
  SerperSearch,
} from "../../src/adapters/search/index.js";
import type { SearchProviderId } from "../../src/domain/model/index.js";
import { Redactor } from "../../src/domain/redact/index.js";
import type { SearchRequest } from "../../src/ports/search.js";
import { type SearchScenario, searchProviderContract } from "../contract/search-provider.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { searchFixture } from "../testkit/fake-search.js";

const VERSION = "0.0.0-test";
const KEYS: Record<SearchProviderId, string> = {
  serper: "serper-SENTINEL-0002",
  serpapi: "serpapi-SENTINEL-0003",
  google_cse: "gcse-SENTINEL-0004",
};
const FIXTURE_DIR: Record<SearchProviderId, "serper" | "serpapi" | "google-cse"> = {
  serper: "serper",
  serpapi: "serpapi",
  google_cse: "google-cse",
};
const PATHS: Record<SearchProviderId, (p: string) => boolean> = {
  serper: (p) => p === "/search",
  serpapi: (p) => p.startsWith("/search.json?"),
  google_cse: (p) => p.startsWith("/customsearch/v1?"),
};
const DRIFT: Record<SearchProviderId, unknown> = {
  serper: { organic: { not: "an array" } },
  serpapi: { organic_results: { not: "an array" } },
  google_cse: { items: { not: "an array" } },
};
const QUERY = "high schools in Springfield, IL";

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
}

const agents: MockAgent[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const a of agents.splice(0)) await a.close();
});

function mockAgent(): MockAgent {
  const a = new MockAgent({ enableCallHistory: true });
  a.disableNetConnect();
  agents.push(a);
  return a;
}

function headersOf(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(h)) for (let i = 0; i + 1 < h.length; i += 2) out[String(h[i]).toLowerCase()] = String(h[i + 1]);
  else if (h && typeof h === "object")
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) out[k.toLowerCase()] = String(v);
  return out;
}

/** An adapter whose fixed origin answers `reply` (status + JSON body or text), recording every request. */
function adapter(
  provider: SearchProviderId,
  reply: { status: number; body?: unknown; headers?: Record<string, string> } | "error" = { status: 200, body: {} },
  extra: Partial<SearchAdapterOptions> = {},
) {
  const agent = mockAgent();
  const seen: Seen[] = [];
  const pool = agent.get(SEARCH_ORIGINS[provider]);
  const icpt = pool.intercept({ path: PATHS[provider], method: provider === "serper" ? "POST" : "GET" });
  if (reply === "error") {
    icpt
      .replyWithError(
        new Error(
          `connect ECONNREFUSED for url https://serpapi.com/search.json?engine=google&q=test&api_key=${KEYS[provider]}`,
        ),
      )
      .persist();
  } else {
    icpt
      .reply(
        reply.status,
        (opts) => {
          seen.push({
            method: opts.method,
            path: opts.path,
            headers: headersOf(opts.headers),
            body: typeof opts.body === "string" ? opts.body : undefined,
          });
          return reply.body === undefined
            ? ""
            : typeof reply.body === "string"
              ? reply.body
              : JSON.stringify(reply.body);
        },
        reply.headers ? { headers: reply.headers } : undefined,
      )
      .persist();
  }
  const redactor = new Redactor();
  const opts: SearchAdapterOptions = {
    key: KEYS[provider],
    googleCx: "abc",
    version: VERSION,
    clock: new FakeClock(),
    redactor,
    dispatcher: agent,
    ...extra,
  };
  return { s: createSearchProvider(provider, opts), seen, agent, redactor };
}

const req = (over: Partial<SearchRequest> = {}): SearchRequest => ({
  query: QUERY,
  num: 5,
  maxResults: 8,
  idStart: 1,
  signal: new AbortController().signal,
  ...over,
});

describe("search adapters (MS12)", () => {
  for (const provider of ["serper", "serpapi", "google_cse"] as const) {
    searchProviderContract(`${provider} (real adapter, MockAgent)`, (scenario: SearchScenario) => {
      const body =
        scenario === "ok"
          ? searchFixture(FIXTURE_DIR[provider])
          : scenario === "empty"
            ? {}
            : scenario === "shape_drift"
              ? DRIFT[provider]
              : { error: "Invalid API key" };
      return adapter(provider, { status: scenario === "provider_error" ? 401 : 200, body }).s;
    });
  }

  it("T-SRCH-01 Serper request shape: POST, X-API-KEY header, UA, JSON {q, num}, no location", async () => {
    const { s, seen } = adapter("serper", { status: 200, body: searchFixture("serper") });
    const out = await s.search(req());
    expect(out.kind).toBe("ok");
    expect(seen).toHaveLength(1);
    const r = seen[0] as Seen;
    expect([r.method, r.path]).toEqual(["POST", "/search"]);
    expect(r.headers["x-api-key"]).toBe(KEYS.serper);
    expect(r.headers["user-agent"]).toBe(`customer-finder/${VERSION}`);
    expect(r.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(r.body ?? "null")).toEqual({ q: QUERY, num: 5 });
  });

  it("T-SRCH-02 SerpAPI request shape: GET search.json?engine=google&q=…&num=5&api_key=…; no location", async () => {
    const { s, seen } = adapter("serpapi", { status: 200, body: searchFixture("serpapi") });
    expect((await s.search(req())).kind).toBe("ok");
    const r = seen[0] as Seen;
    expect(r.method).toBe("GET");
    const q = new URLSearchParams(r.path.split("?")[1]);
    expect([...q.keys()]).toEqual(["engine", "q", "num", "api_key"]);
    expect([q.get("engine"), q.get("q"), q.get("num"), q.get("api_key")]).toEqual(["google", QUERY, "5", KEYS.serpapi]);
    expect(r.headers["user-agent"]).toBe(`customer-finder/${VERSION}`);
  });

  it("T-SRCH-03 Google CSE request shape (A04 F9): key in x-goog-api-key, never in the URL; cx, q (location not duplicated), num ≤ 10", async () => {
    const { s, seen } = adapter("google_cse", { status: 200, body: searchFixture("google-cse") });
    expect((await s.search(req())).kind).toBe("ok");
    await s.search(req({ num: 25 }));
    const q = new URLSearchParams((seen[0] as Seen).path.split("?")[1]);
    expect([...q.keys()]).toEqual(["cx", "q", "num"]);
    expect([q.get("cx"), q.get("q"), q.get("num")]).toEqual(["abc", QUERY, "5"]);
    expect((seen[0] as Seen).headers["x-goog-api-key"]).toBe(KEYS.google_cse);
    expect((seen[0] as Seen).path).not.toContain(KEYS.google_cse);
    expect(new URLSearchParams((seen[1] as Seen).path.split("?")[1]).get("num")).toBe("10");
  });

  it("T-SRCH-08 HTTP errors: 401/403 not retryable, 429/500 retryable; status kept; key redacted", async () => {
    for (const provider of ["serper", "serpapi", "google_cse"] as const) {
      for (const status of [401, 403, 429, 500]) {
        const { s } = adapter(provider, { status, body: { error: `Invalid key ${KEYS[provider]}` } });
        const out = await s.search(req());
        expect(out, `${provider} ${status}`).toMatchObject({
          kind: "provider_error",
          provider,
          status,
          retryable: status === 429 || status === 500,
          reason: "http",
        });
        expect(JSON.stringify(out)).not.toContain(KEYS[provider]);
      }
    }
  });

  it("T-SRCH-09 no redirects: 302 → https://evil.test/ is a provider_error and nothing reaches evil.test", async () => {
    for (const provider of ["serper", "serpapi", "google_cse"] as const) {
      const { s, agent } = adapter(provider, { status: 302, headers: { location: "https://evil.test/collect" } });
      const evil: unknown[] = [];
      agent
        .get("https://evil.test")
        .intercept({ path: () => true, method: () => true })
        .reply(200, (o) => {
          evil.push(o);
          return "";
        })
        .persist();
      const out = await s.search(req());
      expect(out).toMatchObject({ kind: "provider_error", status: 302, reason: "redirect", retryable: false });
      expect(evil).toEqual([]);
      const calls = agent.getCallHistory()?.calls() ?? [];
      expect(calls.map((c) => c.origin)).toEqual([SEARCH_ORIGINS[provider]]);
    }
  });

  it("T-SRCH-10 timeout: a 20 s delay ends as provider_error{timeout} at 15 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const agent = mockAgent();
    agent
      .get(SEARCH_ORIGINS.serper)
      .intercept({ path: "/search", method: "POST" })
      .reply(200, JSON.stringify(searchFixture("serper")))
      .delay(20_000);
    const s = new SerperSearch({
      key: KEYS.serper,
      version: VERSION,
      clock: new FakeClock(),
      redactor: new Redactor(),
      dispatcher: agent,
    });
    let settled: unknown = null;
    const p = s.search(req()).then((o) => {
      settled = o;
      return o;
    });
    await vi.advanceTimersByTimeAsync(14_900);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toMatchObject({
      kind: "provider_error",
      reason: "timeout",
      retryable: true,
      message: "timeout after 15 s",
    });
    await vi.advanceTimersByTimeAsync(10_000);
  });

  it("T-SRCH-11 size cap: a 10 MB body is aborted at 2 MiB → provider_error{too_large}", async () => {
    const huge = `{"organic":[${'{"title":"x","link":"https://a.example/"},'.repeat(250_000)}{}]}`;
    expect(huge.length).toBeGreaterThan(10_000_000);
    const streamed = adapter("serper", { status: 200, body: huge });
    expect(await streamed.s.search(req())).toMatchObject({ kind: "provider_error", reason: "too_large" });
    const announced = adapter("serpapi", {
      status: 200,
      body: "{}",
      headers: { "content-length": String(10 * 1024 * 1024) },
    });
    expect(await announced.s.search(req())).toMatchObject({ kind: "provider_error", reason: "too_large" });
  });

  it("T-SRCH-12 fixed hosts: no origin parameter; an injected origin is ignored", async () => {
    const agent = mockAgent();
    const seen: string[] = [];
    agent
      .get(SEARCH_ORIGINS.serper)
      .intercept({ path: "/search", method: "POST" })
      .reply(200, () => {
        seen.push("serper");
        return "{}";
      });
    const opts = {
      key: KEYS.serper,
      version: VERSION,
      clock: new FakeClock(),
      redactor: new Redactor(),
      dispatcher: agent,
      origin: "https://evil.test",
      baseUrl: "https://evil.test",
    };
    // @ts-expect-error — the public constructor has no origin / baseUrl option
    const s = new SerperSearch({ ...opts, origin: "https://evil.test" });
    expect(await s.search(req())).toEqual({ kind: "empty" });
    expect(seen).toEqual(["serper"]);
    expect(Object.isFrozen(SEARCH_ORIGINS)).toBe(true);
    expect([new SerpApiSearch(opts).id, new GoogleCseSearch(opts).id]).toEqual(["serpapi", "google_cse"]);
  });

  it("T-SEC-07 query-string keys in undici errors are redacted before leaving the adapter", async () => {
    for (const provider of ["serpapi", "google_cse"] as const) {
      const { s } = adapter(provider, "error");
      const out = await s.search(req());
      expect(out).toMatchObject({ kind: "provider_error", reason: "network", retryable: true });
      const text = JSON.stringify(out);
      expect(text).not.toContain(KEYS[provider]);
      expect(text).toContain("api_key=***");
    }
  });

  it("cancel: an abort during the request yields cancelled, never a rejection", async () => {
    const agent = mockAgent();
    agent.get(SEARCH_ORIGINS.serper).intercept({ path: "/search", method: "POST" }).reply(200, "{}").delay(5_000);
    const s = new SerperSearch({
      key: KEYS.serper,
      version: VERSION,
      clock: new FakeClock(),
      redactor: new Redactor(),
      dispatcher: agent,
    });
    const ac = new AbortController();
    const p = s.search(req({ signal: ac.signal }));
    setTimeout(() => ac.abort(), 20);
    expect(await p).toEqual({ kind: "cancelled" });
  });
});
