// MS7 exit gate: T-OPS-01..03, T-OPS-06, T-SET-01..04, T-SET-06, T-SET-09..13, T-CAT-01..04, T-PIPE-01..08,
// T-TRASH-02..05 — the core services (operations, settings, catalogue, pipeline, trash) over a real SQLite store and
// the testkit fakes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteStoreOpener } from "../../src/adapters/sqlite/index.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import { planWeb } from "../../src/domain/planner/index.js";
import { quotedTypeList } from "../../src/domain/prompts/index.js";
import {
  emptyReport,
  LOCK_DISCOVERY,
  OperationManager,
  type OperationResult,
} from "../../src/services/operations/index.js";
import { DAY_MS, PURGE_CONFIRMATION_TEXT } from "../../src/services/trash/index.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { SeqIds } from "../testkit/fake-misc.js";
import { searchFixture } from "../testkit/fake-search.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});
async function services(opts: Parameters<typeof createTestServices>[0] = {}): Promise<TestServices> {
  const t = await createTestServices(opts);
  live.push(t);
  return t;
}
function errOf(fn: () => unknown): ServiceError {
  try {
    fn();
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const sleepReal = (ms: number) => new Promise((r) => setTimeout(r, ms));

function addProspect(t: TestServices, name: string, extra: Record<string, unknown> = {}): number {
  return t.pipeline.create({ name, location: "Springfield, IL", ...extra }).id;
}

describe("operations (MS7)", () => {
  it("T-OPS-01 cancel propagates to every pending adapter call within 1 s; report cancelled", async () => {
    const t = await services();
    await configureProviders(t);
    const signals: AbortSignal[] = [];
    const pending = (signal: AbortSignal) =>
      new Promise<never>((_r, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    t.c.llm.push((req) => {
      signals.push(req.signal);
      return pending(req.signal);
    });
    t.c.search.on("q", (req) => {
      signals.push(req.signal);
      return pending(req.signal);
    });
    const { operationId, done } = t.ops.start("discover", async (ctx) => {
      await Promise.all([
        t.c.llm.complete({
          promptId: "x@1",
          system: "s",
          user: "u",
          signal: ctx.signal,
          timeoutMs: 1000,
          maxOutputTokens: 10,
        }),
        t.c.search.search({ query: "q", num: 1, maxResults: 1, idStart: 1, signal: ctx.signal }),
      ]);
      return { report: emptyReport("succeeded") };
    });
    await tick();
    expect(signals).toHaveLength(2);
    const at = Date.now();
    expect(t.ops.cancel(operationId)).toBe(true);
    const r = await done;
    expect(Date.now() - at).toBeLessThan(1000);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(r.report.status).toBe("cancelled");
    expect(r.report.error?.kind).toBe("cancelled");
    expect(t.ops.events(operationId).at(-1)?.event).toBe("cancelled");
  });

  it("T-OPS-02 late results are fenced: an LLM answer 200 ms after cancel writes nothing", async () => {
    const t = await services();
    await configureProviders(t);
    let cancelledAt = 0;
    let wrote = false;
    t.c.llm.push(async () => {
      while (cancelledAt === 0) await sleepReal(5);
      await sleepReal(200);
      return FakeLlm.text('{"prospects":[{"name":"Late Org","type":"school"}]}');
    });
    let opDone: Promise<{ report: { status: string } }> = Promise.resolve({ report: { status: "unset" } });
    const finished = new Promise<void>((resolveFinished) => {
      const { operationId, done } = t.ops.start("discover", async (ctx) => {
        try {
          await t.c.llm.complete({
            promptId: "x@1",
            system: "s",
            user: "u",
            signal: ctx.signal,
            timeoutMs: 1,
            maxOutputTokens: 1,
          });
          // the late answer arrives after cancel: every write checks the signal (store commit check)
          t.store.transaction((tx) => {
            tx.prospects.insertIfNew(
              {
                name: "Late Org",
                type: "school",
                location: null,
                description: null,
                eventName: null,
                eventDate: null,
                eventDateText: null,
                website: null,
                calendarFeedUrl: null,
                mainEmail: null,
                mainPhone: null,
                address: null,
                provenance: "web_search",
                fieldSources: {},
                searchRunId: null,
                dedupeKey: "name:late org|",
              },
              t.c.clock.nowIso(),
            );
            wrote = true;
          }, ctx.signal);
        } finally {
          resolveFinished();
        }
        return { report: emptyReport("succeeded") };
      });
      setTimeout(() => {
        t.ops.cancel(operationId);
        cancelledAt = Date.now();
      }, 10);
      opDone = done;
    });
    await finished;
    // awaited (review A02 F10): the operation reports `cancelled`
    expect((await opDone).report.status).toBe("cancelled");
    expect(wrote).toBe(true); // the closure ran …
    expect(t.pipeline.list({ trashed: "include" })).toHaveLength(0); // … but the commit was refused
  });

  it("T-OPS-03 deadlines: a call that never settles fails the operation with `timeout` at its deadline", async () => {
    const clock = new FakeClock();
    const ops = new OperationManager({ clock, ids: new SeqIds() });
    let seen: AbortSignal | null = null;
    const { operationId, done } = ops.start("test_llm", (ctx) => {
      seen = ctx.signal;
      return new Promise<never>(() => undefined); // never settles
    });
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    clock.advance(59_999);
    await tick();
    expect(settled).toBe(false);
    expect(ops.get(operationId)?.state).toBe("running");
    clock.advance(1);
    const r = await done;
    expect(r.report.status).toBe("failed");
    expect(r.report.error).toEqual({ kind: "timeout", message: "Timed out after 60 s" });
    expect((seen as unknown as AbortSignal).aborted).toBe(true);
    expect(ops.get(operationId)?.state).toBe("finished");
  });

  it("T-OPS-06 bounded table: of 60 finished operations only the newest 50 are kept, none older than 1 h", async () => {
    const clock = new FakeClock();
    const ops = new OperationManager({ clock, ids: new SeqIds() });
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      const { operationId, done } = ops.start("test_search", async () => ({ report: emptyReport("succeeded") }));
      ids.push(operationId);
      await done;
      clock.advance(1_000);
    }
    const kept = ops.list().map((o) => o.id);
    expect(kept).toHaveLength(50);
    expect(new Set(kept)).toEqual(new Set(ids.slice(10)));
    expect(ops.get(ids[0] as string)).toBeNull();
    clock.advance(3_550_001); // now − finish time of the oldest kept operation = 1 h + 1 ms
    expect(ops.list().map((o) => o.id)).toHaveLength(ids.length - 10 - 1); // the oldest kept one passed 1 h
    clock.advance(60_000);
    expect(ops.list()).toHaveLength(0);
  });

  it("locks: a second holder of the discovery lock is refused with operation_busy (409)", async () => {
    const t = await services();
    const { operationId, done } = t.ops.start(
      "discover",
      (ctx) =>
        new Promise<OperationResult>((r) =>
          ctx.signal.addEventListener("abort", () => r({ report: emptyReport("cancelled") })),
        ),
      {
        locks: [LOCK_DISCOVERY],
      },
    );
    const e = errOf(() =>
      t.ops.start("discover", async () => ({ report: emptyReport("succeeded") }), { locks: [LOCK_DISCOVERY] }),
    );
    expect(e.kind).toBe("operation_busy");
    expect(e.httpStatus).toBe(409);
    t.ops.cancel(operationId);
    await done;
    expect(t.ops.isLocked(LOCK_DISCOVERY)).toBe(false);
  });
});

describe("settings (MS7)", () => {
  it("T-SET-01 search test valid: 'Connection successful' and an api_usage test_search row", async () => {
    const t = await services();
    await configureProviders(t, { llm: false });
    t.c.search.on("test", { body: searchFixture("serper") });
    const { operationId, done } = t.settings.testSearch();
    const r = await done;
    expect(r.value).toEqual({ ok: true, message: "Connection successful" });
    expect(r.report.status).toBe("succeeded");
    expect(t.c.search.requests[0]).toMatchObject({ query: "test", num: 1 });
    const rows = t.store.repos.usage.forOperation(operationId);
    expect(rows).toEqual([
      expect.objectContaining({ operationKind: "test_search", service: "search", provider: "serper", outcome: "ok" }),
    ]);
  });

  it("T-SET-02 search test bad key: failure with the provider message, key redacted", async () => {
    const t = await services();
    await configureProviders(t, { llm: false });
    t.c.search.on("test", {
      outcome: {
        kind: "provider_error",
        provider: "serper",
        status: 401,
        message: "HTTP 401 Unauthorized: invalid key serper-key-0123456789abcdef",
        retryable: false,
      },
    });
    const { operationId, done } = t.settings.testSearch();
    const r = await done;
    expect(r.value?.ok).toBe(false);
    expect(r.value?.message).toBe("Web search failed (serper): HTTP 401 Unauthorized: invalid key ***");
    expect(JSON.stringify(r)).not.toContain("serper-key-0123456789abcdef");
    expect(t.store.repos.usage.forOperation(operationId)[0]?.outcome).toBe("error");
  });

  it("T-SET-03 google_cse without cx: save → 422 on search.googleCx; the test is refused without a request", async () => {
    const t = await services();
    await t.settings.setSecret("search:google_cse", "AIzaTESTKEY0123456789");
    const e = errOf(() =>
      t.settings.update((c) => {
        c.search.provider = "google_cse";
      }),
    );
    expect(e.httpStatus).toBe(422);
    expect(e.fields?.map((f) => f.path)).toContain("search.googleCx");
    expect(t.settings.current().search.provider).toBe("none");
    const r = await t.settings.testSearch().done;
    expect(r.value?.ok).toBe(false);
    expect(t.c.search.requests).toHaveLength(0);
  });

  it("T-SET-04 required fields: provider chosen, key absent → 'Provider and API key are required'", async () => {
    const t = await services();
    t.settings.update((c) => {
      c.search.provider = "serpapi";
    });
    const r = await t.settings.testSearch().done;
    expect(r.value).toEqual({ ok: false, message: "Provider and API key are required" });
    expect(r.report.error?.kind).toBe("config_error");
    expect(t.c.search.requests).toHaveLength(0);
  });

  it("T-SET-06 Crawl4AI deferred: crawler.enabled = true → 422", async () => {
    const t = await services();
    const e = errOf(() =>
      t.settings.update((c) => {
        c.crawler.enabled = true;
      }),
    );
    expect(e.httpStatus).toBe(422);
    expect(e.fields).toContainEqual({
      path: "crawler.enabled",
      message: "Crawl4AI support is not available in this version",
    });
  });

  it("T-SET-09 LAN endpoint accepted for openai_compatible; userinfo and other schemes refused", async () => {
    const t = await services();
    const c = t.settings.update((x) => {
      x.llm.provider = "openai_compatible";
      x.llm.model = "llama3";
      x.llm.baseUrl = "http://192.168.1.20:11434/v1";
    });
    expect(c.llm.baseUrl).toBe("http://192.168.1.20:11434/v1");
    const ready = await t.settings.llm();
    expect(ready.ok).toBe(true); // keyless: no secret needed
    for (const bad of ["ftp://192.168.1.20/v1", "http://user:pw@192.168.1.20/v1"]) {
      expect(
        errOf(() =>
          t.settings.update((x) => {
            x.llm.baseUrl = bad;
          }),
        ).fields?.[0]?.path,
      ).toBe("llm.baseUrl");
    }
  });

  it("T-SET-10 atomic hot reload: an invalid save keeps the old config; a valid save is used by the next operation", async () => {
    const t = await services();
    await configureProviders(t);
    const before = t.settings.current();
    const e = errOf(() => t.settings.save({ ...before, budgets: { ...before.budgets, discoveryQueries: 99 } }));
    expect(e.fields?.[0]?.path).toBe("budgets.discoveryQueries");
    expect(t.settings.current()).toBe(before);
    expect(t.store.repos.config.load()?.value).toEqual(before);
    t.c.llm.push(FakeLlm.text("OK"), FakeLlm.text("OK"));
    await t.settings.testLlm().done;
    expect(t.llmBuilds).toBe(1);
    t.settings.update((c) => {
      c.llm.model = "claude-other";
    });
    await t.settings.testLlm().done;
    expect(t.llmBuilds).toBe(2); // new config generation → new client, no restart
    expect(t.settings.current().llm.model).toBe("claude-other");
  });

  it("T-SET-11 config versioning: a stored config_version 0 is migrated; config_version 99 is refused", async () => {
    const v0 = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../fixtures/config/config-v0.json"), "utf8"));
    const t = await services();
    t.store.repos.config.save(0, v0);
    const cfg = await t.settings.init();
    expect(cfg.config_version).toBe(1);
    expect(cfg.network.contact).toBe("owner@example.org");
    expect("contact" in cfg.location).toBe(false);
    expect(cfg.budgets.discoveryQueries).toBe(6);
    expect(cfg.osm.overpass.mode).toBe("off"); // A01 sections take their defaults
    expect(t.store.repos.config.load()?.configVersion).toBe(1);
    t.store.repos.config.save(99, { ...cfg, config_version: 99 });
    await expect(t.settings.init()).rejects.toMatchObject({
      kind: "config_error",
      message: expect.stringMatching(/newer/),
    });
  });

  it("T-SET-12 health panel: drift on Serper counts with a redacted message and clears after success", async () => {
    const t = await services();
    await configureProviders(t, { llm: false });
    t.c.search.on("test", {
      outcome: { kind: "shape_drift", provider: "serper", detail: "organic missing (key serper-key-0123456789abcdef)" },
    });
    await t.settings.testSearch().done;
    let h = t.settings.health().find((x) => x.provider === "serper");
    expect(h?.driftCount).toBe(1);
    expect(h?.message).toContain("***");
    expect(h?.message).not.toContain("serper-key-0123456789abcdef");
    t.c.search.on("test", { body: searchFixture("serper") });
    await t.settings.testSearch().done;
    h = t.settings.health().find((x) => x.provider === "serper");
    expect(h).toMatchObject({ driftCount: 0, lastOutcome: "ok", message: null });
  });

  it("T-SET-13 both connection tests are metered (test_llm with tokens, test_search)", async () => {
    const t = await services();
    await configureProviders(t);
    t.c.llm.push(FakeLlm.text("OK", { input: 12, output: 1 }));
    t.c.search.on("test", { outcome: { kind: "empty" } });
    const a = t.settings.testLlm();
    const b = t.settings.testSearch();
    expect((await a.done).value).toEqual({ ok: true, message: "Connection successful" });
    expect((await b.done).value?.ok).toBe(true);
    expect(t.c.llm.requests[0]).toMatchObject({
      system: "You are a connection test.",
      user: "Reply with the single word OK.",
    });
    expect(t.store.repos.usage.forOperation(a.operationId)).toEqual([
      expect.objectContaining({
        operationKind: "test_llm",
        service: "llm",
        provider: "anthropic",
        inputTokens: 12,
        outputTokens: 1,
      }),
    ]);
    expect(t.store.repos.usage.forOperation(b.operationId)[0]).toMatchObject({
      operationKind: "test_search",
      service: "search",
    });
  });

  it("LLM test: empty text and provider errors are failures; secrets are write-only and redacted", async () => {
    const t = await services();
    await configureProviders(t);
    t.c.llm.push(FakeLlm.text(""), {
      kind: "raw",
      raw: { stopReason: "error", text: "", errorMessage: "401 bad key sk-ant-test-0123456789abcdef", status: 401 },
    });
    expect((await t.settings.testLlm().done).value).toEqual({
      ok: false,
      message: "The AI returned an empty response",
    });
    expect((await t.settings.testLlm().done).value).toEqual({
      ok: false,
      message: "AI provider error (anthropic): 401 bad key ***",
    });
    const view = await t.settings.view();
    expect(view.secrets["llm:anthropic"]).toEqual({ present: true });
    expect(JSON.stringify(view)).not.toContain("sk-ant-test");
    await expect(t.settings.setSecret("llm:nope", "x")).rejects.toMatchObject({ kind: "validation" });
  });
});

describe("catalogue (MS7)", () => {
  it("T-CAT-01 add type + templates: stored; planner and type list include it", async () => {
    const t = await services();
    t.catalogue.addType({
      id: "dental_practice",
      label: "Dental practice",
      pluralLabel: "dental practices",
      templates: ["dentists", "dental clinics"],
    });
    const row = t.catalogue.getType("dental_practice");
    expect(row.templates.map((x) => x.template)).toEqual(["dentists", "dental clinics"]);
    expect(row.origin).toBe("user");
    const plan = planWeb(
      t.catalogue.plannerCatalogue(),
      ["dental_practice"],
      "Springfield, IL",
      t.settings.current().budgets,
    );
    expect(plan.queries.map((q) => q.text)).toEqual([
      "dentists in Springfield, IL",
      "dental clinics in Springfield, IL",
    ]);
    expect(t.catalogue.list().map((x) => x.id)).toContain("dental_practice");
    expect(t.catalogue.offeredTypeIds().has("dental_practice")).toBe(true);
    expect(errOf(() => t.catalogue.addType({ id: "Bad Id", label: "x", pluralLabel: "x" })).httpStatus).toBe(422);
    expect(errOf(() => t.catalogue.addType({ id: "dental_practice", label: "x", pluralLabel: "x" })).httpStatus).toBe(
      409,
    );
  });

  it("T-CAT-02 delete an in-use type → 409 'Type in use — disable it instead'", async () => {
    const t = await services();
    addProspect(t, "Springfield Football Club", { type: "sports_team" });
    const e = errOf(() => t.catalogue.deleteType("sports_team"));
    expect(e.httpStatus).toBe(409);
    expect(e.message).toBe("Type in use — disable it instead");
    expect(t.catalogue.getType("sports_team")).toBeTruthy();
  });

  it("T-CAT-03 `other` is protected → 409", async () => {
    const t = await services();
    expect(errOf(() => t.catalogue.deleteType("other")).httpStatus).toBe(409);
    t.catalogue.deleteType("veterinary"); // an unused type can be deleted
    expect(errOf(() => t.catalogue.getType("veterinary")).httpStatus).toBe(404);
  });

  it("T-CAT-04 disable: not planned, not offered to the LLM; existing rows keep the type", async () => {
    const t = await services();
    const id = addProspect(t, "Travel Team", { type: "sports_team" });
    t.catalogue.updateType("sports_team", { enabled: false });
    const plan = planWeb(t.catalogue.plannerCatalogue(), undefined, "Springfield, IL", t.settings.current().budgets);
    expect(plan.queries.some((q) => q.typeId === "sports_team")).toBe(false);
    expect(quotedTypeList(t.catalogue.promptCatalogue())).not.toContain('"sports_team"');
    expect(t.catalogue.offeredTypeIds().has("sports_team")).toBe(false);
    expect(t.pipeline.getRow(id).type).toBe("sports_team");
  });

  it("templates: add / edit / disable / delete with validation", async () => {
    const t = await services();
    const tpl = t.catalogue.addTemplate("school", "charter schools");
    expect(t.catalogue.updateTemplate(tpl.id, { enabled: false }).enabled).toBe(false);
    expect(errOf(() => t.catalogue.addTemplate("school", "bad {{x}}")).httpStatus).toBe(422);
    expect(errOf(() => t.catalogue.addTemplate("school", "high schools")).httpStatus).toBe(409);
    t.catalogue.deleteTemplate(tpl.id);
    expect(t.catalogue.getType("school").templates.some((x) => x.id === tpl.id)).toBe(false);
  });
});

describe("pipeline and trash (MS7)", () => {
  it("T-PIPE-01 status changes persist, stats update, same-status PATCH is a no-op", async () => {
    const t = await services();
    const id = addProspect(t, "Springfield High School");
    for (const s of ["researching", "contacted", "lost", "qualified"] as const) {
      t.c.clock.advance(1000);
      expect(t.pipeline.patch(id, { status: s }).status).toBe(s);
      expect(t.pipeline.stats()[s]).toBe(1);
    }
    const before = t.pipeline.getRow(id).updatedAt;
    t.c.clock.advance(1000);
    expect(t.pipeline.patch(id, { status: "qualified" }).updatedAt).toBe(before);
  });

  it("T-PIPE-02 manual converted: set converted, then qualified — both allowed", async () => {
    const t = await services();
    const id = addProspect(t, "Acme");
    expect(t.pipeline.patch(id, { status: "converted" }).status).toBe("converted");
    expect(t.pipeline.patch(id, { status: "qualified" }).status).toBe("qualified");
  });

  it("T-PIPE-03 stats exclude trash; the status filter works", async () => {
    const t = await services();
    const a = addProspect(t, "A");
    addProspect(t, "B");
    const c = addProspect(t, "C");
    t.pipeline.patch(a, { status: "contacted" });
    t.trash.trash(c);
    expect(t.pipeline.stats()).toMatchObject({ new: 1, contacted: 1 });
    expect(t.pipeline.list({ status: "contacted" }).map((p) => p.name)).toEqual(["A"]);
    expect(t.pipeline.list({ trashed: "only" }).map((p) => p.name)).toEqual(["C"]);
  });

  it("T-PIPE-04 text filter q=FOOTBALL matches name / location / description / notes case-insensitively", async () => {
    const t = await services();
    addProspect(t, "Springfield Football Club");
    addProspect(t, "Booster club", { description: "Supports the football team" });
    const n = addProspect(t, "Parents Association");
    t.pipeline.patch(n, { notes: "ask about FOOTBALL banners" });
    addProspect(t, "Chess club", { location: "Football Lane, Springfield" });
    addProspect(t, "Library");
    expect(
      t.pipeline
        .list({ q: "FOOTBALL" })
        .map((p) => p.name)
        .sort(),
    ).toEqual(["Booster club", "Chess club", "Parents Association", "Springfield Football Club"]);
  });

  it("T-PIPE-05 a trashed prospect is frozen: PATCH status → 409", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    t.trash.trash(id);
    expect(errOf(() => t.pipeline.patch(id, { status: "contacted" })).httpStatus).toBe(409);
  });

  it("T-PIPE-06 ordering: rows created in the same millisecond list as created_at DESC, id DESC", async () => {
    const t = await services();
    const ids = ["A", "B", "C"].map((n) => addProspect(t, n));
    t.c.clock.advance(1);
    const d = addProspect(t, "D");
    expect(t.pipeline.list().map((p) => p.id)).toEqual([d, ...ids.reverse()]);
  });

  it("T-PIPE-07 manual add: 201; a duplicate host → 409 {existingId}", async () => {
    const t = await services();
    const p = t.pipeline.create({ name: "Example School", website: "https://www.example.edu/about" });
    expect(p.provenance).toBe("manual");
    // same host and a matching name (token prefix, D045 b) → the same organisation
    const e = errOf(() => t.pipeline.create({ name: "EXAMPLE SCHOOL District", website: "http://example.edu" }));
    expect(e.httpStatus).toBe(409);
    expect(e.details).toEqual({ existingId: p.id });
  });

  it("T-PIPE-07 (A02/D045) a shared host with another name is a separate organisation; a Facebook page is not a host key", async () => {
    const t = await services();
    const a = t.pipeline.create({ name: "Lincoln Elementary", website: "https://usd253.example/" });
    const b = t.pipeline.create({ name: "Walnut Middle School", website: "https://usd253.example/" });
    expect(b.id).not.toBe(a.id);
    // a third prospect named like the second on the same host is its duplicate (keyed by name after the fallback)
    const e = errOf(() => t.pipeline.create({ name: "Walnut Middle School", website: "https://usd253.example/" }));
    expect(e.details).toEqual({ existingId: b.id });
    const f1 = t.pipeline.create({ name: "First Baptist", website: "https://facebook.com/firstbaptistemporia" });
    const f2 = t.pipeline.create({ name: "Lions Club", website: "https://www.facebook.com/lionsclubemporia" });
    expect(f2.id).not.toBe(f1.id);
  });

  it("T-PIPE-08 website edit: HTTP://Example.com → http://example.com/; mailto:x → 422", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    expect(t.pipeline.patch(id, { website: "HTTP://Example.com" }).website).toBe("http://example.com/");
    const e = errOf(() => t.pipeline.patch(id, { website: "mailto:x" }));
    expect(e.httpStatus).toBe(422);
    expect(e.message).toBe("Website is not a valid http(s) URL");
    expect(t.pipeline.patch(id, { calendarFeedUrl: "HTTPS://Cal.Example.com/a.ics" }).calendarFeedUrl).toBe(
      "https://cal.example.com/a.ics",
    );
  });

  it("T-TRASH-02 restore brings back the prospect, contacts and drafts; status unchanged", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    t.pipeline.patch(id, { status: "contacted" });
    const at = t.c.clock.nowIso();
    const cid = t.store.repos.contacts.insert(
      {
        prospectId: id,
        name: "Pat",
        title: null,
        email: "pat@a.example",
        phone: null,
        provenance: "manual",
        sourceUrl: null,
        verified: false,
        isPrimary: true,
        notes: null,
        dedupeKey: "email:pat@a.example",
      },
      at,
    );
    t.store.repos.outreach.insert(
      {
        prospectId: id,
        contactId: cid,
        recipientName: "Pat",
        recipientEmail: "pat@a.example",
        subject: "Hi",
        body: "Hello",
        origin: "manual",
        promptVersion: null,
        notes: null,
      },
      at,
    );
    t.trash.trash(id);
    expect(errOf(() => t.pipeline.get(id)).httpStatus).toBe(404);
    t.trash.restore(id);
    const d = t.pipeline.get(id);
    expect(d.prospect.status).toBe("contacted");
    expect(d.contacts).toHaveLength(1);
    expect(d.outreach).toHaveLength(1);
  });

  it("T-TRASH-03 purge: trashed → cascade delete; active → 409; the confirmation names backups", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    t.store.repos.contacts.insert(
      {
        prospectId: id,
        name: "Pat",
        title: null,
        email: null,
        phone: null,
        provenance: "manual",
        sourceUrl: null,
        verified: false,
        isPrimary: false,
        notes: null,
        dedupeKey: "name:pat|",
      },
      t.c.clock.nowIso(),
    );
    expect(errOf(() => t.trash.purge(id, { confirm: true })).httpStatus).toBe(409);
    t.trash.trash(id);
    const unconfirmed = errOf(() => t.trash.purge(id));
    expect(unconfirmed.httpStatus).toBe(422);
    expect(PURGE_CONFIRMATION_TEXT).toMatch(/backups still contain/);
    t.trash.purge(id, { confirm: true });
    expect(t.store.repos.prospects.get(id, { includeTrashed: true })).toBeNull();
    expect(t.store.repos.contacts.listFor(id)).toHaveLength(0);
  });

  it("T-TRASH-04 retention: trashRetentionDays 30 purges at startup and daily (FakeClock +31 d); null never purges", async () => {
    const t = await services();
    const a = addProspect(t, "A");
    t.trash.trash(a);
    t.c.clock.advance(31 * DAY_MS);
    const stop = new AbortController();
    const loop = t.trash.retentionLoop(() => 30, stop.signal);
    await tick();
    expect(t.store.repos.prospects.get(a, { includeTrashed: true })).toBeNull(); // startup purge
    const b = addProspect(t, "B");
    t.trash.trash(b);
    t.c.clock.advance(DAY_MS);
    await tick();
    expect(t.store.repos.prospects.get(b, { includeTrashed: true })).not.toBeNull(); // trashed 1 day ago
    t.c.clock.advance(30 * DAY_MS);
    await tick();
    expect(t.store.repos.prospects.get(b, { includeTrashed: true })).toBeNull(); // daily purge
    stop.abort();
    await loop;
    const c = addProspect(t, "C");
    t.trash.trash(c);
    t.c.clock.advance(400 * DAY_MS);
    expect(t.trash.purgeExpired(null)).toBe(0);
    expect(t.store.repos.prospects.get(c, { includeTrashed: true })).not.toBeNull();
  });

  it("T-TRASH-05 durability: data survives close and reopen; trashed stays trashed", async () => {
    const t = await services({ file: true });
    const a = addProspect(t, "Kept");
    const b = addProspect(t, "Binned");
    t.trash.trash(b);
    t.store.close();
    const reopened = await createSqliteStoreOpener().open(t.dbFile);
    try {
      expect(reopened.repos.prospects.get(a)?.name).toBe("Kept");
      expect(reopened.repos.prospects.get(b)).toBeNull();
      expect(reopened.repos.prospects.get(b, { includeTrashed: true })?.deletedAt).not.toBeNull();
    } finally {
      reopened.close();
    }
  });
});
