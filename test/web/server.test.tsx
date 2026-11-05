// MS15 Web UI against the REAL local server (the app container in a temp dir behind the port-H3 middleware; the
// browser-like fetch of browser-fetch.tsx): T-WEB-11 (CSV wizard with the UTF-8-BOM fixture), T-WEB-12 (type
// suggestions review with FakeLlm), the real pi-ai adapter's error paths in the suggestions view (MS1), T-WEB-19 (A05:
// edit fields, note append and merge in the prospect detail against the real routes and services). Node environment +
// happy-dom globals per test (dom.tsx): the server modules need Node module semantics.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Api } from "../../web/src/api.js";
import { CatalogueView } from "../../web/src/views/catalogue.js";
import { CsvWizard } from "../../web/src/views/csv-wizard.js";
import { ProspectDetailModal } from "../../web/src/views/prospect-detail.js";
import { CliHarness } from "../testkit/cli.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { LlmRecorderServer, recorderLlmFactory } from "../testkit/llm-recorder-server.js";
import { ServerHarness } from "../testkit/server.js";
import { browserFetch } from "./browser-fetch.js";
import { installDom } from "./dom.js";
import { button, byText, choose, field, mount, text, type, waitFor } from "./kit.js";

const live: { dispose(): Promise<void> }[] = [];
const mounted: { unmount(): void }[] = [];
let dom: ReturnType<typeof installDom> | null = null;
beforeEach(() => {
  dom = installDom();
});
afterEach(async () => {
  for (const m of mounted.splice(0)) m.unmount();
  await dom?.uninstall();
  dom = null;
  for (const x of live.splice(0)) await x.dispose();
});

async function configureLlm(h: CliHarness): Promise<void> {
  await h.ok(["secret", "set", "llm:anthropic"], { stdin: "sk-ant...cdef" });
  await h.ok(["config", "set", "llm.provider", '"anthropic"']);
  await h.ok(["config", "set", "llm.model", '"claude-test"']);
  await h.ok([
    "profile",
    "set",
    "--kind",
    "a sign and banner shop",
    "--offering",
    "custom signs and banners",
    "--name",
    "Signs Co",
    "--email",
    "hello@signs.example",
  ]);
}

/** The real server + a logged-in browser session for the UI. */
async function realServer(
  h = new CliHarness(),
): Promise<{ s: ServerHarness; api: Api; browser: ReturnType<typeof browserFetch> }> {
  const s = new ServerHarness(h);
  live.push(s);
  await s.start();
  await s.login();
  const browser = browserFetch(s.port);
  expect(await browser.launch(s.srv.launchUrl)).toBe(303);
  const api = new Api(browser.fetch, null);
  api.pollMs = 10;
  return { s, api, browser };
}

const FIXTURE = path.resolve(import.meta.dirname, "../fixtures/sources/csv/user-list-utf8-bom.csv");

