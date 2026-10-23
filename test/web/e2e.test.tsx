// MS15 exit gate T-E2E-02 — v1 end-to-end offline: the BUILT web UI served by the real server (Vite build of web/
// into a temp web root; `/` under the spec-R155 CSP, assets same-origin, no inline script or style), then the UI
// (Preact views in happy-dom, every request through the browser-like fetch and the real port-H3 middleware) drives
// launch → session → discover (web mode: Serper via MockAgent, scripted LLM until MS1, homepages from a 127.0.0.1 stub
// through the real fetch gate) → find contacts → draft → save → mark sent → export CSV.

import { resolveObjectURL } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CSP } from "../../src/server/security.js";
import { Api } from "../../web/src/api.js";
import { App } from "../../web/src/app.js";
import { CliHarness } from "../testkit/cli.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { ServerHarness } from "../testkit/server.js";
import { dialTo, StubWebServer, stubIsPublic } from "../testkit/stub-web-server.js";
import { browserFetch } from "./browser-fetch.js";
import { installDom } from "./dom.js";
import { button, byText, choose, field, mount, text, type, waitFor } from "./kit.js";

const REPO = path.resolve(import.meta.dirname, "../..");
const LOC = "Springfield, IL";
const SERPER = "https://google.serper.dev";
const ORGS = [1, 2, 3].map((n) => ({ name: `Springfield Org ${n}`, host: `org${n}.example` }));
const FILLER = "We are a community organisation serving families across the region with programs and events. ".repeat(
  3,
);
const homepage = (name: string) =>
  `<html><body><h1>${name}</h1><p>${FILLER}</p><a href="/contact">Contact us</a></body></html>`;
const contactPage = (email: string) =>
  `<html><body><h1>Contact</h1><p>${FILLER}</p><p>Pat Example, Principal — <a href="mailto:${email}">${email}</a></p></body></html>`;

let webRoot = "";
beforeAll(async () => {
  webRoot = mkdtempSync(path.join(tmpdir(), "cf-web-"));
  const { build } = await import("vite");
  await build({
    configFile: path.join(REPO, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir: webRoot, emptyOutDir: true },
  });
}, 60_000);
afterAll(() => rmSync(webRoot, { recursive: true, force: true }));

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  vi.restoreAllMocks();
});

