// MS5 exit gate: T-KIT-01..03 (fakes), T-KIT-04 (fake part), T-KIT-05 (fake part) + harness self-checks.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { normaliseSearchResponse } from "../../src/domain/search-normalise/index.js";
import type { SourceOutcome } from "../../src/ports/sources.js";
import { downloaderContract } from "../contract/downloader.js";
import { geocoderContract } from "../contract/geocoder.js";
import { pageFetcherContract } from "../contract/page-fetcher.js";
import { prospectSourceContract, type SourceScenario } from "../contract/prospect-source.js";
import { searchProviderContract } from "../contract/search-provider.js";
import { secretStoreContract } from "../contract/secret-store.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { FakeDownloader } from "../testkit/fake-downloader.js";
import { FakeGeocoder, nominatimFixture, OSM_ATTRIBUTION } from "../testkit/fake-geocoder.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { CaptureLogger, MemoryUsageLedger, SeqIds } from "../testkit/fake-misc.js";
import { FakePageFetcher } from "../testkit/fake-page-fetcher.js";
import { FakeProspectSource } from "../testkit/fake-prospect-source.js";
import { FakeResolver } from "../testkit/fake-resolver.js";
import { FakeSearch, searchFixture } from "../testkit/fake-search.js";
import { MemorySecretStore } from "../testkit/memory-secrets.js";
import { emporiaOsmRecords } from "../testkit/osm-synthetic.js";
import { createTestContainer } from "../testkit/test-container.js";

// ---------------------------------------------------------------- T-KIT-01

searchProviderContract("FakeSearch (serper fixture)", (s) => {
  const q = "schools in Springfield, IL";
  switch (s) {
    case "ok":
      return new FakeSearch("serper").on(q, { body: searchFixture("serper") });
    case "empty":
      return new FakeSearch("serper").on(q, { body: { organic: [] } });
    case "provider_error":
      return new FakeSearch("serper").on(q, { status: 401, body: { message: "Unauthorized" } });
    case "shape_drift":
      return new FakeSearch("serper").on(q, { body: { organic: "not-an-array" } });
  }
});

// ---------------------------------------------------------------- T-KIT-02

const SITE = "https://site.example";
pageFetcherContract("FakePageFetcher", () => {
  const resolver = new FakeResolver({ "site.example": ["93.184.216.34"], "example.com": ["93.184.216.34"] });
  const big = `<html><body>${"x".repeat(300_000)}</body></html>`;
  const fetcher = new FakePageFetcher(
    {
      [`${SITE}/page`]: "<html><body>Contact us</body></html>",
      [`${SITE}/redirect`]: { status: 302, redirect: "/page" },
      [`${SITE}/big`]: { body: big, chunked: true },
      [`${SITE}/huge`]: { body: big },
      [`${SITE}/pdf`]: { body: "%PDF-1.7", contentType: "application/pdf" },
    },
    resolver,
  );
  return { fetcher, base: SITE };
});

// ---------------------------------------------------------------- T-KIT-03

secretStoreContract("MemorySecretStore", () => new MemorySecretStore());
geocoderContract(
  "FakeGeocoder",
  () =>
    new FakeGeocoder({ "Emporia, KS": { kind: "ok", candidates: nominatimFixture(), attribution: OSM_ATTRIBUTION } }),
);

// ---------------------------------------------------------------- T-KIT-04 (fake part)

prospectSourceContract(
  "FakeProspectSource",
  (s: SourceScenario) => {
    const recs = emporiaOsmRecords("osm_overpass");
    const scripted: Record<Exclude<SourceScenario, "slow">, SourceOutcome> = {
      ok: { kind: "ok", records: recs, truncated: false, warnings: [] },
      empty: { kind: "ok", records: [], truncated: false, warnings: [] },
      truncated: { kind: "ok", records: recs.slice(0, 2), truncated: true, warnings: ["more results available"] },
      needs_area: { kind: "skipped", reason: "needs_area" },
      needs_opt_in: { kind: "skipped", reason: "needs_opt_in" },
      budget: { kind: "skipped", reason: "budget" },
      error: { kind: "error", message: "Overpass error: HTTP 504", retryable: true },
    };
    if (s === "slow") return new FakeProspectSource("osm_overpass", [scripted.ok], 10_000);
    return new FakeProspectSource("osm_overpass", [scripted[s]]);
  },
  [{ typeId: "school", selector: { key: "amenity", values: ["school"] } }],
);

