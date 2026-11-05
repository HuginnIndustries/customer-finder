// @vitest-environment happy-dom
// MS15 Web UI — views on a scripted API (spec-M35): T-WEB-07 (trash), T-WEB-08 (estimate confirmation), T-WEB-09
// (settings coverage of spec-R177), T-WEB-10 (Sources & data: import progress, vintage + publisher, the Overpass
// opt-in dialog), T-LOC-09 (UI disclosure before the first resolve), T-LIC-02 (UI: the ODbL warning before saving an
// export, the attribution file offered with it; no notice without OSM values).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscoveryPlan, SourceView } from "../../src/server/api-types.js";
import { App, NAV } from "../../web/src/app.js";
import { DiscoverView } from "../../web/src/views/discover.js";
import { SETTINGS_SECTIONS, SettingsView } from "../../web/src/views/settings.js";
import { SourcesView } from "../../web/src/views/sources.js";
import { TrashView } from "../../web/src/views/trash.js";
import { configView, prospect } from "./fixtures.js";
import { button, byText, check, fakeApi, field, mount, opEvents, text, tick, type, waitFor } from "./kit.js";

const mounted: { unmount(): void }[] = [];
afterEach(() => {
  for (const m of mounted.splice(0)) m.unmount();
  document.body.innerHTML = "";
  location.hash = "";
  vi.restoreAllMocks();
});
const show = (...a: Parameters<typeof mount>) => {
  const m = mount(...a);
  mounted.push(m);
  return m.root;
};

const source = (over: Partial<SourceView>): SourceView =>
  ({
    id: "nces_ccd",
    kind: "dataset",
    title: "NCES Common Core of Data: public schools and districts (with EDGE geocodes)",
    publisher: "U.S. Department of Education, National Center for Education Statistics",
    licence: "Public domain (U.S. federal data)",
    attributionText: "Source: NCES Common Core of Data",
    attributionUrl: "https://nces.ed.gov/ccd/",
    network: "fixed_host",
    optIn: false,
    enabled: true,
    precedence: 20,
    sortOrder: 20,
    optedIn: true,
    scopes: [],
    attribution: { text: "Source: NCES Common Core of Data", url: "https://nces.ed.gov/ccd/" },
    classificationPending: false,
    ...over,
  }) as SourceView;

const OVERPASS_TEXT =
  "The public Overpass server (overpass-api.de) is run by volunteers. Its rules: usage is counted per application, about 50 requests per day is a fair share…";

