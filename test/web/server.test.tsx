// MS15 Web UI against the REAL local server (the app container in a temp dir behind the port-H3 middleware; the
// browser-like fetch of browser-fetch.tsx): T-WEB-11 (CSV wizard with the UTF-8-BOM fixture), T-WEB-12 (type
// suggestions review with FakeLlm), the real pi-ai adapter's error paths in the suggestions view (MS1). Node environment + happy-dom
// globals per test (dom.tsx): the server modules need Node module semantics.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Api } from "../../web/src/api.js";
import { CatalogueView } from "../../web/src/views/catalogue.js";
import { CsvWizard } from "../../web/src/views/csv-wizard.js";
import { CliHarness } from "../testkit/cli.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { LlmRecorderServer, recorderLlmFactory } from "../testkit/llm-recorder-server.js";
import { ServerHarness } from "../testkit/server.js";
import { browserFetch } from "./browser-fetch.js";
import { installDom } from "./dom.js";
import { button, byText, choose, field, mount, text, waitFor } from "./kit.js";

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
});
