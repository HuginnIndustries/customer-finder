// @vitest-environment happy-dom
// MS15 Web UI — components and the prospect detail (spec-M35): T-WEB-01 (text-only rendering), T-WEB-02 (links),
// T-WEB-03 (modal ownership: cancel on close, stale answers ignored), T-WEB-04 (AI marking, verified contacts),
// T-WEB-05 (copy), T-WEB-06 (error states re-enable), T-LIC-01 (OSM credit, UI part), T-LIC-03/04/05 (statements,
// IRS caveats, GNIS label and coverage notes in the UI).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page, ProspectDetailResponse, ProspectRow, TypeCoverage } from "../../src/server/api-types.js";
import { CoverageList, OsmCredit } from "../../web/src/components/attribution.js";
import { ExternalLink, UNSUPPORTED_LINK } from "../../web/src/components/ui.js";
import { ProspectDetailModal } from "../../web/src/views/prospect-detail.js";
import { ProspectsView } from "../../web/src/views/prospects.js";
import { RecordsView } from "../../web/src/views/records.js";
import { contact, detail, draft, prospect } from "./fixtures.js";
import {
  button,
  byText,
  fakeApi,
  field,
  mount,
  opEvents,
  openSse,
  type Route,
  text,
  tick,
  type,
  waitFor,
} from "./kit.js";

const mounted: { unmount(): void }[] = [];
afterEach(() => {
  for (const m of mounted.splice(0)) m.unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});
const show = (...a: Parameters<typeof mount>) => {
  const m = mount(...a);
  mounted.push(m);
  return m.root;
};

const detailRoute = (d: ProspectDetailResponse | ((id: number) => ProspectDetailResponse)): Route => [
  "GET",
  /^\/api\/v1\/prospects\/(\d+)$/,
  (_r, m) => ({ json: typeof d === "function" ? d(Number(m?.[1])) : d }),
];

