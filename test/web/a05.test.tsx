// @vitest-environment happy-dom
// A05 web UI (MS21d web part; spec-M35 on a scripted API): T-WEB-13 (the edit form's new fields, changed-only PATCH,
// server field errors under each field), T-WEB-14 ("Append a note" through `notes/append`), T-WEB-15 ("Merge into…":
// search among active prospects, dry-run preview with moves / filled fields / conflicts / the restore warning, then
// the confirmed merge), T-WEB-16 (merge: stale searches and previews never overwrite newer ones, spec-R179; a refused
// merge re-enables its button, spec-R173; preview values are text, spec-R170), T-WEB-17 ("Added by an agent" on
// prospects, contacts and drafts, spec-R277), T-WEB-18 (the plan lists its destinations, spec-R279).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscoveryPlan, MergeReport, ProspectRow } from "../../src/server/api-types.js";
import { DiscoverView } from "../../web/src/views/discover.js";
import { ProspectDetailModal } from "../../web/src/views/prospect-detail.js";
import { ProspectTable } from "../../web/src/views/prospects.js";
import { configView, contact, detail, draft, prospect } from "./fixtures.js";
import { button, byText, fakeApi, field, mount, type Route, text, tick, type, waitFor } from "./kit.js";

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

const RESTORE_WARNING = "The merged prospect goes to the trash as an empty shell: restoring it does not undo the merge";

/** A promise with its resolve function (a response the test releases later). */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const input = (root: ParentNode, label: string | RegExp) => field<HTMLInputElement>(root, label) as HTMLInputElement;

function report(over: Partial<MergeReport> = {}): MergeReport {
  return {
    keepId: 3,
    mergeId: 7,
    dryRun: true,
    moved: { contacts: 2, contactsMergedInto: [{ from: 21, into: 11 }], outreach: 1, sources: 3, records: 1 },
    filledFields: ["mainPhone", "address"],
    conflicts: [{ field: "website", kept: "https://ehs.example/", dropped: "https://emporiahs.example/" }],
    warnings: [RESTORE_WARNING],
    ...over,
  };
}

/** Routes for a small pipeline: detail by id, the list with `q`, and the merge endpoint (scripted per keeper). */
function pipeline(
  rows: ProspectRow[],
  merge: (keepId: number, body: { mergeId: number; dryRun?: boolean }) => ReturnType<Route[2]>,
  list?: (q: string) => ReturnType<Route[2]>,
): Route[] {
  return [
    [
      "GET",
      /^\/api\/v1\/prospects\/(\d+)$/,
      (_r, m) => {
        const p = rows.find((x) => x.id === Number(m?.[1]) && x.deletedAt === null);
        return p
          ? { json: detail(p) }
          : { status: 404, json: { error: { kind: "not_found", message: "Prospect not found" } } };
      },
    ],
    [
      "GET",
      "/api/v1/prospects",
      (r) => {
        const q = r.query.get("q") ?? "";
        if (list) return list(q);
        const items = rows.filter((p) => p.deletedAt === null && p.name.toLowerCase().includes(q.toLowerCase()));
        return { json: { items, nextCursor: null } };
      },
    ],
    [
      "POST",
      /^\/api\/v1\/prospects\/(\d+)\/merge$/,
      (r, m) => merge(Number(m?.[1]), r.body as { mergeId: number; dryRun?: boolean }),
    ],
  ];
}

