// @vitest-environment happy-dom
// PR #2 review fixes in the web UI (spec-M35 on a scripted API):
// - T-WEB-20 (P2-2) rows an MCP client edited last (`updatedVia: "agent"`) carry "Edited by an agent" next to the
//   "Added by an agent" badge — prospect (detail and list), contact, draft; app-edited and unedited rows do not;
// - T-WEB-21 (P2-1, D077) Settings → "AI agents (MCP)" shows the `mcp.importDirs` folders and saves one absolute path
//   per line through `PUT /api/v1/config`.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProspectDetailModal } from "../../web/src/views/prospect-detail.js";
import { ProspectTable } from "../../web/src/views/prospects.js";
import { SettingsView } from "../../web/src/views/settings.js";
import { configView, contact, detail, draft, prospect } from "./fixtures.js";
import { button, byText, fakeApi, field, mount, text, type, waitFor } from "./kit.js";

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

describe("PR #2 review fixes (web)", () => {
  it("T-WEB-20 'Edited by an agent' on a prospect, a contact and a draft an MCP client edited last; not on app-edited or unedited rows", async () => {
    const p = prospect({ id: 1, provenance: "manual", createdVia: "app", updatedVia: "agent" });
    const d = detail(p, {
      contacts: [
        contact({ id: 10, name: "Redirected", provenance: "manual", createdVia: "app", updatedVia: "agent" }),
        contact({ id: 11, name: "Edited By You", createdVia: "app", isPrimary: false, updatedVia: "app" }),
        contact({ id: 12, name: "Untouched", createdVia: "app", isPrimary: false }),
      ],
      outreach: [
        draft({ id: 100, subject: "Rewritten draft", origin: "manual", createdVia: "app", updatedVia: "agent" }),
        draft({ id: 101, subject: "My draft", createdVia: "app" }),
      ],
    });
    const f = fakeApi([["GET", "/api/v1/prospects/1", () => ({ json: d })]]);
    const root = show(f.api, <ProspectDetailModal id={1} onClose={() => {}} onChanged={() => {}} />);
    const badges = await waitFor(() => root.querySelector<HTMLElement>(".badges"));
    expect(text(badges)).toContain("Edited by an agent");
    expect(text(badges)).toContain("Added by you"); // the row itself was written in the app
    const li = (name: string) => byText(root, ".contacts li", name) as HTMLElement;
    expect(text(li("Redirected"))).toContain("Edited by an agent");
    expect(text(li("Edited By You"))).not.toContain("agent");
    expect(text(li("Untouched"))).not.toContain("agent");
    expect(text(byText(root, "article.draft", "Rewritten draft") as HTMLElement)).toContain("Edited by an agent");
    expect(text(byText(root, "article.draft", "My draft") as HTMLElement)).not.toContain("agent");
    const list = show(
      f.api,
      <ProspectTable
        rows={[p, prospect({ id: 2, name: "Mine", provenance: "manual", updatedVia: "app" })]}
        onOpen={() => {}}
        caption="Prospects"
      />,
    );
    expect(text(byText(list, "tr", "Emporia High School") as HTMLElement)).toContain("Edited by an agent");
    expect(text(byText(list, "tr", "Mine") as HTMLElement)).not.toContain("agent");
  });

  it("T-WEB-21 Settings → AI agents (MCP): the listed import folders, saved one absolute path per line", async () => {
    const view = configView({ mcp: { importDirs: ["/srv/lists"] } });
    const f = fakeApi([
      ["GET", "/api/v1/config", () => ({ json: view })],
      ["PUT", "/api/v1/config", (r) => ({ json: r.body })],
      ["GET", "/api/v1/usage", () => ({ json: [] })],
      ["GET", "/api/v1/health/providers", () => ({ json: [] })],
    ]);
    const root = show(f.api, <SettingsView />);
    await waitFor(() => byText(root, "h2", "AI provider"));
    const section = byText(root, "h2", "AI agents (MCP)")?.closest("section");
    expect(section, "the AI agents (MCP) settings section").toBeInstanceOf(HTMLElement);
    if (!(section instanceof HTMLElement)) throw new Error("no AI agents (MCP) section");
    const box = field<HTMLTextAreaElement>(section, /Folders an agent may import lists from/) as HTMLTextAreaElement;
    expect(box.value).toBe("/srv/lists");
    await type(box, "/srv/lists\n\n  /home/pat/prospects  \n");
    (await button(section, /Save agent import folders/)).click();
    await waitFor(() => f.called("PUT", "/api/v1/config").length > 0);
    const body = f.called("PUT", "/api/v1/config")[0]?.body as { mcp: { importDirs: string[] }; privacy: unknown };
    expect(body.mcp.importDirs).toEqual(["/srv/lists", "/home/pat/prospects"]);
    expect(body.privacy).toEqual(view.config.privacy); // the other sections are sent unchanged
  });
});