describe("MS15 web components", () => {
  it("T-WEB-01 untrusted text is rendered as text (no element is created from a description)", async () => {
    const p = prospect({ description: "<img src=x onerror=alert(1)>", name: "<b>Bold</b> Org" });
    const f = fakeApi([detailRoute(detail(p))]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    await waitFor(() => text(root).includes("<img src=x onerror=alert(1)>"));
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("b")).toBeNull();
    expect(text(root)).toContain("<b>Bold</b> Org");
  });

  it("T-WEB-02 only http(s) links become anchors (noopener noreferrer, host shown); others are refused as text", () => {
    const root = show(
      fakeApi([]).api,
      <ul>
        <li id="a">
          <ExternalLink url="https://example.org" />
        </li>
        <li id="b">
          <ExternalLink url="javascript:alert(1)" />
        </li>
        <li id="c">
          <ExternalLink url="file:///etc/passwd" />
        </li>
        <li id="d">
          <ExternalLink url="ftp://files.example.org/list.csv" />
        </li>
      </ul>,
    );
    const a = root.querySelector<HTMLAnchorElement>("#a a");
    expect(a?.getAttribute("href")).toBe("https://example.org");
    expect(a?.getAttribute("target")).toBe("_blank");
    expect(a?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(text(root.querySelector("#a") as HTMLElement)).toContain("(example.org)");
    for (const id of ["#b", "#c", "#d"]) {
      const li = root.querySelector(id) as HTMLElement;
      expect(li.querySelector("a")).toBeNull();
      expect(text(li)).toContain(UNSUPPORTED_LINK);
    }
    expect(root.querySelectorAll("a")).toHaveLength(1);
  });

  it("T-WEB-03 closing the detail during Find contacts sends a keepalive cancel; the late answer changes nothing", async () => {
    const slow = openSse();
    const loads: number[] = [];
    const f = fakeApi([
      detailRoute((id) => {
        loads.push(id);
        return detail(prospect({ id }));
      }),
      ["POST", "/api/v1/prospects/1/find-contacts", () => ({ status: 202, json: { operationId: "op-find" } })],
      ["GET", "/api/v1/operations/op-find/events", () => ({ stream: slow.stream })],
      ["POST", "/api/v1/operations/op-find/cancel", () => ({ status: 202, json: { operationId: "op-find" } })],
    ]);
    let open = true;
    const onChanged = vi.fn();
    const m = mount(f.api, <ProspectDetailModal id={1} onClose={() => (open = false)} onChanged={onChanged} />);
    mounted.push(m);
    (await button(m.root, "Find contacts")).click();
    await waitFor(() => byText(m.root, "button", "Finding contacts…"));
    // the user closes the modal: the owner unmounts it
    (await button(m.root, "Close")).click();
    expect(open).toBe(false);
    m.unmount();
    await waitFor(() => f.called("POST", "/api/v1/operations/op-find/cancel").length === 1);
    expect(f.called("POST", "/api/v1/operations/op-find/cancel")[0]?.keepalive).toBe(true);
    // the stale final answer arrives late: no reload, no re-render, nothing reopened
    const before = f.calls.length;
    slow.finish(opEvents(null, { progress: [] }));
    await tick(30);
    expect(onChanged).not.toHaveBeenCalled();
    expect(f.calls.length).toBe(before);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("T-WEB-03 / spec-R179 a stale detail response never overwrites the newer one", async () => {
    let releaseFirst!: () => void;
    const first = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const f = fakeApi([
      [
        "GET",
        /^\/api\/v1\/prospects\/(\d+)$/,
        async (_r, m) => {
          const id = Number(m?.[1]);
          if (id === 1) await first;
          return { json: detail(prospect({ id, name: id === 1 ? "Old prospect" : "New prospect" })) };
        },
      ],
      ["GET", "/api/v1/prospects/stats", () => ({ json: {} })],
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      [
        "GET",
        "/api/v1/prospects",
        () => ({
          json: {
            items: [prospect({ id: 1, name: "Old prospect" }), prospect({ id: 2, name: "New prospect" })],
            nextCursor: null,
          },
        }),
      ],
    ]);
    let openId: number | null = 1;
    const m = mount(f.api, <ProspectsView openId={openId} onOpen={(id) => (openId = id)} />);
    mounted.push(m);
    await tick(10);
    // switch to prospect 2 while 1 is still loading (same modal component, new id)
    const { render } = await import("preact");
    const { ApiContext } = await import("../../web/src/state.js");
    render(
      <ApiContext.Provider value={f.api}>
        <ProspectsView openId={2} onOpen={(id) => (openId = id)} />
      </ApiContext.Provider>,
      m.root,
    );
    await waitFor(() => byText(m.root, "h2", "New prospect"));
    releaseFirst();
    await tick(30);
    expect(byText(m.root, "h2", "New prospect")).not.toBeNull();
    expect(byText(m.root, "h2", "Old prospect")).toBeNull();
  });

  it("T-WEB-04 AI-knowledge rows carry the badge; only verified contacts carry the verified mark", async () => {
    const p = prospect({ provenance: "ai_knowledge", name: "Guessed Org" });
    const contacts = [
      contact({ id: 1, name: "Seen On Page", verified: true, provenance: "website" }),
      contact({
        id: 2,
        name: "Model Guess",
        verified: false,
        provenance: "ai_guess",
        isPrimary: false,
        email: "g@x.example",
      }),
      contact({
        id: 3,
        name: "Dataset Officer",
        verified: false,
        provenance: "dataset",
        isPrimary: false,
        email: null,
      }),
    ];
    const f = fakeApi([detailRoute(detail(p, { contacts }))]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    await waitFor(() => text(root).includes("Model Guess"));
    expect(byText(root, ".badge", "AI suggestion — not from a search result")).not.toBeNull();
    const items = [...root.querySelectorAll(".contacts > li")];
    const verified = items.map((li) => li.querySelector(".badge-verified") !== null);
    expect(verified).toEqual([true, false, false]);
    expect(text(items[1] as HTMLElement)).toContain("AI-extracted");
    expect(text(items[2] as HTMLElement)).toContain("From a dataset");
    // list rows mark it too
    const list = fakeApi([
      ["GET", "/api/v1/prospects/stats", () => ({ json: {} })],
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/prospects", () => ({ json: { items: [p], nextCursor: null } satisfies Page<ProspectRow> })],
    ]);
    const lr = show(list.api, <ProspectsView openId={null} onOpen={() => {}} />);
    await waitFor(() => byText(lr, "td", "Guessed Org"));
    expect(byText(lr, "td .badge-ai", "AI suggestion — not from a search result")).not.toBeNull();
  });

  it("T-WEB-05 Copy subject / Copy body call the clipboard API with the exact text", async () => {
    const writeText = vi.fn(async (_t: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const o = draft({ subject: "Banners  for game day ", body: "Hi Pat,\n\nWe make banners.\n" });
    const f = fakeApi([detailRoute(detail(prospect(), { outreach: [o], contacts: [contact()] }))]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    (await button(root, "Copy subject")).click();
    await waitFor(() => writeText.mock.calls.length === 1);
    (await button(root, "Copy body")).click();
    await waitFor(() => writeText.mock.calls.length === 2);
    expect(writeText.mock.calls.map((c) => c[0])).toEqual(["Banners  for game day ", "Hi Pat,\n\nWe make banners.\n"]);
  });

  it("T-WEB-06 an API 500 on save shows the error and re-enables the button (no stuck Saving…)", async () => {
    let fail = true;
    const f = fakeApi([
      detailRoute(detail(prospect())),
      [
        "PATCH",
        "/api/v1/prospects/1",
        () =>
          fail
            ? { status: 500, json: { error: { kind: "internal", message: "Database is read-only" } } }
            : { json: prospect({ notes: "call back" }) },
      ],
    ]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    const notes = await waitFor(() => field<HTMLTextAreaElement>(root, "Notes"));
    await type(notes, "call back");
    const save = await button(root, "Save notes");
    save.click();
    await waitFor(() => byText(root, "[role=alert]", "Database is read-only"));
    const again = await button(root, "Save notes");
    expect(again.disabled).toBe(false);
    expect(byText(root, "button", "Saving…")).toBeNull();
    fail = false;
    again.click();
    await waitFor(() => byText(root, "[role=status]", "Saved"));
    expect(byText(root, "[role=alert]", "Database is read-only")).toBeNull();
    expect(f.called("PATCH", "/api/v1/prospects/1").map((c) => c.body)).toEqual([
      { notes: "call back" },
      { notes: "call back" },
    ]);
  });

  it("T-LIC-01 (UI) the OSM credit and per-row badges appear with OSM rows only; statements and IRS caveats (T-LIC-03/04)", async () => {
    const osmDetail = detail(prospect({ provenance: "osm", fieldSources: { name: "osm_extract" } }), {
      attribution: {
        statements: [
          {
            sourceId: "osm_extract",
            title: "OpenStreetMap",
            publisher: "OpenStreetMap contributors",
            licence: "ODbL 1.0",
            vintage: "2026-10-04",
            text: "Source: OpenStreetMap (OpenStreetMap contributors), 2026-10-04. ODbL 1.0",
          },
        ],
        osmCredit: {
          text: "© OpenStreetMap contributors",
          url: "https://www.openstreetmap.org/copyright",
          note: "Mapped by volunteers; may be incomplete or outdated",
        },
        badges: [{ label: "OSM way 2001", url: "https://www.openstreetmap.org/way/2001" }],
        caveats: [],
        labels: ["Unverified (2009 import)"],
      },
    });
    const f = fakeApi([detailRoute(osmDetail)]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    const credit = await waitFor(() => byText<HTMLAnchorElement>(root, "a", "© OpenStreetMap contributors"));
    expect(credit.getAttribute("href")).toBe("https://www.openstreetmap.org/copyright");
    expect(text(root)).toContain("Mapped by volunteers; may be incomplete or outdated");
    expect(byText<HTMLAnchorElement>(root, "a", "OSM way 2001")?.getAttribute("href")).toBe(
      "https://www.openstreetmap.org/way/2001",
    );
    expect(text(root)).toContain("Unverified (2009 import)");
    expect(text(root)).toContain("Source: OpenStreetMap (OpenStreetMap contributors), 2026-10-04. ODbL 1.0");

    // a BMF-backed church: statement with "no licence terms published" and both IRS caveats; no OSM credit
    const church = detail(prospect({ id: 2, type: "church", provenance: "dataset" }), {
      attribution: {
        statements: [
          {
            sourceId: "irs_bmf",
            title: "IRS Exempt Organizations Business Master File",
            publisher: "Internal Revenue Service",
            licence: "U.S. federal data; no licence terms published",
            vintage: "2026-09",
            text: "Source: IRS Exempt Organizations Business Master File (Internal Revenue Service), 2026-09. U.S. federal data; no licence terms published",
          },
        ],
        osmCredit: null,
        badges: [],
        caveats: [
          "Churches are not required to apply for IRS recognition, so many are missing from this list",
          "IRS addresses are filing (often headquarters) addresses",
        ],
        labels: [],
      },
    });
    const g = fakeApi([detailRoute(church)]);
    const r2 = show(g.api, <ProspectDetailModal id={2} onClose={() => {}} onChanged={() => {}} />);
    await waitFor(() => text(r2).includes("no licence terms published"));
    expect(text(r2)).toContain("Churches are not required to apply for IRS recognition");
    expect(text(r2)).toContain("IRS addresses are filing (often headquarters) addresses");
    expect(byText(r2, "a", "© OpenStreetMap contributors")).toBeNull();

    // list view: credit only while an OSM-derived row is listed
    const rows = [prospect({ id: 3, name: "Dataset only", provenance: "dataset", fieldSources: { name: "nces_ccd" } })];
    const lf = fakeApi([
      ["GET", "/api/v1/prospects/stats", () => ({ json: {} })],
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/prospects", () => ({ json: { items: rows, nextCursor: null } })],
    ]);
    const lr = show(lf.api, <ProspectsView openId={null} onOpen={() => {}} />);
    await waitFor(() => byText(lr, "td", "Dataset only"));
    expect(byText(lr, "a", "© OpenStreetMap contributors")).toBeNull();
    rows.push(prospect({ id: 4, name: "Way 2001", provenance: "dataset", fieldSources: { website: "osm_extract" } }));
    const lf2 = fakeApi(
      lf.routes.slice(0, 2).concat([["GET", "/api/v1/prospects", () => ({ json: { items: rows, nextCursor: null } })]]),
    );
    const lr2 = show(lf2.api, <ProspectsView openId={null} onOpen={() => {}} />);
    await waitFor(() => byText(lr2, "td", "Way 2001"));
    expect(byText(lr2, "a", "© OpenStreetMap contributors")).not.toBeNull();
  });

  it("T-LIC-01 (UI) records browser: OSM badge per row and the credit; T-LIC-05 GNIS label", async () => {
    const statement = (sourceId: string, text: string) => ({
      sourceId,
      title: sourceId,
      publisher: "p",
      licence: "l",
      vintage: "v",
      text,
    });
    const rec = (id: number, sourceId: string, over: Record<string, unknown> = {}) => ({
      id,
      sourceId,
      sourceKey: sourceId === "osm_extract" ? "way/2001" : `k${id}`,
      name: `Record ${id}`,
      status: "open",
      verifyFlag: false,
      chainFlag: false,
      codes: {},
      codesText: "",
      importRunId: 1,
      geoPrecision: "source",
      firstSeenAt: "2026-10-06T12:00:00.000Z",
      lastSeenAt: "2026-10-06T12:00:00.000Z",
      staleSince: null,
      types: ["school"],
      badges: [],
      osm: null,
      statement: statement(sourceId, `Source: ${sourceId} statement`),
      linkedProspectId: null,
      ...over,
    });
    const only = fakeApi([
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/sources", () => ({ json: [] })],
      ["GET", "/api/v1/records", () => ({ json: { items: [rec(1, "nces_ccd")], nextCursor: null } })],
    ]);
    const r1 = show(only.api, <RecordsView onOpenProspect={() => {}} />);
    await waitFor(() => byText(r1, "td", "Record 1"));
    expect(text(r1)).toContain("Source: nces_ccd statement");
    expect(byText(r1, "a", "© OpenStreetMap contributors")).toBeNull();
    const osm = fakeApi([
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/sources", () => ({ json: [] })],
      [
        "GET",
        "/api/v1/records",
        () => ({
          json: {
            items: [
              rec(2, "osm_extract", {
                osm: { label: "OSM way 2001", url: "https://www.openstreetmap.org/way/2001" },
                badges: ["Unverified (2009 import)"],
              }),
            ],
            nextCursor: null,
          },
        }),
      ],
      ["POST", "/api/v1/records/promote", () => ({ status: 201, json: { prospectIds: [77] } })],
    ]);
    const opened: number[] = [];
    const r2 = show(osm.api, <RecordsView onOpenProspect={(id) => opened.push(id)} />);
    await waitFor(() => byText(r2, "td", "Record 2"));
    expect(byText<HTMLAnchorElement>(r2, "a", "OSM way 2001")?.getAttribute("href")).toBe(
      "https://www.openstreetmap.org/way/2001",
    );
    expect(byText(r2, "a", "© OpenStreetMap contributors")).not.toBeNull();
    expect(text(r2)).toContain("Unverified (2009 import)");
    (await button(r2, "Add to pipeline")).click();
    (await button(r2, "In pipeline")).click();
    expect(osm.called("POST", "/api/v1/records/promote")[0]?.body).toEqual({ recordIds: [2] });
    expect(opened).toEqual([77]);
  });

  it("T-LIC-05 (UI) coverage notes: small-business note with the openstreetmap.org link, HOA note, IRS caveats", () => {
    const coverage: TypeCoverage[] = [
      {
        typeId: "trades",
        label: "Trades",
        coverageNote: null,
        sources: [{ sourceId: "osm_extract", status: "ready" }] as TypeCoverage["sources"],
        status: "ready",
        actions: [],
        notes: [
          "OSM lists only a fraction of small businesses in small US towns (one study: 18.6%)",
          "Missing a place? Add it on openstreetmap.org",
        ],
      },
      {
        typeId: "hoa",
        label: "HOA",
        coverageNote: "HOAs have no key-free structured source — use web search or your own list",
        sources: [],
        status: "no_mapping",
        message: "no structured source",
        actions: ["Import your own list (CSV)"],
        notes: ["HOAs have no key-free structured source — use web search or your own list"],
      },
    ];
    const root = show(fakeApi([]).api, <CoverageList coverage={coverage} />);
    expect(text(root)).toContain("OSM lists only a fraction of small businesses in small US towns (one study: 18.6%)");
    const add = byText<HTMLAnchorElement>(root, "a", "Missing a place? Add it on openstreetmap.org");
    expect(add?.getAttribute("href")).toBe("https://www.openstreetmap.org/");
    expect(add?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(text(root)).toContain("HOAs have no key-free structured source");
    const credit = show(fakeApi([]).api, <OsmCredit />);
    expect(byText(credit, "a", "© OpenStreetMap contributors")).not.toBeNull();
  });
});