describe("A05 web UI (MS21d web part)", () => {
  it("T-WEB-13 the edit form sends only changed fields incl. email / phone / address; a field error shows under its field", async () => {
    let row = prospect({ id: 1, location: "Emporia, KS", mainEmail: null, mainPhone: null, address: null });
    const f = fakeApi([
      ["GET", "/api/v1/prospects/1", () => ({ json: detail(row) })],
      [
        "PATCH",
        "/api/v1/prospects/1",
        (r) => {
          const b = r.body as Partial<ProspectRow>;
          if (typeof b.mainEmail === "string" && !b.mainEmail.includes("@")) {
            return {
              status: 422,
              json: {
                error: {
                  kind: "validation",
                  message: "That is not a valid e-mail address",
                  fields: [{ path: "mainEmail", message: "Invalid email" }],
                },
              },
            };
          }
          row = { ...row, ...b };
          return { json: row };
        },
      ],
    ]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    (await button(root, "Edit details")).click();
    const form = await waitFor(() => root.querySelector<HTMLElement>("form[aria-label='Edit details']"));
    // the form starts from the stored values
    expect(input(form, "Name").value).toBe("Emporia High School");
    expect(input(form, "Location").value).toBe("Emporia, KS");
    await type(input(form, "Email"), "not-an-email");
    await type(input(form, "Phone"), "620-555-0100");
    await type(input(form, "Address"), "3302 W 18th Ave, Emporia, KS 66801");
    await type(input(form, "Location"), "");
    (await button(form, "Save details")).click();
    // the server's message for mainEmail sits under the Email field; the button is usable again
    const err = await waitFor(() => byText(form, ".field-error", "Invalid email"));
    expect(err.closest(".field")?.querySelector("label")?.textContent).toBe("Email");
    expect(input(form, "Email").getAttribute("aria-invalid")).toBe("true");
    expect(input(form, "Phone").getAttribute("aria-invalid")).toBeNull();
    expect(byText(form, "[role=alert]", "That is not a valid e-mail address")).not.toBeNull();
    expect((await button(form, "Save details")).disabled).toBe(false);
    expect(f.called("PATCH", "/api/v1/prospects/1")[0]?.body).toEqual({
      location: null,
      address: "3302 W 18th Ave, Emporia, KS 66801",
      mainEmail: "not-an-email",
      mainPhone: "620-555-0100",
    });
    // corrected: saved, the form closes, the new values are shown, "Saved" stays visible
    await type(input(form, "Email"), "office@ehs.example");
    (await button(form, "Save details")).click();
    await waitFor(() => !root.querySelector("form[aria-label='Edit details']"));
    await waitFor(() => byText(root, "[role=status]", "Saved"));
    await waitFor(() => text(root).includes("office@ehs.example"));
    const fields = text(root.querySelector(".fields") as HTMLElement);
    expect(fields).toContain("Phone620-555-0100");
    expect(fields).toContain("Address3302 W 18th Ave, Emporia, KS 66801");
    expect(fields).not.toContain("Location");
    expect(f.called("PATCH", "/api/v1/prospects/1")).toHaveLength(2);
    expect(f.called("PATCH", "/api/v1/prospects/1")[1]?.body).toMatchObject({ mainEmail: "office@ehs.example" });
    // nothing changed → nothing sent
    (await button(root, "Edit details")).click();
    (await button(root, "Save details")).click();
    await waitFor(() => !root.querySelector("form[aria-label='Edit details']"));
    expect(f.called("PATCH", "/api/v1/prospects/1")).toHaveLength(2);
  });

  it("T-WEB-14 Append a note posts to notes/append (never a PATCH of the whole note); errors re-enable the button", async () => {
    let row = prospect({ id: 1, notes: "Called once." });
    const f = fakeApi([
      ["GET", "/api/v1/prospects/1", () => ({ json: detail(row) })],
      [
        "POST",
        "/api/v1/prospects/1/notes/append",
        (r) => {
          const t = (r.body as { text: string }).text;
          if (t.length > 40) {
            return {
              status: 422,
              json: {
                error: {
                  kind: "validation",
                  message: "The note would be longer than 10 000 characters",
                  fields: [{ path: "text", message: "Too long" }],
                },
              },
            };
          }
          row = { ...row, notes: `${row.notes}\n\n${t}` };
          return { json: row };
        },
      ],
    ]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    (await button(root, "Append a note")).click();
    const form = await waitFor(() => root.querySelector<HTMLElement>("form[aria-label='Append a note']"));
    expect((await button(form, "Append note")).disabled).toBe(true); // nothing typed yet
    await type(field<HTMLTextAreaElement>(form, "Note to append") as HTMLTextAreaElement, "x".repeat(41));
    (await button(form, "Append note")).click();
    await waitFor(() => byText(form, "[role=alert]", "longer than 10 000 characters"));
    expect((await button(form, "Append note")).disabled).toBe(false);
    await type(field<HTMLTextAreaElement>(form, "Note to append") as HTMLTextAreaElement, "Asked for a quote.");
    (await button(form, "Append note")).click();
    await waitFor(() => byText(root, "[role=status]", "Note added"));
    await waitFor(
      () =>
        (field<HTMLTextAreaElement>(root, "Notes") as HTMLTextAreaElement).value ===
        "Called once.\n\nAsked for a quote.",
    );
    expect(f.called("POST", "/api/v1/prospects/1/notes/append").map((c) => c.body)).toEqual([
      { text: "x".repeat(41) },
      { text: "Asked for a quote." },
    ]);
    expect(f.called("PATCH", "/api/v1/prospects/1")).toHaveLength(0);
  });

  it("T-WEB-15 Merge into…: find the keeper among active prospects, preview the dry run, then merge on confirmation", async () => {
    const loser = prospect({ id: 7, name: "Emporia HS" });
    const keeper = prospect({ id: 3, name: "Emporia High School", location: "Emporia, KS" });
    const other = prospect({ id: 9, name: "Emporia Middle School", location: null });
    const gone = prospect({ id: 12, name: "Emporia Old School", deletedAt: "2026-10-01T00:00:00.000Z" });
    const f = fakeApi(
      pipeline([loser, keeper, other, gone], (keepId, b) => ({
        json: report({ keepId, mergeId: b.mergeId, dryRun: b.dryRun === true }),
      })),
    );
    const opened: number[] = [];
    let changed = 0;
    const root = show(
      f.api,
      <ProspectDetailModal id={7} onClose={() => {}} onChanged={() => changed++} onOpen={(id) => opened.push(id)} />,
    );
    (await button(root, "Merge into…")).click();
    const panel = await waitFor(() => root.querySelector<HTMLElement>("[aria-label='Merge into another prospect']"));
    await type(input(panel, "Find the prospect to keep"), "emporia");
    (await button(panel, /^Find$/)).click();
    const list = await waitFor(() => panel.querySelector<HTMLElement>("[aria-label='Prospects to keep']"));
    // this prospect and trashed ones are never offered
    expect([...list.querySelectorAll("li")].map((li) => text(li))).toEqual([
      "Emporia High School #3 · Emporia, KS",
      "Emporia Middle School #9",
    ]);
    expect(f.called("GET", "/api/v1/prospects").at(-1)?.query.get("q")).toBe("emporia");
    expect(f.called("GET", "/api/v1/prospects").at(-1)?.query.get("trashed")).toBeNull();
    // by id: "#3" finds the prospect itself
    await type(input(panel, "Find the prospect to keep"), "#3");
    (await button(panel, /^Find$/)).click();
    await waitFor(() => f.called("GET", "/api/v1/prospects/3").length === 1);
    const byId = await waitFor(() => {
      const l = panel.querySelector<HTMLElement>("[aria-label='Prospects to keep']");
      return l && l.querySelectorAll("li").length === 1 ? l : null;
    });
    expect(text(byId)).toBe("Emporia High School #3 · Emporia, KS");
    // choosing it runs the dry run only
    (await button(byId, "Emporia High School")).click();
    const preview = await waitFor(() => panel.querySelector<HTMLElement>("[aria-label='Merge preview']"));
    expect(f.called("POST", "/api/v1/prospects/3/merge").map((c) => c.body)).toEqual([{ mergeId: 7, dryRun: true }]);
    const t = text(preview);
    for (const s of [
      "Emporia HS (#7) will be merged into Emporia High School (#3).",
      "Contacts moved: 2 (1 matched an existing contact and are combined with it)",
      "Outreach drafts moved: 1",
      "Search results moved: 3",
      "Linked records moved: 1",
      "Filled in on Emporia High School: Phone, Address",
      "Website: keeps “https://ehs.example/”, drops “https://emporiahs.example/”",
      RESTORE_WARNING,
    ]) {
      expect(t).toContain(s);
    }
    expect(changed).toBe(0);
    expect(opened).toEqual([]);
    // confirmed: the real merge, then the kept prospect opens
    (await button(preview, /^Merge into Emporia High School$/)).click();
    await waitFor(() => opened.length === 1);
    expect(opened).toEqual([3]);
    expect(changed).toBe(1);
    expect(f.called("POST", "/api/v1/prospects/3/merge").map((c) => c.body)).toEqual([
      { mergeId: 7, dryRun: true },
      { mergeId: 7, dryRun: false },
    ]);
    expect(f.called("POST", /\/merge$/).every((c) => c.headers.get("X-CSRF-Token") === "csrf-test")).toBe(true);
  });

  it("T-WEB-16 merge: late search and preview answers never overwrite newer ones; a refused merge re-enables; values stay text", async () => {
    const loser = prospect({ id: 7, name: "Emporia HS" });
    const a = prospect({ id: 3, name: "Emporia High School" });
    const b = prospect({ id: 9, name: "Emporia Middle School" });
    const slowSearch = deferred<{ json: unknown }>();
    let slowPreview = deferred<{ json: unknown }>();
    const f = fakeApi(
      pipeline(
        [loser, a, b],
        (keepId, body) => {
          if (keepId === 3) return slowPreview.promise;
          if (body.dryRun) {
            return {
              json: report({
                keepId,
                filledFields: [],
                conflicts: [{ field: "name", kept: "Emporia Middle School", dropped: "<img src=x onerror=alert(1)>" }],
              }),
            };
          }
          return {
            status: 409,
            json: {
              error: {
                kind: "operation_busy",
                message: "An operation is running on this prospect — wait for it to finish or cancel it",
              },
            },
          };
        },
        (q) =>
          q === "high"
            ? slowSearch.promise
            : { json: { items: [loser, a, b].filter((p) => p.name.includes("Emporia")), nextCursor: null } },
      ),
    );
    const opened: number[] = [];
    const root = show(
      f.api,
      <ProspectDetailModal id={7} onClose={() => {}} onChanged={() => {}} onOpen={(id) => opened.push(id)} />,
    );
    (await button(root, "Merge into…")).click();
    const panel = await waitFor(() => root.querySelector<HTMLElement>("[aria-label='Merge into another prospect']"));
    // search 1 ("high") hangs; search 2 ("Emporia") answers; then search 1 answers late with a different list
    await type(input(panel, "Find the prospect to keep"), "high");
    (await button(panel, /^Find$/)).click();
    await waitFor(() => f.called("GET", "/api/v1/prospects").length === 1);
    await type(input(panel, "Find the prospect to keep"), "Emporia");
    (await button(panel, /^Find$/)).click();
    const list = await waitFor(() => panel.querySelector<HTMLElement>("[aria-label='Prospects to keep']"));
    expect(list.querySelectorAll("li")).toHaveLength(2);
    slowSearch.resolve({ json: { items: [a], nextCursor: null } });
    await tick(20);
    expect(panel.querySelectorAll("[aria-label='Prospects to keep'] li")).toHaveLength(2);
    // preview A hangs; preview B answers; A's late answer is ignored
    (await button(list, "Emporia High School")).click();
    await waitFor(() => byText(panel, "[role=status]", "Checking what would move"));
    (await button(list, "Emporia Middle School")).click();
    const preview = await waitFor(() => panel.querySelector<HTMLElement>("[aria-label='Merge preview']"));
    expect(text(preview)).toContain("will be merged into Emporia Middle School (#9)");
    slowPreview.resolve({ json: report({ keepId: 3 }) });
    await tick(20);
    expect(text(panel.querySelector("[aria-label='Merge preview']") as HTMLElement)).toContain(
      "will be merged into Emporia Middle School (#9)",
    );
    // spec-R170: a hostile value is shown as text
    expect(text(preview)).toContain("Name: keeps “Emporia Middle School”, drops “<img src=x onerror=alert(1)>”");
    expect(text(preview)).toContain("No empty field of Emporia Middle School is filled.");
    expect(root.querySelector("img")).toBeNull();
    // the merge is refused (busy): the error shows, the button is enabled again, nothing opens
    (await button(preview, /^Merge into Emporia Middle School$/)).click();
    await waitFor(() => byText(preview, "[role=alert]", "An operation is running on this prospect"));
    expect((await button(preview, /^Merge into Emporia Middle School$/)).disabled).toBe(false);
    expect(opened).toEqual([]);
    expect(f.called("POST", "/api/v1/prospects/9/merge").map((c) => c.body)).toEqual([
      { mergeId: 7, dryRun: true },
      { mergeId: 7, dryRun: false },
    ]);
    expect(f.called("POST", "/api/v1/prospects/3/merge").map((c) => c.body)).toEqual([{ mergeId: 7, dryRun: true }]);
    // a new search clears the preview, and a preview still in flight when it starts never appears
    slowPreview = deferred<{ json: unknown }>();
    (await button(list, "Emporia High School")).click();
    await waitFor(() => byText(panel, "[role=status]", "Checking what would move"));
    await type(input(panel, "Find the prospect to keep"), "Emporia");
    (await button(panel, /^Find$/)).click();
    await waitFor(() => !byText(panel, "[role=status]", "Checking what would move"));
    slowPreview.resolve({ json: report({ keepId: 3 }) });
    await tick(20);
    expect(panel.querySelector("[aria-label='Merge preview']")).toBeNull();
    expect(f.called("POST", "/api/v1/prospects/3/merge")).toHaveLength(2);
  });

  it("T-WEB-17 rows an MCP client wrote carry 'Added by an agent' (prospect, contact, draft, list row); app rows do not", async () => {
    const p = prospect({ id: 1, provenance: "manual", createdVia: "agent" });
    const d = detail(p, {
      contacts: [
        contact({ id: 10, name: "Agent Added", provenance: "manual", createdVia: "agent", verified: false }),
        contact({ id: 11, name: "Typed By You", provenance: "manual", createdVia: "app", isPrimary: false }),
        contact({ id: 12, name: "From Site", provenance: "website", createdVia: "app", isPrimary: false }),
      ],
      outreach: [
        draft({ id: 100, subject: "Agent draft", origin: "manual", createdVia: "agent" }),
        draft({ id: 101, subject: "App draft", createdVia: "app" }),
      ],
    });
    const f = fakeApi([["GET", "/api/v1/prospects/1", () => ({ json: d })]]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    const badges = await waitFor(() => root.querySelector<HTMLElement>(".badges"));
    expect(text(badges)).toContain("Added by an agent");
    expect(text(badges)).not.toContain("Added by you");
    expect(badges.querySelector(".badge-agent")?.getAttribute("title")).toContain("AI agent");
    const li = (name: string) => byText(root, ".contacts li", name) as HTMLElement;
    expect(text(li("Agent Added"))).toContain("Added by an agent");
    expect(text(li("Typed By You"))).toContain("Added by you");
    expect(text(li("Typed By You"))).not.toContain("agent");
    expect(text(li("From Site"))).toContain("From the website");
    expect(text(byText(root, "article.draft", "Agent draft") as HTMLElement)).toContain("Added by an agent");
    expect(text(byText(root, "article.draft", "App draft") as HTMLElement)).not.toContain("agent");
    // the list: the agent row instead of "Added by you"; a web-search row from an agent keeps its source badge too
    const list = show(
      f.api,
      <ProspectTable
        rows={[
          p,
          prospect({ id: 2, name: "Mine", provenance: "manual" }),
          prospect({ id: 3, name: "Found", createdVia: "agent" }),
        ]}
        onOpen={() => {}}
        caption="Prospects"
      />,
    );
    expect(text(byText(list, "tr", "Emporia High School") as HTMLElement)).toContain("Added by an agent");
    expect(text(byText(list, "tr", "Mine") as HTMLElement)).toContain("Added by you");
    expect(text(byText(list, "tr", "Mine") as HTMLElement)).not.toContain("agent");
    expect(text(byText(list, "tr", "Found") as HTMLElement)).toContain("Web searchAdded by an agent");
  });

  it("T-WEB-18 the plan and its confirmation list each destination (host, purpose, cap, what it receives)", async () => {
    const plan = (destinations: DiscoveryPlan["destinations"]): DiscoveryPlan => ({
      mode: "sources",
      locationQuery: "Emporia, KS",
      types: ["dental"],
      queries: [],
      estimate: {
        searchCalls: 0,
        onlineSourceCalls: 4,
        maxEnrichmentSearches: 0,
        maxFetches: 10,
        llmCalls: 0,
        total: 4,
      },
      needsConfirmation: destinations.length > 0,
      disclosure: null,
      coverage: [],
      sources: null,
      destinations,
    });
    let destinations: DiscoveryPlan["destinations"] = [
      {
        host: "npiregistry.cms.hhs.gov",
        egressClass: 3,
        purpose: "NPI Registry search",
        maxRequests: 4,
        sends: ["NPI taxonomy description", "city and state"],
      },
      {
        host: "prospect websites (hosts known at run time)",
        egressClass: 1,
        purpose: "homepage fetches for missing contact details",
        maxRequests: 1,
        sends: ["plain GET requests"],
      },
    ];
    const f = fakeApi([
      ["GET", "/api/v1/catalogue", () => ({ json: [] })],
      ["GET", "/api/v1/config", () => ({ json: configView() })],
      ["GET", "/api/v1/runs", () => ({ json: { items: [], nextCursor: null } })],
      ["POST", "/api/v1/discovery/plan", () => ({ json: plan(destinations) })],
    ]);
    const root = show(f.api, <DiscoverView openId={null} onOpen={() => {}} />);
    await type(await waitFor(() => input(root, "Location")), "Emporia, KS");
    (await button(root, "Review plan")).click();
    const panel = await waitFor(() => root.querySelector<HTMLElement>("[aria-label=Plan]"));
    await waitFor(() => byText(panel, "h3", "Where requests go"));
    const items = [...panel.querySelectorAll(".destinations li")].map((li) => text(li));
    expect(items).toEqual([
      "npiregistry.cms.hhs.gov — NPI Registry search; at most 4 requests. Receives: NPI taxonomy description; city and state",
      "prospect websites (hosts known at run time) — homepage fetches for missing contact details; at most 1 request. Receives: plain GET requests",
    ]);
    // the confirmation repeats them before anything runs
    (await button(panel, "Run discovery")).click();
    const dialog = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    expect(text(dialog)).toContain("Requests go to:");
    expect(text(dialog)).toContain("npiregistry.cms.hhs.gov — NPI Registry search; at most 4 requests.");
    (await button(dialog, "Cancel")).click();
    // a plan with no destination says so
    destinations = [];
    await type(input(root, "Location"), "Emporia");
    (await button(root, "Review plan")).click();
    await waitFor(() => byText(root, "[aria-label=Plan] p", "No request leaves this computer for this plan."));
    expect(root.querySelectorAll(".destinations li")).toHaveLength(0);
  });
});