describe("MS15 end-to-end (built UI + real server)", () => {
  it("T-E2E-02 v1 offline: launch → session → discover → contacts → draft → export, all through the security middleware", async () => {
    const stub = await StubWebServer.start();
    cleanup.push(() => stub.close());
    const h = new CliHarness({ fetchTestOnly: { classifyResolved: stubIsPublic, dial: dialTo(stub.port) } });
    for (const o of ORGS) {
      h.resolver.set(o.host, ["127.0.0.1"]);
      stub.route(`${o.host}/`, { body: homepage(o.name) });
      stub.route(`${o.host}/contact`, { body: contactPage(`pat@${o.host}`) });
    }
    h.agent
      .get(SERPER)
      .intercept({ path: "/search", method: "POST" })
      .reply(() => ({
        statusCode: 200,
        data: JSON.stringify({
          organic: ORGS.map((o, i) => ({
            title: o.name,
            link: `https://${o.host}/`,
            snippet: o.name,
            position: i + 1,
          })),
        }),
        responseOptions: { headers: { "content-type": "application/json" } },
      }))
      .persist();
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
    await h.ok(["secret", "set", "search:serper"], { stdin: "serper-e2e-0123456789abcdef" });
    await h.ok(["config", "set", "search.provider", '"serper"']);
    const s = new ServerHarness(h);
    cleanup.push(() => s.dispose());
    s.app = await (await import("../../src/app/container.js")).createApp({
      dataDir: h.dir,
      access: "write",
      lockMode: "serve",
      test: h.hooks,
    });
    s.srv = await (await import("../../src/server/index.js")).startServer(s.app, { webRoot });

    // ---- launch, session cookie, the built UI under the CSP
    const browser = browserFetch(s.port);
    expect((await browser.fetch("/")).status).toBe(401);
    expect(await browser.launch(s.srv.launchUrl)).toBe(303);
    expect(browser.jar.cookie).toMatch(/^cf_session=/);
    const page = await browser.fetch("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(CSP);
    const html = await page.text();
    expect(html).toBe(readFileSync(path.join(webRoot, "index.html"), "utf8"));
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBe(1);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc="\/assets\/[^"]+\.js"/); // no inline script (script-src 'self')
      expect(body?.trim()).toBe("");
    }
    expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i); // no inline style / handlers (style-src 'self')
    expect(html).not.toMatch(/https?:\/\//); // no external origin (fonts, CDNs, analytics)
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1] as string);
    expect(assets.some((a) => a.endsWith(".js"))).toBe(true);
    expect(assets.some((a) => a.endsWith(".css"))).toBe(true);
    for (const a of assets) {
      const r = await browser.fetch(a);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(a.endsWith(".js") ? /^text\/javascript/ : /^text\/css/);
      const body = await r.text();
      expect(body).not.toMatch(
        /https?:\/\/(?!www\.openstreetmap\.org|127\.0\.0\.1|www\.w3\.org)[a-z0-9.-]+\.[a-z]{2,}\/[^"'\s]*\.(?:js|css|woff2?)/i,
      );
    }

    // ---- the UI drives the flow (Preact views in happy-dom, requests through the real middleware)
    const dom = installDom(`http://127.0.0.1:${s.port}/`);
    cleanup.push(() => dom.uninstall());
    location.hash = "#/discover";
    const api = new Api(browser.fetch, null);
    api.pollMs = 10;
    const m = mount(api, <App api={api} />);
    cleanup.push(() => m.unmount());
    const root = m.root;
    await waitFor(() => byText(root, "h1", "Discover"));
    await type(await waitFor(() => field<HTMLInputElement>(root, "Location")), LOC);
    await choose(field<HTMLSelectElement>(root, "Mode") as HTMLSelectElement, "web");
    h.llm.push(
      FakeLlm.text(
        JSON.stringify({
          prospects: ORGS.map((o, i) => ({
            name: o.name,
            type: "school",
            location: LOC,
            website: `https://${o.host}/`,
            source_ids: [`R${i + 1}`],
          })),
        }),
      ),
    );
    (await button(root, "Review plan")).click();
    await waitFor(() => byText(root, "h2", "Plan"));
    (await button(root, "Run discovery")).click();
    const confirm = await waitFor(
      () => document.querySelector<HTMLElement>("[role=dialog]") ?? byText(root, "h2", "Results"),
      10_000,
    );
    if (confirm.getAttribute("role") === "dialog") (await button(confirm, "Run discovery")).click();
    await waitFor(() => byText(root, "h2", "Results (3)"), 15_000);
    expect(stub.paths()).toContain("org1.example/");

    // open the first result → detail modal
    (await button(root, "Springfield Org 1")).click();
    const modal = await waitFor(() => document.querySelector<HTMLElement>("[role=dialog]"));
    await waitFor(() => byText(modal, "h2", "Springfield Org 1"));
    expect(byText<HTMLAnchorElement>(modal, "a", "https://org1.example/")?.getAttribute("rel")).toBe(
      "noopener noreferrer",
    );
    h.llm.push(
      FakeLlm.text(
        JSON.stringify({
          contacts: [
            {
              name: "Pat Example",
              title: "Principal",
              email: "pat@org1.example",
              phone: null,
              source_url: "https://org1.example/contact",
            },
          ],
          general: null,
        }),
      ),
    );
    (await button(modal, "Find contacts")).click();
    const contactItem = await waitFor(() => byText(modal, ".contacts > li", "Pat Example"), 15_000);
    expect(byText(contactItem, ".badge-verified", "Verified")).not.toBeNull();

    h.llm.push(FakeLlm.text(JSON.stringify({ subject: "Banners for game day", body: "Hi Pat,\nWe make banners." })));
    (await button(modal, "Write a draft")).click();
    const subject = await waitFor(() => {
      const el = field<HTMLInputElement>(modal, "Subject");
      return el && el.value === "Banners for game day" ? el : null;
    }, 10_000);
    expect(subject.value).toBe("Banners for game day");
    (await button(modal, "Save draft")).click();
    const card = await waitFor(() => byText(modal, "article.draft", "Banners for game day"));
    (await button(card, "Mark sent")).click();
    await waitFor(() => byText(modal, "article.draft .badge", "Sent"));
    (await button(modal, "Close")).click();

    // ---- export from Settings → Data: no OSM values → saved directly
    const saved: { name: string; url: string }[] = [];
    vi.spyOn(dom.window.HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, url: this.href });
    });
    location.hash = "#/settings";
    (await button(root, "Export prospects (CSV)")).click();
    await waitFor(() => saved.length === 1, 10_000);
    expect(saved[0]?.name).toBe("prospects.csv");
    const blob = resolveObjectURL(saved[0]?.url as string);
    const csv = await blob?.text();
    expect(csv).toContain("Springfield Org 1");
    expect(text(root)).not.toContain("ODbL database");

    // every request went through the middleware: no refusal; every state-changing one carried CSRF + Origin
    expect(browser.log.filter((l) => l.status >= 400).map((l) => `${l.method} ${l.path} ${l.status}`)).toEqual([
      "GET / 401",
    ]);
    const writes = browser.log.filter((l) => l.method !== "GET");
    expect(writes.map((l) => `${l.method} ${l.path.replace(/\d+/g, "N")}`)).toEqual(
      expect.arrayContaining([
        "POST /api/vN/discovery/plan",
        "POST /api/vN/discovery/runs",
        "POST /api/vN/prospects/N/find-contacts",
        "POST /api/vN/prospects/N/outreach/generate",
        "POST /api/vN/prospects/N/outreach",
        "POST /api/vN/outreach/N/status",
      ]),
    );
    expect(writes.every((l) => l.csrf && l.origin === `http://127.0.0.1:${s.port}`)).toBe(true);
    expect(browser.log.some((l) => /\/operations\/[^/]+\/events$/.test(l.path))).toBe(true);
    expect(h.llm.calls).toBe(3);
  }, 60_000);
});
