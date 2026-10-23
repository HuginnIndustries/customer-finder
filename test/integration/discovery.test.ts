// MS8 exit gate: T-DISC-01..23, T-OPS-05, T-SET-07, T-SET-08 on the fake LLM; T-LLM-10 / T-LLM-11 (full forms, closed
// at MS1) run the real pinned pi-ai adapter against the 127.0.0.1 llm-recorder-server through the test services.
// Harness defaults (spec §Acceptance Scenarios): `mode: web` with a configured FakeSearch and `confirm: true` unless
// the row says otherwise.
import { afterEach, describe, expect, it } from "vitest";
import { scoreResult } from "../../src/domain/heuristics/index.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import type { FetchBudgets, FetchOutcome, PageFetcher } from "../../src/ports/fetch.js";
import type { SearchOutcome, SearchRequest } from "../../src/ports/search.js";
import type { DiscoveryRequest, DiscoveryValue, RunStart } from "../../src/services/discovery/index.js";
import { AI_KNOWLEDGE_DISCLOSURE } from "../../src/services/discovery/index.js";
import type { OperationResult } from "../../src/services/operations/index.js";
import { aggregateUsage } from "../../src/services/usage/index.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { FakePageFetcher } from "../testkit/fake-page-fetcher.js";
import { FakeResolver } from "../testkit/fake-resolver.js";
import { FakeSearch } from "../testkit/fake-search.js";
import { LlmRecorderServer, recorderLlmFactory } from "../testkit/llm-recorder-server.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";

const LOC = "Springfield, IL";
/** A model id in pi-ai 1.0.4's Anthropic catalogue (the real adapter refuses unknown models, spec-R112). */
const REAL_MODEL = "claude-sonnet-4-5";
const PUBLIC_IP = "93.184.216.34";
const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});

interface Org {
  name: string;
  host: string;
}
const ORGS: Org[] = [1, 2, 3, 4, 5].map((n) => ({ name: `Springfield Org ${n}`, host: `org${n}.example` }));

function serperBody(items: { title: string; link: string; snippet?: string }[]) {
  return {
    organic: items.map((x, i) => ({ title: x.title, link: x.link, snippet: x.snippet ?? x.title, position: i + 1 })),
  };
}
const orgResults = serperBody(ORGS.map((o) => ({ title: `${o.name} - home`, link: `https://${o.host}/` })));
const llmItems = (orgs: Org[], extra: Record<string, unknown> = {}) =>
  FakeLlm.text(
    JSON.stringify({
      prospects: orgs.map((o, i) => ({
        name: o.name,
        type: "school",
        location: LOC,
        website: `https://${o.host}/`,
        source_ids: [`R${i + 1}`],
        ...extra,
      })),
    }),
  );

async function setup(
  opts: {
    search?: FakeSearch;
    fetcher?: PageFetcher;
    resolver?: FakeResolver;
    providers?: Parameters<typeof configureProviders>[1];
    llmFactory?: Parameters<typeof createTestServices>[0] extends infer O
      ? O extends { llmFactory?: infer F }
        ? F
        : never
      : never;
  } = {},
): Promise<TestServices> {
  const resolver = opts.resolver ?? new FakeResolver(Object.fromEntries(ORGS.map((o) => [o.host, [PUBLIC_IP]])));
  const fetcher =
    opts.fetcher ??
    new FakePageFetcher(
      Object.fromEntries(ORGS.map((o) => [`https://${o.host}/`, `<html><body><h1>${o.name}</h1></body></html>`])),
      resolver,
    );
  const c = createTestContainer({
    resolver,
    fetcher: fetcher as FakePageFetcher,
    search: opts.search ?? new FakeSearch("serper", { body: orgResults }),
  });
  const t = await createTestServices(
    opts.llmFactory ? { container: c, llmFactory: opts.llmFactory } : { container: c },
  );
  live.push(t);
  await configureProviders(t, opts.providers ?? {});
  return t;
}

