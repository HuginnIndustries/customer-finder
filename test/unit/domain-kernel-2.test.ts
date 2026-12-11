import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTACT_PATHS,
  contactPageUrls,
  contactQueries,
  htmlToText,
  linksFromMarkdown,
  officialSiteQuery,
  pickOfficialSite,
  scoreResult,
  sniffFeed,
} from "../../src/domain/heuristics/index.js";
import type { SearchProviderId } from "../../src/domain/model/index.js";
import {
  type CatalogueType,
  DEFAULT_BUDGETS,
  needsConfirmation,
  planAiKnowledge,
  planSources,
  planWeb,
} from "../../src/domain/planner/index.js";
import { normaliseSearchResponse } from "../../src/domain/search-normalise/index.js";
import { seededCatalogue } from "../helpers/catalogue.js";

const FIX = path.resolve(import.meta.dirname, "../fixtures");
const html = (f: string) => readFileSync(path.join(FIX, "html", f), "utf8");
const searchFixture = (p: string) => JSON.parse(readFileSync(path.join(FIX, "search", p, "all-sections.json"), "utf8"));
const ctx = { query: "high schools in Springfield, IL", retrievedAt: "2026-10-06T07:00:00.000Z", cap: 8 };

describe("domain kernel II (MS3)", () => {
  it("T-DOM-06 scorer: unparsable URL skipped, .edu + name tokens win, threshold > 3", () => {
    const results = [
      { title: "Broken", url: "http://exa mple.com/%%%" },
      { title: "Lincoln High School", url: "https://lincoln.k12.example.edu/" },
      { title: "Springfield schools on Facebook", url: "https://www.facebook.com/lincolnhigh" },
      { title: "Some directory", url: "https://directory.example.com/list" },
    ];
    expect(scoreResult("Lincoln High School", results[0] as { title: string; url: string })).toBeNull();
    expect(scoreResult("Lincoln High School", results[1] as { title: string; url: string })).toBe(10 + 5 + 2 + 2 + 2);
    const pick = pickOfficialSite("Lincoln High School", results);
    expect(pick).toEqual({ url: "https://lincoln.k12.example.edu/", score: 21 });
    // denylisted hosts never win even with a high score
    expect(
      pickOfficialSite("Facebook Lincoln", [{ title: "Facebook Lincoln official", url: "https://facebook.com/x" }]),
    ).toBeNull();
    // threshold: a score of exactly 3 (.net) is not accepted, 4+ would be
    expect(pickOfficialSite("Zz", [{ title: "x", url: "https://abc.net/" }])).toBeNull();
    expect(pickOfficialSite("Zz", [{ title: "official", url: "https://abc.net/" }])).toEqual({
      url: "https://abc.net/",
      score: 6,
    });
  });

  it("T-DOM-07 feed sniff: .ics preferred over RSS, /feedback never, markdown works", () => {
    const page = htmlToText(html("footer-contacts.html"));
    const links = page.links;
    expect(links.some((l) => l.type === "application/rss+xml")).toBe(true);
    expect(sniffFeed("https://lincoln.k12.example.edu/", links)).toBe("https://calendar.example/lincoln/athletics.ics");
    // without the .ics, RSS <link> wins over path guesses
    const noIcs = links.filter((l) => !l.href.endsWith(".ics"));
    expect(sniffFeed("https://lincoln.k12.example.edu/", [{ href: "/blog/feed" }, ...noIcs])).toBe(
      "https://lincoln.k12.example.edu/news/rss.xml",
    );
    expect(sniffFeed("https://a.example/", [{ href: "/feedback" }, { href: "/feedback/rss-info" }])).toBeNull();
    expect(sniffFeed("https://a.example/", [{ href: "/feedback" }, { href: "/blog/feed/" }])).toBe(
      "https://a.example/blog/feed/",
    );
    expect(sniffFeed("https://a.example/", [{ href: "webcal://cal.example/team.ics" }])).toBe(
      "https://cal.example/team.ics",
    );
    const md =
      "Links:\n- [News](https://a.example/news/rss.xml)\n- [Calendar](https://a.example/cal/events.ics)\n- https://a.example/feedback";
    expect(sniffFeed("https://a.example/", linksFromMarkdown(md))).toBe("https://a.example/cal/events.ics");
    expect(sniffFeed("https://a.example/", linksFromMarkdown("see https://a.example/feed"))).toBe(
      "https://a.example/feed",
    );
  });

  it("T-DOM-08 contact-link extraction: exact origin, fragments stripped, de-duplicated, guesses appended, capped", () => {
    const page = htmlToText(html("homepage-links.html"));
    expect(page.links.length).toBe(12);
    const urls = contactPageUrls("https://school.example/", page.links, 6);
    expect(urls).toEqual([
      "https://school.example/contact",
      "https://school.example/Staff/",
      "https://school.example/leadership",
      "https://school.example/athletics/meet-us",
      "https://school.example/contact-us",
      "https://school.example/contactus",
    ]);
    for (const u of urls) expect(u).not.toContain("#");
    const all = contactPageUrls("https://school.example/", page.links, 50);
    expect(all.length).toBe(4 + CONTACT_PATHS.length - 2); // /contact and /staff were already found
    expect(
      all.some((u) => u.includes("attacker") || u.includes("user@") || u.startsWith("http:") || u.includes("8443")),
    ).toBe(false);
    expect(all).not.toContain("https://school.example/feedback");
  });

  it("T-DOM-09 HTML → text: footer contacts harvested, both articles kept, hidden content dropped", () => {
    const page = htmlToText(html("footer-contacts.html"));
    expect(
      page.text.startsWith(
        "EXTRACTED CONTACT INFO:\nEmail: office@lincoln.k12.example.edu\nPhone: +1-217-555-0100\n\nPAGE CONTENT:\n",
      ),
    ).toBe(true);
    expect(page.text).toContain("First article about the & school.");
    expect(page.text).toContain("Second article: the Lions play Friday.");
    for (const hidden of [
      "HIDDEN-ATTR-TEXT",
      "hidden@evil.example",
      "ARIA-HIDDEN-TEXT",
      "DISPLAY-NONE-TEXT",
      "VISIBILITY-HIDDEN-TEXT",
      "TEMPLATE-TEXT",
      "COMMENT-TEXT",
      "NOSCRIPT-TEXT",
      "SCRIPT-TEXT",
      "color:red",
    ]) {
      expect(page.text, hidden).not.toContain(hidden);
    }
    expect(page.title).toBe("Lincoln High School");
    expect(page.text).not.toMatch(/ {2}|\n\n\n/);
    const mb = htmlToText(html("multi-byte.html"), { maxChars: 30 });
    expect(mb.phones).toEqual(["+1 620 555 0110"]);
    expect(Array.from(mb.text).length).toBeLessThanOrEqual(30);
    expect(htmlToText(html("multi-byte.html")).content).toContain("東京 😀 café");
    // no contacts → plain text, no header
    expect(htmlToText("<p>Hello <b>world</b></p>").text).toBe("Hello world");
  });

  it("T-DOM-10 linear extraction (in-process part): malformed 100 000-char input < 200 ms, output ≤ cap", () => {
    const input = html("malformed-100k.html");
    expect(input.length).toBe(100_000);
    htmlToText(input, { maxChars: 10_000 }); // warm-up (JIT)
    // Best of 3: the bound is on the extractor's cost, not on one run that a busy CI runner happens to deschedule.
    let ms = Number.POSITIVE_INFINITY;
    let out = htmlToText("", { maxChars: 10_000 });
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      out = htmlToText(input, { maxChars: 10_000 });
      ms = Math.min(ms, performance.now() - t0);
    }
    expect(ms).toBeLessThan(200);
    expect(Array.from(out.text).length).toBeLessThanOrEqual(10_000);
    // Deep nesting: htmlparser2 12.0.0 keeps its open-element stack with Array#unshift, which is superlinear on
    // tens of thousands of unclosed elements; the worker's 2 000 ms per-page budget (spec-R130, MS11) is the bound
    // for that shape. Here only completion on a 10 000-deep input is asserted (docs/BUILD-LOG.md MS4 note).
    const deep = "<div>".repeat(10_000);
    const t1 = performance.now();
    expect(htmlToText(deep).text).toBe("");
    expect(performance.now() - t1).toBeLessThan(1500);
  });

  it("T-DOM-14 planner: starter catalogue, selections, custom type, disabled template, estimate", () => {
    const cat = seededCatalogue().types;
    const b = DEFAULT_BUDGETS;
    // (a) no types, budget 8 → first template of each of the 8 v1 types; `other` never planned
    const a = planWeb(cat, [], "Springfield, IL", b);
    expect(a.queries.map((q) => q.text)).toEqual([
      "high schools in Springfield, IL",
      "youth sports leagues teams in Springfield, IL",
      "sports leagues organizations in Springfield, IL",
      "local businesses in Springfield, IL",
      "churches religious organizations in Springfield, IL",
      "nonprofit organizations community groups in Springfield, IL",
      "upcoming events festivals in Springfield, IL",
      "municipal offices fire departments in Springfield, IL",
    ]);
    expect(a.estimate).toEqual({
      searchCalls: 8,
      onlineSourceCalls: 0,
      maxEnrichmentSearches: 10,
      maxFetches: 10,
      llmCalls: 1,
      total: 29,
    });
    expect(needsConfirmation(a.estimate, b)).toBe(true);
    // (b) [church, event] round-robin only
    const sel = planWeb(cat, ["event", "church"], "X", b);
    expect(sel.queries.map((q) => `${q.typeId}:${q.template}`)).toEqual([
      "church:churches religious organizations",
      "event:upcoming events festivals",
      "church:church groups ministries",
      "event:community events calendar",
      "event:5K runs charity walks events",
      "event:trade shows conferences",
    ]);
    // (c) a custom type with 2 templates is included; (d) a disabled template is excluded
    const custom: CatalogueType = {
      id: "dental_practice",
      label: "Dental practice",
      pluralLabel: "dental practices",
      sortOrder: 5,
      enabled: true,
      templates: [
        { template: "dentists", sortOrder: 1, enabled: false },
        { template: "dental clinics", sortOrder: 2, enabled: true },
      ],
    };
    const c = planWeb([...cat, custom], ["dental_practice", "school"], "X", b);
    expect(c.queries.map((q) => q.template)).toEqual([
      "dental clinics",
      "high schools",
      "school district",
      "middle schools elementary schools",
    ]);
    expect(planWeb(cat, ["other"], "X", b).queries).toEqual([]);
    expect(planWeb(cat, [], "X", { ...b, discoveryQueries: 30 }).queries.some((q) => q.typeId === "other")).toBe(false);
    expect(planAiKnowledge().estimate.total).toBe(1);
  });

  it("T-DOM-14 sources plan (planner part): per-type coverage, local/online queries, estimate", () => {
    const seed = seededCatalogue();
    const states = seed.sources
      .filter((s) => s.id !== "web_search" && s.id !== "ai_knowledge")
      .map((s) => ({ id: s.id as never, enabled: s.enabled, optIn: s.optIn, hasData: s.id === "nces_ccd" }));
    const p = planSources({
      catalogue: seed.types,
      mappings: seed.mappings,
      sources: states,
      area: { label: "Emporia, KS", city: "Emporia", state: "KS" },
      selected: ["school", "hoa", "trades"],
      budgets: DEFAULT_BUDGETS,
      searchConfigured: false,
    });
    expect(p.mode).toBe("sources");
    const school = p.coverage.find((c) => c.typeId === "school");
    expect(school?.sources).toEqual([
      { sourceId: "osm_extract", status: "not_imported" },
      { sourceId: "osm_overpass", status: "needs_opt_in" },
      { sourceId: "nces_ccd", status: "ready" },
      { sourceId: "nces_pss", status: "not_imported" },
    ]);
    const hoa = p.coverage.find((c) => c.typeId === "hoa");
    expect(hoa).toMatchObject({
      status: "no_mapping",
      message: "no structured source",
      coverageNote: expect.stringContaining("No key-free"),
    });
    expect(p.coverage.find((c) => c.typeId === "trades")?.actions).toContain("Import the OpenStreetMap extract");
    expect(p.local).toEqual([
      { sourceId: "nces_ccd", selectors: [{ typeId: "school", selector: { file: "school" } }] },
    ]);
    expect(p.online).toEqual({ overpass: null, npi: null });
    expect(p.estimate).toEqual({
      searchCalls: 0,
      onlineSourceCalls: 0,
      maxEnrichmentSearches: 0,
      maxFetches: 10,
      llmCalls: 0,
      total: 10,
    });
    const none = planSources({
      catalogue: seed.types,
      mappings: seed.mappings,
      sources: states.map((s) => ({ ...s, hasData: false })),
      area: { label: "Emporia" },
      selected: ["school", "church"],
      budgets: DEFAULT_BUDGETS,
      searchConfigured: false,
    });
    expect(none.mode).toBeNull();
    expect(none.coverage.map((c) => c.typeId)).toEqual(["school", "church"]);
  });

  it("T-DOM-15 query quoting (H13)", () => {
    const [q1, q2] = contactQueries('Joe "The Coach" Smith Academy', "", "");
    expect(q1).toBe('"Joe The Coach Smith Academy" contact email phone');
    expect(q2).toBe('"Joe The Coach Smith Academy" staff directory');
    expect(q2).not.toContain("  ");
    expect(contactQueries("Lincoln High", "Springfield, IL", "athletic director")[1]).toBe(
      '"Lincoln High" Springfield, IL staff directory athletic director',
    );
    expect(officialSiteQuery('The "Best" Club', "Emporia, KS")).toBe('"The Best Club" Emporia, KS official website');
  });

  it("T-SRCH-04 P3.1 mapping (pure part): emission order, ' | ' joins, place without website → url null", () => {
    const serper = normaliseSearchResponse("serper", 200, searchFixture("serper"), ctx);
    expect(serper.kind).toBe("ok");
    if (serper.kind !== "ok") return;
    expect(serper.results.map((r) => [r.id, r.sourceTag, r.kind, r.rank])).toEqual([
      ["R1", "serper", "organic", 1],
      ["R2", "serper", "organic", 2],
      ["R3", "serper_local", "local", 1],
      ["R4", "serper_local", "local", 2],
      ["R5", "serper_news", "news", 1],
    ]);
    expect(serper.results[2]?.snippet).toBe("High school | 1 School Rd, Springfield, IL | (217) 555-0100");
    expect(serper.results[3]?.url).toBeNull();
    expect(serper.results[4]?.snippet).toBe("2 days ago | A big night.");
    expect(serper.results[0]).toMatchObject({ provider: "serper", query: ctx.query, retrievedAt: ctx.retrievedAt });

    const serpapi = normaliseSearchResponse("serpapi", 200, searchFixture("serpapi"), { ...ctx, idStart: 6 });
    expect(serpapi.kind).toBe("ok");
    if (serpapi.kind !== "ok") return;
    expect(serpapi.results.map((r) => [r.id, r.sourceTag, r.url])).toEqual([
      ["R6", "serpapi", "https://lincoln.k12.example.edu/"],
      ["R7", "serpapi_local", "https://lincoln.k12.example.edu/"],
      ["R8", "serpapi_local", "https://rec.example.org/"],
      ["R9", "serpapi_local", null],
      ["R10", "serpapi_events", "https://events.example/5k"],
    ]);
    expect(serpapi.results[1]?.snippet).toBe("High school | 1 School Rd | (217) 555-0100");
    expect(serpapi.results[4]?.snippet).toBe("Sat, Oct 10, 8 AM | Lincoln HS, Springfield, IL | Charity run.");

    const cse = normaliseSearchResponse("google_cse", 200, searchFixture("google-cse"), ctx);
    expect(cse.kind === "ok" && cse.results.map((r) => r.sourceTag)).toEqual(["google_custom", "google_custom"]);
  });

  it("T-SRCH-05 normalised budget across sections (sem-5.10)", () => {
    const body = {
      organic: Array.from({ length: 5 }, (_, i) => ({ title: `O${i}`, link: `https://o${i}.example/` })),
      places: Array.from({ length: 6 }, (_, i) => ({ title: `P${i}`, website: `https://p${i}.example/` })),
    };
    const out = normaliseSearchResponse("serper", 200, body, { ...ctx, cap: 8 });
    expect(out.kind === "ok" && out.results.length).toBe(8);
    expect(out.kind === "ok" && out.results.map((r) => r.title)).toEqual([
      "O0",
      "O1",
      "O2",
      "O3",
      "O4",
      "P0",
      "P1",
      "P2",
    ]);
  });

  it("T-SRCH-06 drift: a section with the wrong type is shape_drift, never 'no results'", () => {
    const out = normaliseSearchResponse("serper", 200, { organic: { title: "x" } }, ctx);
    expect(out.kind).toBe("shape_drift");
    // partial drift: usable results remain, drift counted for the health record
    const partial = normaliseSearchResponse(
      "serper",
      200,
      { organic: [{ title: "ok", link: "https://a.example/" }, { snippet: "no title, no url" }, { title: 5 }] },
      ctx,
    );
    expect(partial).toMatchObject({ kind: "ok", driftCount: 2 });
    expect(normaliseSearchResponse("serpapi", 200, { local_results: [] }, ctx).kind).toBe("shape_drift");
    // genuinely empty is `empty`; unknown keys are normal
    expect(normaliseSearchResponse("serper", 200, { organic: [], somethingNew: 1 }, ctx)).toEqual({ kind: "empty" });
    expect(normaliseSearchResponse("google_cse", 200, { kind: "customsearch#search" }, ctx)).toEqual({ kind: "empty" });
  });

  it("T-SRCH-07 200 error envelope → provider_error (pure part; verify at runtime)", () => {
    for (const p of ["serper", "serpapi", "google_cse"] as SearchProviderId[]) {
      const out = normaliseSearchResponse(p, 200, { error: "Invalid API key" }, ctx);
      expect(out).toEqual({
        kind: "provider_error",
        provider: p,
        status: 200,
        message: "Invalid API key",
        retryable: false,
      });
    }
    expect(
      normaliseSearchResponse("google_cse", 200, { error: { code: 400, message: "API key not valid" } }, ctx),
    ).toMatchObject({
      kind: "provider_error",
      message: "API key not valid",
    });
    expect(normaliseSearchResponse("serper", 401, {}, ctx)).toMatchObject({
      kind: "provider_error",
      status: 401,
      retryable: false,
    });
    expect(normaliseSearchResponse("serper", 403, {}, ctx)).toMatchObject({ retryable: false });
    expect(normaliseSearchResponse("serper", 429, {}, ctx)).toMatchObject({ retryable: true });
    expect(normaliseSearchResponse("serper", 503, {}, ctx)).toMatchObject({ retryable: true });
    expect(normaliseSearchResponse("serper", 302, {}, ctx)).toMatchObject({
      kind: "provider_error",
      message: "redirect refused",
    });
  });
});