describe("MS15 web views", () => {
  it("T-WEB-07 Trash: restore and purge with confirmation call the API and the list updates", async () => {
    let trashed = [
      prospect({ id: 5, name: "Old Lead", deletedAt: "2026-10-01T00:00:00.000Z" }),
      prospect({ id: 6, name: "Gone Lead", deletedAt: "2026-10-02T00:00:00.000Z" }),
    ];
    const f = fakeApi([
      [
        "GET",
        "/api/v1/prospects",
        (r) => (r.query.get("trashed") === "only" ? { json: { items: trashed, nextCursor: null } } : { status: 400 }),
      ],
      [
        "POST",
        /^\/api\/v1\/prospects\/(\d+)\/restore$/,
        (_r, m) => {
          trashed = trashed.filter((p) => p.id !== Number(m?.[1]));
          return { json: prospect({ id: Number(m?.[1]) }) };
        },
      ],
      [
        "DELETE",
        /^\/api\/v1\/prospects\/(\d+)$/,
        (r, m) => {
          if ((r.body as { confirm?: boolean })?.confirm !== true)
            return { status: 422, json: { error: { kind: "validation", message: "confirm" } } };
          trashed = trashed.filter((p) => p.id !== Number(m?.[1]));
          return { status: 204 };
        },
      ],
    ]);
    const root = show(f.api, <TrashView />);
    await waitFor(() => byText(root, "td", "Old Lead"));
    const restoreRow = byText(root, "tr", "Old Lead") as HTMLElement;
    (await button(restoreRow, "Restore")).click();
    await waitFor(() => !byText(root, "td", "Old Lead"));
    expect(f.called("POST", "/api/v1/prospects/5/restore")).toHaveLength(1);
    // purge needs the confirmation dialog; cancelling sends nothing
    (await button(root, "Delete permanently…")).click();
    const dialog = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    expect(text(dialog)).toContain("cannot be undone");
    (await button(dialog, "Cancel")).click();
    await tick();
    expect(f.called("DELETE", "/api/v1/prospects/6")).toHaveLength(0);
    (await button(root, "Delete permanently…")).click();
    const d2 = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    (await button(d2, /^Delete permanently$/)).click();
    await waitFor(() => !byText(root, "td", "Gone Lead"));
    expect(f.called("DELETE", "/api/v1/prospects/6")[0]?.body).toEqual({ confirm: true });
    expect(text(root)).toContain("The trash is empty");
  });

  it("T-WEB-08 a plan above the threshold shows the calls per kind in a confirmation before anything runs", async () => {
    const plan: DiscoveryPlan = {
      mode: "web",
      locationQuery: "Springfield, IL",
      types: ["school"],
      queries: [{ typeId: "school", template: "schools", text: "schools in Springfield, IL" }],
      estimate: {
        searchCalls: 8,
        onlineSourceCalls: 0,
        maxEnrichmentSearches: 10,
        maxFetches: 30,
        llmCalls: 1,
        total: 18,
      },
      needsConfirmation: true,
      disclosure: null,
      coverage: [],
      sources: null,
      destinations: [],
    };
    const f = fakeApi([
      [
        "GET",
        "/api/v1/catalogue",
        () => ({
          json: [{ id: "school", label: "School", pluralLabel: "Schools", enabled: true, templates: [], mappings: [] }],
        }),
      ],
      ["GET", "/api/v1/config", () => ({ json: configView() })],
      ["GET", "/api/v1/runs", () => ({ json: { items: [], nextCursor: null } })],
      ["POST", "/api/v1/discovery/plan", () => ({ json: { ...plan, sourcePlan: null } })],
      [
        "POST",
        "/api/v1/discovery/runs",
        (r) =>
          (r.body as { confirm?: boolean }).confirm
            ? { status: 202, json: { operationId: "op-run" } }
            : { json: { needsConfirmation: true, plan } },
      ],
      [
        "GET",
        "/api/v1/operations/op-run/events",
        () => ({ text: opEvents({ runId: 1, prospectIds: [] }, { progress: ["searching"] }) }),
      ],
    ]);
    const root = show(f.api, <DiscoverView openId={null} onOpen={() => {}} />);
    await type(await waitFor(() => field(root, "Location")), "Springfield, IL");
    (await button(root, "Review plan")).click();
    await waitFor(() => byText(root, "h2", "Plan"));
    expect(text(root)).toContain("Web searches: 8");
    (await button(root, "Run discovery")).click();
    const dialog = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    const t = text(dialog);
    for (const s of [
      "Web searches: 8",
      "Online source queries: 0",
      "Enrichment searches (at most): 10",
      "Web page fetches (at most): 30",
      "AI calls: 1",
      "Total paid or rate-limited calls: 18",
    ])
      expect(t).toContain(s);
    // nothing was started yet
    expect(f.called("POST", "/api/v1/discovery/runs")).toHaveLength(0);
    (await button(dialog, "Run discovery")).click();
    await waitFor(() => f.called("POST", "/api/v1/discovery/runs").length === 1);
    expect(f.called("POST", "/api/v1/discovery/runs")[0]?.body).toMatchObject({ confirm: true });
    await waitFor(() => byText(root, "h2", "Results (0)"));
  });

  it("T-WEB-08 a server-side needs_confirmation answer also opens the confirmation (plan recomputed)", async () => {
    const plan = {
      mode: "web",
      locationQuery: "X",
      types: [],
      queries: [],
      estimate: {
        searchCalls: 20,
        onlineSourceCalls: 2,
        maxEnrichmentSearches: 0,
        maxFetches: 0,
        llmCalls: 1,
        total: 22,
      },
      needsConfirmation: true,
      disclosure: null,
      coverage: [],
      sources: null,
      destinations: [],
    };
    const f = fakeApi([
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/config", () => ({ json: configView() })],
      ["GET", "/api/v1/runs", () => ({ json: { items: [], nextCursor: null } })],
      ["POST", "/api/v1/discovery/plan", () => ({ json: { ...plan, needsConfirmation: false } })],
      ["POST", "/api/v1/discovery/runs", () => ({ json: { needsConfirmation: true, plan } })],
    ]);
    const root = show(f.api, <DiscoverView openId={null} onOpen={() => {}} />);
    await type(await waitFor(() => field(root, "Location")), "X");
    (await button(root, "Review plan")).click();
    (await button(root, "Run discovery")).click();
    const dialog = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    expect(text(dialog)).toContain("Web searches: 20");
    expect(text(dialog)).toContain("Online source queries: 2");
  });

  it("T-LOC-09 (UI) the endpoint receiving the typed text is named before the first resolve; nothing is sent until Resolve", async () => {
    const f = fakeApi([
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      [
        "GET",
        "/api/v1/config",
        () => ({
          json: configView({ location: { geocoder: "nominatim", nominatimEndpoint: "https://geo.example.org" } }),
        }),
      ],
      ["GET", "/api/v1/runs", () => ({ json: { items: [], nextCursor: null } })],
      ["POST", "/api/v1/geocode", () => ({ status: 202, json: { operationId: "op-geo" } })],
      [
        "GET",
        "/api/v1/operations/op-geo/events",
        () => ({
          text: opEvents({
            candidates: [
              {
                osm_type: "relation",
                osm_id: 129669,
                display_name: "Emporia, Lyon County, Kansas, United States",
                lat: 38.4,
                lon: -96.18,
                address: {},
                shortName: "Emporia, Kansas, US",
                resolved: {
                  osm_type: "relation",
                  osm_id: 129669,
                  display_name: "Emporia, Lyon County, Kansas, United States",
                  lat: 38.4,
                  lon: -96.18,
                  short_name: "Emporia, Kansas, US",
                  boundingbox: [38.36, 38.45, -96.25, -96.13],
                  state_code: "KS",
                },
              },
            ],
            attribution: { text: "© OpenStreetMap contributors", url: "https://www.openstreetmap.org/copyright" },
          }),
        }),
      ],
    ]);
    const root = show(f.api, <DiscoverView openId={null} onOpen={() => {}} />);
    await waitFor(() => text(root).includes("https://geo.example.org"));
    expect(text(root)).toContain(
      "Resolve location sends the text you typed to https://geo.example.org (OpenStreetMap Nominatim). Nothing is sent until you press Resolve.",
    );
    await type(await waitFor(() => field(root, "Location")), "Emporia, KS");
    expect(f.called("POST", "/api/v1/geocode")).toHaveLength(0);
    (await button(root, "Resolve location")).click();
    (await button(root, "Emporia, Kansas, US")).click();
    await waitFor(() => byText(root, "[role=status]", "Resolved: Emporia, Lyon County"));
    expect(f.called("POST", "/api/v1/geocode")[0]?.body).toEqual({ text: "Emporia, KS" });
    expect((field(root, "Location") as HTMLInputElement).value).toBe("Emporia, Kansas, US");
  });

  it("T-WEB-09 Settings: every section of spec-R177 is present (and reachable from the navigation)", async () => {
    const f = fakeApi([
      ["GET", "/api/v1/config", () => ({ json: configView() })],
      ["GET", "/api/v1/usage", () => ({ json: [] })],
      ["GET", "/api/v1/health/providers", () => ({ json: [] })],
    ]);
    const root = show(f.api, <SettingsView />);
    await waitFor(() => byText(root, "h2", "AI provider"));
    const headings = [...root.querySelectorAll("h2")].map((h) => text(h));
    expect(headings).toEqual(SETTINGS_SECTIONS.map((s) => s.title));
    // spec-R177 wording → the section that carries it
    const required: [RegExp, string][] = [
      [/LLM|AI provider/, "AI provider"],
      [/search/i, "Web search"],
      [/business profile/i, "Business profile"],
      [/types/i, "Organisation types, templates, source mappings and type suggestions"],
      [/location/i, "Location lookup"],
      [/Sources & data/, "Sources & data"],
      [/privacy/i, "Privacy"],
      [/secret/i, "Secret storage"],
      [/export|backup/i, "Data: export and backup"],
      [/usage/i, "Usage"],
      [/health/i, "Provider health"],
    ];
    for (const [re, title] of required) {
      expect(title).toMatch(re);
      expect(headings).toContain(title);
    }
    // the catalogue and Sources & data sections lead to their views (types, templates, mappings, suggestions;
    // datasets, OSM regions, Overpass / NPI opt-ins, CSV imports)
    expect(byText<HTMLAnchorElement>(root, "a", "open Organisation types")?.getAttribute("href")).toBe("#/types");
    expect(byText<HTMLAnchorElement>(root, "a", "open Sources & data")?.getAttribute("href")).toBe("#/sources");
    expect(text(root)).toContain("Datasets, OpenStreetMap regions, the Overpass and NPI opt-ins and CSV imports");
    expect(NAV.map((n) => n.view)).toEqual([
      "prospects",
      "discover",
      "records",
      "sources",
      "types",
      "trash",
      "settings",
    ]);
  });

  it("T-WEB-10 Sources & data: CCD import shows progress, vintage and publisher; Overpass needs the policy acknowledgement", async () => {
    let imported = false;
    const sources = () => [
      source({
        id: "nces_ccd",
        scopes: imported
          ? [
              {
                scope: { state: "KS" },
                vintage: "2025-26 preliminary",
                importRunId: 3,
                finishedAt: "2026-10-06T12:00:00.000Z",
              },
            ]
          : [],
      }),
      source({
        id: "osm_overpass",
        kind: "online",
        title: "OpenStreetMap via Overpass API",
        publisher: "OpenStreetMap contributors",
        licence: "ODbL 1.0",
        optIn: true,
        optedIn: false,
        enabled: false,
        disclosure: OVERPASS_TEXT,
      }),
    ];
    const f = fakeApi([
      ["GET", "/api/v1/sources", () => ({ json: sources() })],
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/imports", () => ({ json: { items: [], nextCursor: null } })],
      ["GET", "/api/v1/attribution", () => ({ json: [] })],
      ["POST", "/api/v1/datasets/nces_ccd/import", () => ({ status: 202, json: { operationId: "op-imp" } })],
      [
        "GET",
        "/api/v1/operations/op-imp/events",
        () => {
          imported = true;
          return { text: opEvents({ sourceId: "nces_ccd", runs: [] }, { progress: ["downloading", "parsing"] }) };
        },
      ],
      ["PUT", "/api/v1/sources/overpass", () => ({ json: { ...sources()[1], optedIn: true, enabled: true } })],
    ]);
    const root = show(f.api, <SourcesView />);
    const card = await waitFor(() => byText(root, "article", "NCES Common Core of Data"));
    expect(text(card)).toContain("Publisher: U.S. Department of Education, National Center for Education Statistics");
    expect(text(card)).toContain("Licence: Public domain (U.S. federal data)");
    await type(field(card, "States") as HTMLInputElement, "ks");
    (await button(card, /^Import$/)).click();
    await waitFor(() => byText(card, "[role=status]", "Parsing") || byText(card, "summary", "Steps (2)"));
    await waitFor(() => text(card).includes("vintage 2025-26 preliminary"));
    expect(f.called("POST", "/api/v1/datasets/nces_ccd/import")[0]?.body).toEqual({ states: ["KS"] });
    expect(text(byText(root, "article", "NCES Common Core of Data") as HTMLElement)).toContain(
      "KS — vintage 2025-26 preliminary",
    );

    // Overpass opt-in: the policy text and a checkbox that must be ticked before "Turn on"
    const op = await waitFor(() => byText(root, "article", "OpenStreetMap via Overpass API"));
    (await button(op, "Use the public Overpass server")).click();
    const dialog = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    expect(text(dialog)).toContain(OVERPASS_TEXT);
    const on = await button(dialog, "Turn on");
    expect(on.disabled).toBe(true);
    await check(field(dialog, "I have read the Overpass usage policy and accept it") as HTMLInputElement);
    expect((await button(dialog, "Turn on")).disabled).toBe(false);
    (await button(dialog, "Turn on")).click();
    await waitFor(() => f.called("PUT", "/api/v1/sources/overpass").length === 1);
    expect(f.called("PUT", "/api/v1/sources/overpass")[0]?.body).toEqual({ mode: "public", acknowledgePolicy: true });
  });

  it("T-LIC-02 (UI) an export with OSM values warns first and offers the attribution file; without OSM it saves directly", async () => {
    const saved: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    let osm = true;
    const warning =
      "Sharing this file outside your organisation makes it an ODbL database: keep the licence notice and share alike";
    const f = fakeApi([
      ["GET", "/api/v1/config", () => ({ json: configView() })],
      ["GET", "/api/v1/usage", () => ({ json: [] })],
      ["GET", "/api/v1/health/providers", () => ({ json: [] })],
      [
        "GET",
        "/api/v1/export/prospects.csv",
        () => ({
          text: "name,sources,licence\r\n",
          headers: {
            "content-type": "text/csv",
            "content-disposition": 'attachment; filename="prospects.csv"',
            ...(osm ? { "x-export-notice": encodeURIComponent(warning) } : {}),
          },
        }),
      ],
      [
        "GET",
        "/api/v1/attribution",
        () => ({
          json: [
            {
              source: "osm_extract",
              text: "© OpenStreetMap contributors",
              url: "https://www.openstreetmap.org/copyright",
              licence: "ODbL 1.0",
              data_timestamp: "2026-10-04T20:20:21Z",
            },
            {
              source: "nces_ccd",
              text: "Source: NCES Common Core of Data",
              url: null,
              licence: "Public domain (U.S. federal data)",
              data_timestamp: null,
            },
          ],
        }),
      ],
    ]);
    const root = show(f.api, <SettingsView />);
    (await button(root, "Export prospects (CSV)")).click();
    const dialog = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    expect(text(dialog)).toContain(warning);
    expect(text(dialog)).toContain("© OpenStreetMap contributors, ODbL 1.0, https://www.openstreetmap.org/copyright");
    expect(text(dialog)).toContain("Newest OpenStreetMap data: 2026-10-04T20:20:21Z");
    expect(saved).toEqual([]); // warned first: nothing saved yet
    (await button(dialog, "Save prospects.csv")).click();
    expect(saved).toEqual(["prospects.csv", "prospects.csv.ATTRIBUTION.txt"]);
    osm = false;
    saved.length = 0;
    (await button(root, "Export prospects (CSV)")).click();
    await waitFor(() => saved.length === 1);
    expect(saved).toEqual(["prospects.csv"]);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("App shell: no session → the launch-link hint; with a session → navigation landmark and views", async () => {
    const none = fakeApi([]);
    none.routes.splice(0, none.routes.length, [
      "GET",
      "/api/v1/session",
      () => ({
        status: 401,
        json: { error: { kind: "unauthorized", message: "Open the launch link printed in your terminal" } },
      }),
    ]);
    const r1 = show(none.api, <App api={none.api} />);
    await waitFor(() => text(r1).includes("Open the launch link printed in your terminal"));
    const ok = fakeApi([
      ["GET", "/api/v1/prospects/stats", () => ({ json: {} })],
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/prospects", () => ({ json: { items: [], nextCursor: null } })],
    ]);
    const r2 = show(ok.api, <App api={ok.api} />);
    await waitFor(() => byText(r2, "h1", "Prospects"));
    expect(r2.querySelector("nav[aria-label=Main]")).not.toBeNull();
    expect(byText(r2, "a.skip", "Skip to content")).not.toBeNull();
    expect(byText<HTMLAnchorElement>(r2, "nav a", "Prospects")?.getAttribute("aria-current")).toBe("page");
  });
});