// ---------------------------------------------------------------- T-KIT-05 (fake part)

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});
downloaderContract("FakeDownloader", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cf-dl-"));
  tempDirs.push(dir);
  const d = new FakeDownloader(path.join(dir, "cache"));
  const base = "https://www.irs.gov/pub/irs-soi";
  const urls = {
    ok: `${base}/eo_ks.csv`,
    etag: "https://nces.ed.gov/surveys/pss/zip/pss2324_pu_csv.csv",
    noLength: "https://nces.ed.gov/ipeds/datacenter/data/HD2025.csv",
    short: "https://nces.ed.gov/ccd/files/ccd_lea.csv",
    redirect: "https://apps.irs.gov/pub/eo_ks.csv",
    offHost: "https://nces.ed.gov/elsewhere",
    http: "http://www.irs.gov/pub/irs-soi/eo_ks.csv",
  };
  d.serve(urls.ok, {
    fixture: "datasets/irs_bmf/eo_ks_sample.csv",
    lastModified: "Mon, 05 Oct 2026 10:00:00 GMT",
    acceptRanges: false,
  })
    .serve(urls.etag, { fixture: "datasets/nces_pss/pss2324_pu_sample.csv", etag: '"pss-1"' })
    .serve(urls.noLength, { fixture: "datasets/ipeds_hd/hd2025_sample.csv", contentLength: null })
    .serve(urls.short, { fixture: "datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv", truncateAt: 100 })
    .serve(urls.redirect, { redirect: urls.ok })
    .serve(urls.offHost, { redirect: "https://evil.example/x.csv" });
  return { downloader: d, urls, partPath: (u) => d.partPath(u) };
});

// ---------------------------------------------------------------- harness self-checks