async function started(
  t: TestServices,
  req: Partial<DiscoveryRequest> = {},
): Promise<OperationResult<DiscoveryValue> & { operationId: string }> {
  const s = await t.discovery.run({ location: LOC, mode: "web", confirm: true, ...req });
  if (s.kind !== "started") throw new Error(`not started: ${s.kind}`);
  return { ...(await s.done), operationId: s.operationId };
}
async function errOf(p: Promise<unknown> | (() => unknown)): Promise<ServiceError> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}
const runRow = (t: TestServices, id: number) => {
  const r = t.store.repos.runs.get(id);
  if (!r) throw new Error("no run row");
  return r;
};
const searchUsage = (t: TestServices, op: string) =>
  t.store.repos.usage.forOperation(op).filter((u) => u.service === "search");
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("discovery: web mode (MS8)", () => {
  it("T-DISC-01 all types: 8 queries, 1 run succeeded, 5 prospects new/web_search with sources, '5 saved, 0 skipped'", async () => {
    const t = await setup();
    t.c.llm.push(llmItems(ORGS));
    const plan = t.discovery.plan({ location: LOC, mode: "web" });
    expect(plan.estimate.total).toBe(29);
    const r = await started(t);
    expect(t.c.search.requests.filter((q) => q.query.endsWith(` in ${LOC}`))).toHaveLength(8);
    expect(new Set(t.c.search.requests.slice(0, 8).map((q) => q.query))).toEqual(
      new Set(plan.queries.map((q) => q.text)),
    );
    expect(r.report.status).toBe("succeeded");
    expect(r.report.steps.at(-1)?.message).toBe("5 saved, 0 skipped");
    const runs = t.store.repos.runs.list(10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "succeeded",
      mode: "web",
      searchProvider: "serper",
      promptVersion: "discovery@2",
    });
    expect(runs[0]?.counts).toMatchObject({ planned: 8, suggested: 5, inserted: 5, duplicate: 0 });
    const ps = t.pipeline.list();
    expect(ps).toHaveLength(5);
    for (const p of ps) {
      expect(p).toMatchObject({ status: "new", provenance: "web_search", searchRunId: runs[0]?.id });
      expect(t.store.repos.prospects.sourcesOf(p.id)).toHaveLength(1);
    }
  });

  it("T-DISC-02 selected types [church, event]: only their queries, round-robin, within budget", async () => {
    const t = await setup();
    const plan = t.discovery.plan({ location: LOC, types: ["church", "event"], mode: "web" });
    expect(plan.queries.map((q) => q.text)).toEqual([
      `churches religious organizations in ${LOC}`,
      `upcoming events festivals in ${LOC}`,
      `church groups ministries in ${LOC}`,
      `community events calendar in ${LOC}`,
      `5K runs charity walks events in ${LOC}`,
      `trade shows conferences in ${LOC}`,
    ]);
    t.c.llm.push(llmItems(ORGS.slice(0, 1)));
    await started(t, { types: ["church", "event"] });
    expect(t.c.search.requests.slice(0, 6).every((q) => plan.queries.some((p) => p.text === q.query))).toBe(true);
  });

  it("T-DISC-03 blank location → 422; no operation, no spend", async () => {
    const t = await setup();
    const e = await errOf(t.discovery.run({ location: "   ", mode: "web", confirm: true }));
    expect(e.httpStatus).toBe(422);
    expect(t.ops.list()).toHaveLength(0);
    expect(t.c.search.requests).toHaveLength(0);
    expect(t.store.repos.runs.list(5)).toHaveLength(0);
  });

  it("T-DISC-04 empty answer: 'No prospects found'; run row `empty`", async () => {
    const t = await setup();
    t.c.llm.push(FakeLlm.text('{"prospects":[]}'));
    const r = await started(t);
    expect(r.report.status).toBe("empty");
    expect(r.report.steps.at(-1)?.message).toBe("No prospects found");
    expect(runRow(t, r.value?.runId as number).status).toBe("empty");
  });

  it("T-DISC-05 AI-knowledge mode (chosen, no search provider): disclosure; rows ai_knowledge, websites null; no search", async () => {
    const t = await setup({ providers: { search: false } });
    const plan = t.discovery.plan({ location: LOC, mode: "ai_knowledge" });
    expect(plan.disclosure).toBe(AI_KNOWLEDGE_DISCLOSURE);
    expect(plan.estimate).toMatchObject({ searchCalls: 0, llmCalls: 1, total: 1 });
    t.c.llm.push(llmItems(ORGS.slice(0, 2)));
    const r = await started(t, { mode: "ai_knowledge" });
    expect(r.report.status).toBe("succeeded");
    const ps = t.pipeline.list();
    expect(ps.map((p) => [p.provenance, p.website])).toEqual([
      ["ai_knowledge", null],
      ["ai_knowledge", null],
    ]);
    expect(t.c.search.requests).toHaveLength(0);
    expect(runRow(t, r.value?.runId as number)).toMatchObject({ mode: "ai_knowledge", searchProvider: null });
    // never chosen implicitly: no mode and nothing ready → needs_coverage, not AI knowledge
    expect((await errOf(t.discovery.run({ location: LOC, confirm: true }))).kind).toBe("needs_coverage");
  });

  it("T-DISC-06 all searches fail (401): run failed 'Web search failed (serper): HTTP 401 …' without key; no AI fallback; spend recorded", async () => {
    const search = new FakeSearch("serper", {
      outcome: {
        kind: "provider_error",
        provider: "serper",
        status: 401,
        message: "HTTP 401 Unauthorized for key serper-key-0123456789abcdef",
        retryable: false,
      },
    });
    const t = await setup({ search });
    const r = await started(t);
    expect(r.report.status).toBe("failed");
    expect(r.report.error?.message).toBe("Web search failed (serper): HTTP 401 Unauthorized for key ***");
    expect(JSON.stringify(r)).not.toContain("serper-key-0123456789abcdef");
    expect(t.c.llm.calls).toBe(0);
    expect(runRow(t, r.value?.runId as number)).toMatchObject({ status: "failed" });
    expect(runRow(t, r.value?.runId as number).errorMessage).not.toContain("serper-key-0123456789abcdef");
    expect(searchUsage(t, r.operationId)).toHaveLength(8);
  });

  it("T-DISC-07 a settings change applies: configure search between two runs, the second web run succeeds", async () => {
    const t = await setup({ providers: { search: false } });
    const e = await errOf(t.discovery.run({ location: LOC, mode: "web", confirm: true }));
    expect(e.kind).toBe("config_error");
    await t.settings.setSecret("search:serper", "serper-key-0123456789abcdef");
    t.settings.update((c) => {
      c.search.provider = "serper";
    });
    t.c.llm.push(llmItems(ORGS.slice(0, 1)));
    expect((await started(t)).report.status).toBe("succeeded");
  });

  it("T-DISC-08 LLM failure 401 / 429 / network: run failed naming the AI provider; never 'No prospects found'", async () => {
    const t = await setup();
    for (const [status, msg] of [
      [401, "401 invalid x-api-key"],
      [429, "429 rate limited"],
      [undefined, "fetch failed: ECONNRESET"],
    ] as const) {
      const raw = { stopReason: "error" as const, text: "", errorMessage: msg, ...(status ? { status } : {}) };
      t.c.llm.push({ kind: "raw", raw });
      const r = await started(t);
      expect(r.report.status).toBe("failed");
      expect(r.report.error?.message).toBe(`AI provider error (anthropic): ${msg}`);
      expect(JSON.stringify(r.report)).not.toContain("No prospects found");
    }
    expect(t.pipeline.list()).toHaveLength(0);
  });

  it("T-DISC-09 malformed output: valid saved, invalid skipped with count, unknown type → other; object root without items fails", async () => {
    const t = await setup();
    t.c.llm.push(
      FakeLlm.text(
        'Here you go:\n```json\n{"prospects":[{"name":"Lincoln Boosters","type":"school"},{"type":"school"},{"name":"Moon Base","type":"spaceship"}]}\n```',
      ),
    );
    const r = await started(t);
    expect(r.report.counts).toMatchObject({ suggested: 2, rejected: 1, inserted: 2 });
    expect(Object.fromEntries(t.pipeline.list().map((p) => [p.name, p.type]))).toEqual({
      "Lincoln Boosters": "school",
      "Moon Base": "other",
    });
    t.c.llm.push(FakeLlm.text('{"items": 3}'));
    const bad = await started(t);
    expect(bad.report.status).toBe("failed");
    expect(bad.report.error?.message).toBe("The AI response could not be read");
  });

  it("T-DISC-10 repeat: an identical second run inserts 0, duplicate_count 5, new run row", async () => {
    const t = await setup();
    t.c.llm.push(llmItems(ORGS), llmItems(ORGS));
    await started(t);
    const r = await started(t);
    expect(r.report.counts).toMatchObject({ inserted: 0, duplicate: 5 });
    expect(runRow(t, r.value?.runId as number).counts).toMatchObject({ inserted: 0, duplicate: 5 });
    expect(t.store.repos.runs.list(10)).toHaveLength(2);
    expect(t.pipeline.list()).toHaveLength(5);
  });

  it("T-DISC-11 atomicity: a store fault on the 3rd insert leaves 0 prospects and the run failed", async () => {
    const t = await setup();
    t.c.llm.push(llmItems(ORGS));
    const orig = t.store.transaction.bind(t.store);
    let inserts = 0;
    (t.store as { transaction: typeof orig }).transaction = ((fn, signal) =>
      orig((tx) => {
        const prospects = Object.create(tx.prospects) as typeof tx.prospects;
        prospects.insertIfNew = (p, at) => {
          if (++inserts === 3) throw new Error("injected store fault");
          return tx.prospects.insertIfNew(p, at);
        };
        return fn({ ...tx, prospects });
      }, signal)) as typeof orig;
    const r = await started(t);
    expect(r.report.status).toBe("failed");
    expect(t.pipeline.list({ trashed: "include" })).toHaveLength(0);
    expect(runRow(t, r.value?.runId as number)).toMatchObject({ status: "failed", errorKind: "internal" });
  });

  it("T-DISC-12 cancel during extraction: 0 prospects, run cancelled, search usage rows present", async () => {
    const t = await setup();
    t.c.llm.push(() => new Promise<never>(() => undefined)); // the provider never answers: the abort alone must finalise
    const s = await t.discovery.run({ location: LOC, mode: "web", confirm: true });
    if (s.kind !== "started") throw new Error("not started");
    while (!t.ops.events(s.operationId).some((e) => e.event === "extracting")) await tick();
    t.ops.cancel(s.operationId);
    const r = await s.done;
    expect(r.report.status).toBe("cancelled");
    const run = t.store.repos.runs.list(1)[0];
    expect(run?.status).toBe("cancelled");
    expect(t.pipeline.list({ trashed: "include" })).toHaveLength(0);
    expect(searchUsage(t, s.operationId)).toHaveLength(8);
  });

  it("T-DISC-13 estimate before spend: plan makes no call; 23 > 15 without confirm → needs_confirmation; with confirm → runs", async () => {
    const t = await setup();
    const plan = t.discovery.plan({ location: LOC, types: ["nonprofit"], mode: "web" });
    expect(plan.estimate.total).toBe(23);
    expect(plan.needsConfirmation).toBe(true);
    expect(t.c.search.requests).toHaveLength(0);
    const s: RunStart = await t.discovery.run({ location: LOC, types: ["nonprofit"], mode: "web" });
    expect(s.kind).toBe("needs_confirmation");
    expect(t.c.search.requests).toHaveLength(0);
    expect(t.c.llm.calls).toBe(0);
    expect(t.store.repos.runs.list(5)).toHaveLength(0);
    t.c.llm.push(llmItems(ORGS.slice(0, 1)));
    expect((await started(t, { types: ["nonprofit"] })).report.status).toBe("succeeded");
  });

  it("T-DISC-14 budgets: 20 candidates, enrichmentLookups 10, concurrency 3 → ≤ 10 searches, ≤ 10 fetches, ≤ 3 in flight, rest skipped_budget", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const track = async <T>(fn: () => Promise<T>): Promise<T> => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 2));
        return await fn();
      } finally {
        inFlight--;
      }
    };
    const cands = Array.from({ length: 20 }, (_, i) => ({
      name: `Candidate${i + 1} Club`,
      host: `candidate${i + 1}.example`,
    }));
    const resolver = new FakeResolver(Object.fromEntries(cands.map((c) => [c.host, [PUBLIC_IP]])));
    const inner = new FakePageFetcher(
      Object.fromEntries(cands.map((c) => [`https://${c.host}/`, "<p>home</p>"])),
      resolver,
    );
    const fetcher: PageFetcher = {
      fetch: (url: string, b: FetchBudgets, s: AbortSignal): Promise<FetchOutcome> =>
        track(() => inner.fetch(url, b, s)),
    };
    const search = new FakeSearch("serper", (req: SearchRequest): Promise<SearchOutcome> => {
      const c = cands.find((x) => req.query.startsWith(`"${x.name}"`));
      return track(async () => ({
        kind: "ok",
        results: c
          ? [
              {
                id: "R1",
                title: `${c.name} Official`,
                snippet: "",
                url: `https://${c.host}/`,
                kind: "organic",
                provider: "serper",
                sourceTag: "serper",
                query: req.query,
                rank: 1,
                retrievedAt: "2026-10-06T08:00:00.000Z",
              },
            ]
          : [
              {
                id: "R1",
                title: "x",
                snippet: "",
                url: "https://listing.example/",
                kind: "organic",
                provider: "serper",
                sourceTag: "serper",
                query: req.query,
                rank: 1,
                retrievedAt: "2026-10-06T08:00:00.000Z",
              },
            ],
      }));
    });
    const t = await setup({ search, fetcher, resolver });
    t.settings.update((c) => {
      c.budgets.enrichmentLookups = 10;
      c.budgets.concurrency = 3;
    });
    t.c.llm.push(FakeLlm.text(JSON.stringify(cands.map((c) => ({ name: c.name, type: "nonprofit" })))));
    const r = await started(t);
    expect(r.report.counts.inserted).toBe(20);
    const official = t.c.search.requests.filter((q) => q.query.includes("official website"));
    expect(official.length).toBeLessThanOrEqual(10);
    expect(official.length).toBe(10);
    expect(inner.requests.length).toBeLessThanOrEqual(10);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    const skipped = t.store.repos.usage.forOperation(r.operationId).filter((u) => u.outcome === "skipped_budget");
    expect(skipped).toHaveLength(10);
    expect(t.pipeline.list({ limit: 100 }).filter((p) => p.website !== null)).toHaveLength(10);
  });

  it("T-DISC-15 enrichment: a facebook.com website is replaced by the high-scoring official host; feed stored, never fetched", async () => {
    const name = "Springfield Rotary Club";
    const good = { title: "Springfield Rotary Club - Official", url: "https://www.springfieldrotary.org/" };
    const weak = { title: "Listings", url: "https://listings.example/rotary" };
    expect(scoreResult(name, good)).toBeGreaterThan(3);
    expect(scoreResult(name, weak)).toBeLessThanOrEqual(3);
    const search = new FakeSearch("serper", {
      body: serperBody([
        { title: "Springfield Rotary on Facebook", link: "https://www.facebook.com/springfieldrotary" },
      ]),
    });
    search.on(`"${name}" ${LOC} official website`, {
      body: serperBody([
        { title: weak.title, link: weak.url },
        { title: good.title, link: good.url },
      ]),
    });
    const resolver = new FakeResolver({ "www.springfieldrotary.org": [PUBLIC_IP] });
    const fetcher = new FakePageFetcher(
      {
        "https://www.springfieldrotary.org/":
          '<html><body><a href="/feedback">Feedback</a><a href="/events/club.ics">Calendar</a><link rel="alternate" type="application/rss+xml" href="/rss.xml"></body></html>',
      },
      resolver,
    );
    const t = await setup({ search, fetcher, resolver });
    t.c.llm.push(
      FakeLlm.text(
        JSON.stringify([
          { name, type: "nonprofit", website: "https://www.facebook.com/springfieldrotary", source_ids: ["R1"] },
        ]),
      ),
    );
    await started(t);
    const p = t.pipeline.list()[0];
    expect(p?.website).toBe("https://www.springfieldrotary.org/");
    expect(p?.calendarFeedUrl).toBe("https://www.springfieldrotary.org/events/club.ics");
    expect(fetcher.requests).toEqual(["https://www.springfieldrotary.org/"]);
  });

  it("T-DISC-16 trashed duplicate: skipped_trashed_count 1; the trashed row is untouched", async () => {
    const t = await setup();
    // D045: a host-key collision is the same organisation only when the names match (token prefix here)
    const old = t.pipeline.create({ name: `${ORGS[0]?.name} (old)`, website: `https://${ORGS[0]?.host}/` });
    t.trash.trash(old.id);
    const before = t.store.repos.prospects.get(old.id, { includeTrashed: true });
    t.c.llm.push(llmItems(ORGS.slice(0, 2)));
    const r = await started(t);
    expect(r.report.counts).toMatchObject({ inserted: 1, skippedTrashed: 1 });
    expect(runRow(t, r.value?.runId as number).counts.skippedTrashed).toBe(1);
    expect(t.store.repos.prospects.get(old.id, { includeTrashed: true })).toEqual(before);
  });

  it("T-DISC-17 partial search failure: 3 of 8 queries 500 → the run continues; warnings list 3 failures", async () => {
    let n = 0;
    const search = new FakeSearch("serper", (req: SearchRequest): SearchOutcome => {
      if (req.query.includes("official website")) return { kind: "empty" };
      return [1, 4, 7].includes(++n)
        ? { kind: "provider_error", provider: "serper", status: 500, message: "HTTP 500", retryable: true }
        : {
            kind: "ok",
            results: [
              {
                id: "R1",
                title: "Org",
                snippet: "",
                url: "https://org1.example/",
                kind: "organic",
                provider: "serper",
                sourceTag: "serper",
                query: req.query,
                rank: 1,
                retrievedAt: "2026-10-06T08:00:00.000Z",
              },
            ],
          };
    });
    const t = await setup({ search });
    t.c.llm.push(llmItems(ORGS.slice(0, 1)));
    const r = await started(t);
    expect(n).toBe(8);
    expect(r.report.status).toBe("succeeded");
    expect(r.report.warnings.filter((w) => w === "Web search failed (serper): HTTP 500")).toHaveLength(3);
    expect(r.report.steps.filter((s) => s.step.startsWith("search: ") && s.outcome === "error")).toHaveLength(3);
    expect(r.report.counts.inserted).toBe(1);
  });

  it("T-DISC-18 no results: run empty 'Web search returned no results for Springfield, IL'; FakeLlm not called", async () => {
    const t = await setup({ search: new FakeSearch("serper", { outcome: { kind: "empty" } }) });
    const r = await started(t);
    expect(r.report.status).toBe("empty");
    expect(r.report.steps.at(-1)?.message).toBe("Web search returned no results for Springfield, IL");
    expect(t.c.llm.calls).toBe(0);
    expect(runRow(t, r.value?.runId as number).status).toBe("empty");
  });

  it("T-DISC-19 a model-proposed URL on a host absent from the results → website null; that host is never fetched", async () => {
    const search = new FakeSearch("serper", { body: orgResults });
    search.on(`"Ghost Org" ${LOC} official website`, { outcome: { kind: "empty" } });
    const t = await setup({ search });
    t.c.llm.push(
      FakeLlm.text(
        JSON.stringify([{ name: "Ghost Org", type: "school", website: "https://evil.example/", source_ids: ["R1"] }]),
      ),
    );
    await started(t);
    expect(t.pipeline.list()[0]?.website).toBeNull();
    expect((t.c.fetcher as FakePageFetcher).requests.some((u) => u.includes("evil.example"))).toBe(false);
  });

  it("T-DISC-20 a `running` row at startup becomes failed / interrupted", async () => {
    const t = await setup();
    const id = t.store.repos.runs.start({
      operationId: "stale-op",
      locationInput: LOC,
      locationQuery: LOC,
      locationResolved: null,
      types: [],
      mode: "web",
      sources: [],
      searchProvider: "serper",
      llmProvider: "anthropic",
      llmModel: "m",
      promptVersion: "discovery@2",
      planned: 8,
    });
    expect(t.discovery.recoverInterrupted()).toBe(1);
    expect(runRow(t, id)).toMatchObject({ status: "failed", errorKind: "interrupted" });
  });

  it("T-DISC-21 profile required: empty business.offering → config_error 'Describe your business …'; no calls", async () => {
    const t = await setup();
    t.settings.update((c) => {
      c.business.offering = "";
    });
    const e = await errOf(t.discovery.run({ location: LOC, mode: "web", confirm: true }));
    expect(e.kind).toBe("config_error");
    expect(e.message).toBe("Describe your business in Settings → Business profile first");
    expect(t.c.search.requests).toHaveLength(0);
    expect(t.c.llm.calls).toBe(0);
  });

  it("T-DISC-22 one at a time: a second run while one runs → 409 operation_busy", async () => {
    const t = await setup();
    t.c.llm.push(
      (req) => new Promise((resolve) => req.signal.addEventListener("abort", () => resolve(FakeLlm.text("[]")))),
    );
    const first = await t.discovery.run({ location: LOC, mode: "web", confirm: true });
    if (first.kind !== "started") throw new Error("not started");
    const e = await errOf(t.discovery.run({ location: LOC, mode: "web", confirm: true }));
    expect(e.kind).toBe("operation_busy");
    expect(e.httpStatus).toBe(409);
    t.ops.cancel(first.operationId);
    await first.done;
  });

  it("T-DISC-23 resolved location: queries use the short name; location_resolved_json stored; no provider geo parameter", async () => {
    const t = await setup();
    const resolved = {
      osm_type: "relation",
      osm_id: 123,
      display_name: "Springfield, Sangamon County, Illinois, United States",
      lat: 39.8,
      lon: -89.65,
      short_name: "Springfield, Illinois, US",
      boundingbox: [39.7, 39.9, -89.8, -89.5] as [number, number, number, number],
      state_code: "IL",
    };
    t.c.llm.push(llmItems(ORGS.slice(0, 1)));
    const r = await started(t, { location: "Springfield", resolved });
    expect(t.c.search.requests[0]?.query).toBe("high schools in Springfield, Illinois, US");
    for (const q of t.c.search.requests)
      expect(Object.keys(q).sort()).toEqual(["idStart", "maxResults", "num", "query", "signal"]);
    const run = runRow(t, r.value?.runId as number);
    expect(run.locationResolved).toEqual(resolved);
    expect(run).toMatchObject({ locationInput: "Springfield", locationQuery: "Springfield, Illinois, US" });
  });
});