describe("MS15 web views on the real server", () => {
  it("T-WEB-11 CSV wizard: BOM fixture preview (5 rows), suggested mapping, duplicate review, formula cell as text", async () => {
    const { s, api, browser } = await realServer();
    const existing = (
      await s.api("POST", "/api/v1/prospects", {
        name: "Emporia High School",
        type: "school",
        website: "https://ehs.example/",
      })
    ).json<{ id: number }>();
    const m = mount(api, <CsvWizard />);
    mounted.push(m);
    const root = m.root;
    const input = await waitFor(() => field<HTMLInputElement>(root, /CSV, TSV or TXT file/));
    const file = new File([readFileSync(FIXTURE)], "user-list-utf8-bom.csv", { type: "text/csv" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    (await button(root, "Upload and preview")).click();
    const preview = await waitFor(() => byText(root, "table", "Preview (5 rows)"));
    expect(preview.querySelectorAll("tbody tr")).toHaveLength(5);
    expect([...preview.querySelectorAll("thead th")].map((th) => text(th))).toEqual([
      "Organization",
      "Web",
      "Phone",
      "City",
      "State",
      "Postal",
      "Contact",
      "Notes",
    ]);
    // the formula cell is text: no link, no evaluation
    expect(byText(preview, "td", '=HYPERLINK("https://evil.example","click")')).not.toBeNull();
    expect(preview.querySelector("a")).toBeNull();
    expect(text(root)).toContain("utf-8");
    // suggested mapping: Organization → name, Web → website, Postal → zip
    expect((field<HTMLSelectElement>(root, "Name (required)") as HTMLSelectElement).value).toBe("Organization");
    expect((field<HTMLSelectElement>(root, /^Website$/) as HTMLSelectElement).value).toBe("Web");
    expect((field<HTMLSelectElement>(root, /^ZIP$/) as HTMLSelectElement).value).toBe("Postal");
    await choose(field<HTMLSelectElement>(root, "Type for every row") as HTMLSelectElement, "school");
    // the dedupe review: row 1 matches the existing prospect by website
    (await button(root, "Check for duplicates")).click();
    const review = await waitFor(() => byText(root, "fieldset", "Possible duplicates (1)"));
    expect(text(review)).toContain(`Row 1: Emporia High School — same website as prospect #${existing.id}`);
    const merge = byText<HTMLLabelElement>(review, "label", "Merge")?.querySelector("input");
    expect(merge).toBeTruthy();
    merge?.click();
    (await button(root, /^Import$/)).click();
    const done = await waitFor(() => byText(root, "[role=status]", /^Imported/), 10_000);
    expect(text(done)).toContain("1 merged");
    expect(text(done)).toContain("1 duplicates in the file");
    expect(text(done)).toContain("1 rejected");
    const p = (await s.api("GET", `/api/v1/prospects/${existing.id}`)).json<{
      prospect: { mainPhone: string | null };
    }>();
    expect(p.prospect.mainPhone).toBeTruthy();
    // every state-changing request carried the CSRF token and the same Origin (the real middleware accepted them)
    const posts = browser.log.filter((l) => l.method !== "GET");
    expect(posts.map((l) => l.path)).toEqual([
      "/api/v1/imports/csv",
      expect.stringMatching(/^\/api\/v1\/imports\/csv\/[^/]+\/matches$/),
      expect.stringMatching(/^\/api\/v1\/imports\/csv\/[^/]+\/commit$/),
    ]);
    expect(posts.every((l) => l.csrf && l.origin === `http://127.0.0.1:${s.port}` && l.status < 300)).toBe(true);
  });

  it("T-WEB-12 type suggestions: 3 suggestions with Approve / Edit / Reject; nothing saved until Approve; AI-suggested marker", async () => {
    const h = new CliHarness();
    await configureLlm(h);
    const sug = (id: string, tag: string) => ({
      type_id: id,
      label: id.replace(/_/g, " "),
      rationale: "They buy signs.",
      web_queries: [`${id.replace(/_/g, " ")} near me`],
      osm_tags: [tag],
    });
    h.llm.push(
      FakeLlm.text(
        JSON.stringify({
          suggestions: [
            sug("sign_buyers", "craft=sign_maker"),
            sug("yoga_studios", "leisure=fitness_centre"),
            sug("bakeries", "shop=bakery"),
          ],
        }),
      ),
    );
    const { s, api } = await realServer(h);
    const typesBefore = (await s.api("GET", "/api/v1/catalogue")).json<unknown[]>().length;
    const m = mount(api, <CatalogueView />);
    mounted.push(m);
    const root = m.root;
    (await button(root, "Suggest types")).click();
    const list = await waitFor(() =>
      root.querySelectorAll(".suggestions > li").length === 3 ? root.querySelector(".suggestions") : null,
    );
    for (const li of list?.querySelectorAll(":scope > li") ?? []) {
      for (const b of ["Approve", "Edit", "Reject"]) expect(byText(li, "button", b)).not.toBeNull();
      expect(text(li)).toContain("AI-suggested");
    }
    // nothing saved yet
    expect((await s.api("GET", "/api/v1/catalogue")).json<unknown[]>()).toHaveLength(typesBefore);
    // reject the bakeries, edit the yoga label, approve both others
    (await button(byText(root, ".suggestions > li", "bakeries") as HTMLElement, "Reject")).click();
    await waitFor(() => root.querySelectorAll(".suggestions > li").length === 2);
    const yoga = byText(root, ".suggestions > li", "yoga studios") as HTMLElement;
    (await button(yoga, "Edit")).click();
    const label = await waitFor(() => field<HTMLInputElement>(yoga, /^Label$/));
    label.value = "Yoga studio";
    label.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    const plural = field<HTMLInputElement>(yoga, "Plural label") as HTMLInputElement;
    plural.value = "Yoga studios";
    plural.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    (await button(yoga, "Approve")).click();
    await waitFor(() => root.querySelectorAll(".suggestions > li").length === 1);
    (await button(byText(root, ".suggestions > li", "sign buyers") as HTMLElement, "Approve")).click();
    await waitFor(() => root.querySelectorAll(".suggestions > li").length === 0);
    const cat = (await s.api("GET", "/api/v1/catalogue")).json<{ id: string; label: string; origin: string }[]>();
    expect(cat.filter((t) => t.origin === "suggested").map((t) => [t.id, t.label])).toEqual(
      expect.arrayContaining([
        ["sign_buyers", "sign buyers"],
        ["yoga_studios", "Yoga studio"],
      ]),
    );
    expect(cat.some((t) => t.id === "bakeries")).toBe(false);
    // the catalogue list shows the approved types with the AI-suggested marker
    const row = await waitFor(() => byText(root, ".types > li", "Yoga studio"));
    expect(byText(row, ".badge", "AI-suggested")).not.toBeNull();
  });

  it("MS1: the suggestions view shows the real pi-ai adapter's provider error (recorder 401), never an empty answer", async () => {
    const rec = await LlmRecorderServer.start();
    live.push({ dispose: () => rec.close() });
    rec.setDefault({ kind: "status", status: 401, body: { error: { message: "invalid x-api-key" } } });
    const h = new CliHarness({ llmFactory: recorderLlmFactory(rec) });
    await configureLlm(h);
    await h.ok(["config", "set", "llm.model", '"claude-sonnet-4-5"']);
    const { api } = await realServer(h);
    const m = mount(api, <CatalogueView />);
    mounted.push(m);
    (await button(m.root, "Suggest types")).click();
    const err = await waitFor(() => byText(m.root, "[role=alert]", /AI provider error/i), 10_000);
    expect(text(err)).toMatch(/AI provider error \(anthropic\): 401/);
    expect(rec.requests).toHaveLength(1);
  });

  it("MS1: with the production LLM factory a model unknown to pi-ai is a visible 'not ready' error (no request)", async () => {
    // the real container's LLM factory (no test hook); "claude-test" is not in pi-ai's catalogue, so nothing is sent
    const h = new CliHarness({ llmFactory: undefined });
    await configureLlm(h);
    const { api } = await realServer(h);
    const m = mount(api, <CatalogueView />);
    mounted.push(m);
    (await button(m.root, "Suggest types")).click();
    const err = await waitFor(() => byText(m.root, "[role=alert]", /not ready/i), 10_000);
    expect(text(err)).toContain("AI provider not ready: the model is not known for this provider");
  });

  it("T-WEB-19 (A05) edit fields, append a note and merge on the real server: field errors, field_sources, the dry run first", async () => {
    const { s, api, browser } = await realServer();
    type Row = { id: number; notes: string | null; fieldSources: Record<string, string>; deletedAt: string | null };
    const create = async (body: Record<string, unknown>) =>
      (await s.api("POST", "/api/v1/prospects", body)).json<{ id: number }>().id;
    const keepId = await create({ name: "Emporia High School", type: "school", website: "https://ehs.example/" });
    const loseId = await create({ name: "Emporia HS", type: "school", notes: "Met at the fair." });
    expect((await s.api("POST", `/api/v1/prospects/${loseId}/contacts`, { name: "Pat Example" })).status).toBe(201);
    const opened: number[] = [];
    const m = mount(
      api,
      <ProspectDetailModal id={loseId} onClose={() => {}} onChanged={() => {}} onOpen={(id) => opened.push(id)} />,
    );
    mounted.push(m);
    const root = m.root;
    // edit: the real service's field error for mainEmail lands under the Email field, nothing is stored
    (await button(root, "Edit details")).click();
    const form = await waitFor(() => root.querySelector<HTMLElement>("form[aria-label='Edit details']"));
    const input = (label: string) => field<HTMLInputElement>(form, label) as HTMLInputElement;
    await type(input("Email"), "not an email");
    await type(input("Phone"), "620-555-0100");
    await type(input("Address"), "3302 W 18th Ave, Emporia, KS 66801");
    (await button(form, "Save details")).click();
    const err = await waitFor(() => form.querySelector<HTMLElement>(".field-error"));
    expect(err.closest(".field")?.querySelector("label")?.textContent).toBe("Email");
    const before = (await s.api("GET", `/api/v1/prospects/${loseId}`)).json<{ prospect: Row & { mainPhone: null } }>();
    expect(before.prospect.mainPhone).toBeNull();
    await type(input("Email"), "Office@EHS.example");
    (await button(form, "Save details")).click();
    await waitFor(() => byText(root, "[role=status]", "Saved"));
    const edited = (await s.api("GET", `/api/v1/prospects/${loseId}`)).json<{
      prospect: Row & { mainEmail: string; mainPhone: string; address: string };
    }>().prospect;
    expect(edited).toMatchObject({ mainPhone: "620-555-0100", address: "3302 W 18th Ave, Emporia, KS 66801" });
    expect(edited.mainEmail.toLowerCase()).toBe("office@ehs.example");
    expect(edited.fieldSources).toMatchObject({ main_email: "manual", main_phone: "manual", address: "manual" });
    // append: the server joins with a blank line
    (await button(root, "Append a note")).click();
    await type(await waitFor(() => field<HTMLTextAreaElement>(root, "Note to append")), "Wants a quote.");
    (await button(root, "Append note")).click();
    await waitFor(() => byText(root, "[role=status]", "Note added"));
    const noted = (await s.api("GET", `/api/v1/prospects/${loseId}`)).json<{ prospect: Row }>().prospect;
    expect(noted.notes).toBe("Met at the fair.\n\nWants a quote.");
    // merge into the keeper: the dry run's report is shown, nothing changes until the confirmation
    (await button(root, "Merge into…")).click();
    const panel = await waitFor(() => root.querySelector<HTMLElement>("[aria-label='Merge into another prospect']"));
    await type(await waitFor(() => field<HTMLInputElement>(panel, "Find the prospect to keep")), "Emporia");
    (await button(panel, /^Find$/)).click();
    const list = await waitFor(() => panel.querySelector<HTMLElement>("[aria-label='Prospects to keep']"));
    expect([...list.querySelectorAll("button")].map((b) => text(b))).toEqual(["Emporia High School"]);
    (await button(list, "Emporia High School")).click();
    const preview = await waitFor(() => panel.querySelector<HTMLElement>("[aria-label='Merge preview']"));
    expect(text(preview)).toContain("Contacts moved: 1");
    expect(text(preview)).toContain("Filled in on Emporia High School: Email, Phone, Address");
    expect(text(preview)).toContain("Name: keeps “Emporia High School”, drops “Emporia HS”");
    expect(text(preview)).toContain("restoring it does not undo the merge");
    expect((await s.api("GET", `/api/v1/prospects/${loseId}`)).status).toBe(200); // still active
    (await button(preview, /^Merge into Emporia High School$/)).click();
    await waitFor(() => opened.length === 1);
    expect(opened).toEqual([keepId]);
    const kept = (await s.api("GET", `/api/v1/prospects/${keepId}`)).json<{
      prospect: Row & { mainPhone: string };
      contacts: { name: string }[];
    }>();
    expect(kept.contacts.map((c) => c.name)).toEqual(["Pat Example"]);
    expect(kept.prospect.mainPhone).toBe("620-555-0100");
    const loser = (await s.api("GET", `/api/v1/prospects/${loseId}?trashed=include`)).json<{ prospect: Row }>();
    expect(loser.prospect.deletedAt).not.toBeNull();
    // every state-changing request went through the real CSRF / Origin middleware
    const posts = browser.log.filter((l) => l.method !== "GET");
    expect(posts.map((l) => `${l.method} ${l.path} ${l.status}`)).toEqual([
      `PATCH /api/v1/prospects/${loseId} 422`,
      `PATCH /api/v1/prospects/${loseId} 200`,
      `POST /api/v1/prospects/${loseId}/notes/append 200`,
      `POST /api/v1/prospects/${keepId}/merge 200`,
      `POST /api/v1/prospects/${keepId}/merge 200`,
    ]);
    expect(posts.every((l) => l.csrf && l.origin === `http://127.0.0.1:${s.port}`)).toBe(true);
  });
});