describe("testkit (MS5)", () => {
  it("FakeClock: deterministic time; sleepers released by advance(); abort rejects", async () => {
    const c = new FakeClock("2026-10-06T08:00:00.000Z");
    let done = false;
    const p = c.sleep(1000).then(() => {
      done = true;
    });
    c.advance(999);
    await Promise.resolve();
    expect(done).toBe(false);
    c.advance(1);
    await p;
    expect([done, c.nowIso()]).toEqual([true, "2026-10-06T08:00:01.000Z"]);
    const ac = new AbortController();
    const q = c.sleep(5000, ac.signal);
    ac.abort();
    await expect(q).rejects.toMatchObject({ name: "AbortError" });
    expect(c.pendingSleepers).toBe(0);
  });

  it("FakeLlm records prompts, replays scripts, reports an error when unscripted, honours abort", async () => {
    const llm = new FakeLlm([FakeLlm.text('{"prospects":[]}')]);
    const req = {
      promptId: "discovery@2" as const,
      system: "S",
      user: "U",
      signal: new AbortController().signal,
      timeoutMs: 1000,
      maxOutputTokens: 100,
    };
    expect(await llm.complete(req)).toEqual({
      kind: "raw",
      raw: { stopReason: "stop", text: '{"prospects":[]}', usage: { input: 10, output: 20 } },
    });
    expect(await llm.complete(req)).toMatchObject({ kind: "raw", raw: { stopReason: "error" } });
    const ac = new AbortController();
    ac.abort();
    expect(await llm.complete({ ...req, signal: ac.signal })).toMatchObject({ raw: { stopReason: "aborted" } });
    expect(llm.requests.map((r) => r.user)).toEqual(["U", "U", "U"]);
  });

  it("FakeSearch uses the real normaliser on recorded fixtures (all three providers)", async () => {
    for (const [id, fx] of [
      ["serper", "serper"],
      ["serpapi", "serpapi"],
      ["google_cse", "google-cse"],
    ] as const) {
      const s = new FakeSearch(id).on("q", { body: searchFixture(fx) });
      const out = await s.search({
        query: "q",
        num: 10,
        maxResults: 10,
        idStart: 1,
        signal: new AbortController().signal,
      });
      const direct = normaliseSearchResponse(id, 200, searchFixture(fx), {
        query: "q",
        retrievedAt: s.retrievedAt,
        cap: 10,
        idStart: 1,
      });
      expect(out, id).toEqual(direct);
      expect(out.kind, id).toBe("ok");
    }
  });

  it("FakeResolver + FakePageFetcher: a public name resolving to a private address is blocked (gate step 3)", async () => {
    const r = new FakeResolver({ "rebind.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "127.0.0.1"] });
    const f = new FakePageFetcher({ "https://rebind.example/": "x", "https://mixed.example/": "x" }, r);
    const b = { maxBytes: 1000, maxRedirects: 3, connectTimeoutMs: 1, totalTimeoutMs: 1 };
    expect((await f.fetch("https://rebind.example/", b, new AbortController().signal)).kind).toBe("blocked");
    expect((await f.fetch("https://mixed.example/", b, new AbortController().signal)).kind).toBe("blocked");
    await expect(r.lookup("unknown.example")).rejects.toMatchObject({ code: "ENOTFOUND" });
  });

  it("CaptureLogger redacts registered secrets and credential params; verbose is off by default", () => {
    const c = createTestContainer();
    try {
      c.redactor.register("sk-secret-123");
      c.logger.info("request sk-secret-123", { url: "https://x.example/?api_key=abc&q=1", n: 1 });
      c.logger.verbose("prompt", { text: "Pat Coach" });
      expect(c.logger.text()).not.toContain("sk-secret-123");
      expect(c.logger.text()).not.toContain("abc");
      expect(c.logger.lines.map((l) => l.level)).toEqual(["info"]);
      expect(new CaptureLogger(true).lines.length).toBe(0);
    } finally {
      c.dispose();
    }
  });

  it("test container wires fresh fakes per test; usage ledger meters by service/provider/time", () => {
    const a = createTestContainer();
    const b = createTestContainer();
    try {
      expect(a.clock).not.toBe(b.clock);
      expect(new SeqIds().uuid()).toBe("00000000-0000-4000-8000-000000000001");
      const u = new MemoryUsageLedger(a.clock);
      u.record({
        operationId: "op",
        operationKind: "discover",
        service: "overpass",
        provider: "overpass-api.de",
        outcome: "ok",
        bytes: 10,
      });
      a.clock.advance(60_000);
      u.record({
        operationId: "op",
        operationKind: "discover",
        service: "overpass",
        provider: "overpass-api.de",
        outcome: "ok",
        bytes: 5,
      });
      expect(u.meter("overpass", "overpass-api.de", "2026-10-06T08:00:30.000Z")).toEqual({ requests: 1, bytes: 5 });
      expect(u.meter("overpass", "overpass-api.de", "2026-10-06T00:00:00.000Z")).toEqual({ requests: 2, bytes: 15 });
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  it("seed data: the synthetic Emporia OSM records are exactly the T-OSM-02 list", () => {
    const recs = emporiaOsmRecords();
    expect(recs.map((r) => r.sourceKey)).toEqual([
      "node/1001",
      "node/1002",
      "node/1003",
      "node/1005",
      "node/1006",
      "node/1008",
      "node/1009",
      "node/1014",
      "node/1016",
      "way/2001",
      "way/2002",
    ]);
    const w = recs.find((r) => r.sourceKey === "way/2001");
    expect([w?.lat, w?.lon].map((x) => Number(x?.toFixed(5)))).toEqual([38.42185, -96.2238]);
    expect(w?.street).toBe("3302 West 18th Avenue");
    expect(recs.find((r) => r.sourceKey === "node/1001")?.verifyFlag).toBe(true);
    expect(recs.find((r) => r.sourceKey === "node/1003")?.chainFlag).toBe(true);
  });
});