describe("operations and settings through discovery (MS8)", () => {
  it("T-OPS-05 report completeness: 2 failed searches + 1 failed enrichment → each in steps with a redacted cause; warnings", async () => {
    let n = 0;
    const search = new FakeSearch("serper", (req: SearchRequest): SearchOutcome => {
      if (req.query.includes("official website")) {
        return {
          kind: "provider_error",
          provider: "serper",
          status: 503,
          message: "upstream down key=serper-key-0123456789abcdef",
          retryable: true,
        };
      }
      return ++n <= 2
        ? {
            kind: "provider_error",
            provider: "serper",
            status: 500,
            message: "HTTP 500 serper-key-0123456789abcdef",
            retryable: true,
          }
        : {
            kind: "ok",
            results: [
              {
                id: "R1",
                title: "Org",
                snippet: "",
                url: "https://org1.example/",
                kind: "organic",
                provider: "serper",
                sourceTag: "serper",
                query: req.query,
                rank: 1,
                retrievedAt: "2026-10-06T08:00:00.000Z",
              },
            ],
          };
    });
    const t = await setup({ search });
    t.c.llm.push(FakeLlm.text(JSON.stringify([{ name: "No Site Org", type: "school" }])));
    const r = await started(t);
    expect(r.report.status).toBe("succeeded");
    const failedSearch = r.report.steps.filter((s) => s.step.startsWith("search: ") && s.outcome === "error");
    expect(failedSearch).toHaveLength(2);
    const failedEnrich = r.report.steps.filter((s) => s.step === "enrich" && s.outcome === "warning");
    expect(failedEnrich).toHaveLength(1);
    expect(r.report.warnings.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(r.report)).not.toContain("serper-key-0123456789abcdef");
    expect(JSON.stringify(r.report)).toContain("***");
  });

  it("T-SET-07 Test Connection ok, then discovery: the LLM call succeeds with the same config and client", async () => {
    const t = await setup();
    t.c.llm.push(FakeLlm.text("OK"), llmItems(ORGS.slice(0, 1)));
    expect((await t.settings.testLlm().done).value?.ok).toBe(true);
    const r = await started(t);
    expect(r.report.status).toBe("succeeded");
    expect(t.llmBuilds).toBe(1); // one LlmClient for the config generation (spec-R110)
    expect(t.c.llm.requests.map((q) => q.promptId)).toEqual(["connection_test@1", "discovery@2"]);
    expect(t.c.llm.requests[0]?.timeoutMs).toBe(t.c.llm.requests[1]?.timeoutMs);
  });

  it("T-SET-08 missing key: test and discovery both show 'AI provider not ready: missing API key for anthropic'", async () => {
    const t = await setup();
    await t.settings.clearSecret("llm:anthropic");
    const test = await t.settings.testLlm().done;
    expect(test.value?.message).toBe("AI provider not ready: missing API key for anthropic");
    const e = await errOf(t.discovery.run({ location: LOC, mode: "web", confirm: true }));
    expect(e.message).toBe("AI provider not ready: missing API key for anthropic");
    expect(t.c.llm.calls).toBe(0);
    expect(t.c.search.requests).toHaveLength(0);
  });

  it("usage: discovery spend is recorded per run (search + llm tokens) and shows in run history", async () => {
    const t = await setup();
    t.c.llm.push(llmItems(ORGS.slice(0, 1)));
    const r = await started(t);
    const h = t.discovery.history(5)[0];
    expect(h?.id).toBe(r.value?.runId);
    expect(h?.spend.byService.search?.requests).toBeGreaterThanOrEqual(8);
    expect(h?.spend.byService.llm?.requests).toBe(1);
    expect(h?.spend.inputTokens).toBe(10);
    const agg = aggregateUsage(t.store, {
      since: "2026-01-01T00:00:00.000Z",
      until: "2027-01-01T00:00:00.000Z",
      groupBy: "service",
    });
    expect(agg.find((x) => x.key === "llm")).toMatchObject({ requests: 1, ok: 1, inputTokens: 10, outputTokens: 20 });
    expect(agg.find((x) => x.key === "search")?.requests).toBe(8);
  });

  it("T-LLM-10 usage (full form): a discovery run through real pi-ai → api_usage row with the recorder's token counts", async () => {
    const rec = await LlmRecorderServer.start();
    try {
      const factory = recorderLlmFactory(rec);
      const t = await setup({ llmFactory: factory });
      t.settings.update((cfg) => {
        cfg.llm.model = REAL_MODEL;
      });
      const answer = llmItems(ORGS.slice(0, 2));
      rec.reply({
        kind: "text",
        text: answer.kind === "raw" ? answer.raw.text : "",
        usage: { input: 321, output: 54 },
      });
      const r = await started(t);
      expect(r.report.status).toBe("succeeded");
      expect(r.value?.prospectIds).toHaveLength(2);
      expect(rec.requests).toHaveLength(1);
      const llmRows = t.store.repos.usage.forOperation(r.operationId).filter((u) => u.service === "llm");
      expect(llmRows).toHaveLength(1);
      expect(llmRows[0]).toMatchObject({ provider: "anthropic", outcome: "ok", inputTokens: 321, outputTokens: 54 });
      expect(t.discovery.history(1)[0]?.spend.inputTokens).toBe(321);
    } finally {
      await rec.close();
    }
  });

  it("T-LLM-11 one client for test and feature (full form): Test Connection then discovery → identical URL, auth header, model; same instance", async () => {
    const rec = await LlmRecorderServer.start();
    try {
      const factory = recorderLlmFactory(rec);
      const t = await setup({ llmFactory: factory });
      t.settings.update((cfg) => {
        cfg.llm.model = REAL_MODEL;
      });
      const answer = llmItems(ORGS.slice(0, 1));
      rec.reply(
        { kind: "text", text: "OK", usage: { input: 5, output: 1 } },
        { kind: "text", text: answer.kind === "raw" ? answer.raw.text : "", usage: { input: 50, output: 10 } },
      );
      expect((await t.settings.testLlm().done).value).toEqual({ ok: true, message: "Connection successful" });
      expect((await started(t)).report.status).toBe("succeeded");
      expect(factory.clients).toHaveLength(1);
      expect(t.llmBuilds).toBe(1);
      const [test, disc] = rec.requests;
      expect(test?.path).toBe(disc?.path);
      expect(test?.headers["x-api-key"]).toBeDefined();
      expect(test?.headers["x-api-key"]).toBe(disc?.headers["x-api-key"]);
      expect((test?.json as { model?: string } | undefined)?.model).toBe(REAL_MODEL);
      expect((disc?.json as { model?: string } | undefined)?.model).toBe(REAL_MODEL);
      // a config change is a new generation → a new client
      t.settings.update((cfg) => {
        cfg.llm.maxOutputTokens = 2048;
      });
      rec.reply({ kind: "text", text: "OK" });
      expect((await t.settings.testLlm().done).value?.ok).toBe(true);
      expect(factory.clients).toHaveLength(2);
      expect(factory.clients[1]?.id).not.toBe(factory.clients[0]?.id);
    } finally {
      await rec.close();
    }
  });
});
