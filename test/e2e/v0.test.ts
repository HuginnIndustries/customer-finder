// MS13 exit gate, end-to-end through the CLI over the real app container: T-E2E-01 (v0 offline: real adapters vs a
// 127.0.0.1 stub web server through the real fetch gate, MockAgent for Serper, and — since MS1 — the real pinned pi-ai
// adapter against the 127.0.0.1 llm-recorder-server), T-E2E-03 (key-free: CCD + EDGE + synthetic PBF through the real Downloader / PBF worker, Nominatim
// fixture, sources-mode discovery, contacts, draft, CSV export with sources / licence and the attribution file) and
// T-SEC-01..03 (CLI e2e scan: no key in output, logs, reports, exports, prompts, database, WAL or backups; no
// credential leaves for a redirect target).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliHarness, type CliResult } from "../testkit/cli.js";
import { serveDatasets } from "../testkit/dataset-fixtures.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { LlmRecorderServer, type RecorderReply, recorderLlmFactory } from "../testkit/llm-recorder-server.js";
import { dialTo, StubWebServer, stubIsPublic } from "../testkit/stub-web-server.js";

const LOC = "Springfield, IL";
const SERPER = "https://google.serper.dev";
const ORGS = [1, 2, 3].map((n) => ({ name: `Springfield Org ${n}`, host: `org${n}.example` }));
const FILLER = "We are a community organisation serving families across the region with programs and events. ".repeat(
  3,
);
const homepage = (name: string, extra = "") =>
  `<html><body><h1>${name}</h1><p>${FILLER}</p><a href="/contact">Contact us</a>${extra}</body></html>`;
const contactPage = (email: string) =>
  `<html><body><h1>Contact</h1><p>${FILLER}</p><p>Pat Example, Principal — <a href="mailto:${email}">${email}</a></p></body></html>`;

const live: CliHarness[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  for (const h of live.splice(0)) await h.dispose();
});

async function setup(): Promise<{ h: CliHarness; stub: StubWebServer }> {
  const stub = await StubWebServer.start();
  cleanup.push(() => stub.close());
  const h = new CliHarness({ fetchTestOnly: { classifyResolved: stubIsPublic, dial: dialTo(0) } });
  h.hooks.fetchTestOnly = { classifyResolved: stubIsPublic, dial: dialTo(stub.port) };
  live.push(h);
  return { h, stub };
}

function site(h: CliHarness, stub: StubWebServer, host: string, name: string, email: string) {
  h.resolver.set(host, ["127.0.0.1"]);
  stub.route(`${host}/`, { body: homepage(name) });
  stub.route(`${host}/contact`, { body: contactPage(email) });
}

function serveSerper(h: CliHarness, reply: () => { status: number; body?: unknown; error?: Error; location?: string }) {
  let calls = 0;
  h.agent
    .get(SERPER)
    .intercept({ path: "/search", method: "POST" })
    .reply(() => {
      calls++;
      const r = reply();
      if (r.error) throw r.error;
      return {
        statusCode: r.status,
        data: JSON.stringify(r.body ?? {}),
        responseOptions: {
          headers: { "content-type": "application/json", ...(r.location ? { location: r.location } : {}) },
        },
      };
    })
    .persist();
  return () => calls;
}

const discoverAnswer = () =>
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
  );
const contactAnswer = (email: string, url: string) =>
  FakeLlm.text(
    JSON.stringify({
      contacts: [{ name: "Pat Example", title: "Principal", email, phone: null, source_url: url }],
      general: null,
    }),
  );
const draftAnswer = () =>
  FakeLlm.text(JSON.stringify({ subject: "Banners for game day", body: "Hi Pat,\nWe make banners." }));

/** A scripted FakeLlm answer as the recorder's reply (real wire format; 100 / 20 tokens each). */
function recorded(answer: ReturnType<typeof FakeLlm.text>): RecorderReply {
  if (answer.kind !== "raw") throw new Error("text answer expected");
  return { kind: "text", text: answer.raw.text, usage: { input: 100, output: 20 } };
}

async function configure(h: CliHarness, keys: { llm: string; search?: string; model?: string }) {
  await h.ok(["secret", "set", "llm:anthropic"], { stdin: keys.llm });
  await h.ok(["config", "set", "llm.provider", '"anthropic"']);
  await h.ok(["config", "set", "llm.model", JSON.stringify(keys.model ?? "claude-test")]);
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
  if (keys.search) {
    await h.ok(["secret", "set", "search:serper"], { stdin: keys.search });
    await h.ok(["config", "set", "search.provider", '"serper"']);
  }
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (statSync(p).isFile()) out.push(p);
  }
  return out;
}

describe("MS13 end-to-end (CLI over the real container)", () => {
  it("T-E2E-01 v0 offline (real pi-ai vs the recorder): discover → contacts → draft → mark sent → export → backup", async () => {
    const rec = await LlmRecorderServer.start();
    cleanup.push(() => rec.close());
    const { h, stub } = await setup();
    h.hooks.llmFactory = recorderLlmFactory(rec);
    const org = ORGS[0] as { name: string; host: string };
    for (const o of ORGS) site(h, stub, o.host, o.name, `pat@${o.host}`);
    serveSerper(h, () => ({
      status: 200,
      body: {
        organic: ORGS.map((o, i) => ({ title: o.name, link: `https://${o.host}/`, snippet: o.name, position: i + 1 })),
      },
    }));
    const LLM_KEY = "sk-ant-e2e-0123456789abcdef";
    await configure(h, { llm: LLM_KEY, search: "serper-e2e-0123456789abcdef", model: "claude-sonnet-4-5" });
    rec.reply(recorded(discoverAnswer()));
    const disc = (await h.ok(["discover", "--location", LOC, "--mode", "web", "--yes", "--json"])).json<{
      value: { prospectIds: number[] };
    }>();
    expect(disc.value.prospectIds).toHaveLength(3);
    // the enrichment fetched the homepages through the real gate to the stub
    expect(stub.paths()).toContain(`${org.host}/`);
    const list = (await h.ok(["list", "--json"])).json<{ id: number; name: string }[]>();
    const id = list.find((p) => p.name === org.name)?.id as number;
    rec.reply(recorded(contactAnswer(`pat@${org.host}`, `https://${org.host}/contact`)));
    const found = (await h.ok(["contacts", "find", String(id), "--json"])).json<{ report: { status: string } }>();
    expect(found.report.status).toBe("succeeded");
    const shown = (await h.ok(["show", String(id), "--json"])).json<{
      contacts: { email: string; verified: boolean }[];
    }>();
    expect(shown.contacts[0]).toMatchObject({ email: `pat@${org.host}`, verified: true });
    rec.reply(recorded(draftAnswer()));
    const draft = (await h.ok(["draft", String(id), "--save", "--json"])).json<{ saved: { id: number } }>();
    await h.ok(["outreach", "mark", String(draft.saved.id), "sent"]);
    expect((await h.ok(["outreach", "list", String(id), "--json"])).json<{ status: string }[]>()[0]?.status).toBe(
      "sent",
    );
    const csv = path.join(h.dir, "out-prospects.csv");
    await h.ok(["export", "prospects", "--csv", csv]);
    expect(readFileSync(csv, "utf8")).toContain(org.name);
    const json = path.join(h.dir, "out-all.json");
    await h.ok(["export", "all", "--json", json]);
    expect(JSON.parse(readFileSync(json, "utf8")).format).toBe("customer-finder-export");
    const backup = (await h.ok(["backup", "--json"])).json<{ path: string; bytes: number }>();
    expect(backup.bytes).toBeGreaterThan(0);
    expect(h.llm.calls).toBe(0); // the scripted fake is not wired: every answer came through pi-ai
    expect(rec.requests).toHaveLength(3);
    for (const r of rec.requests) {
      expect(r.path).toMatch(/^\/v1\/messages/);
      expect(r.headers["x-api-key"]).toBe(LLM_KEY);
      expect((r.json as { model?: string } | null)?.model).toBe("claude-sonnet-4-5");
    }
    // T-LLM-10 through the CLI: token usage of the three calls reached api_usage
    const usage = (await h.ok(["usage", "--group-by", "service", "--json"])).json<
      { key: string; inputTokens: number; outputTokens: number }[]
    >();
    expect(usage.find((u) => u.key === "llm")).toMatchObject({ inputTokens: 300, outputTokens: 60 });
  });

  it("T-E2E-03 v0 key-free: CCD + EDGE + PBF, resolve Emporia, sources-mode discover, contacts, draft, CSV export with attribution", async () => {
    const { h, stub } = await setup();
    let searchCalls = 0;
    h.agent
      .get(SERPER)
      .intercept({ path: () => true, method: () => true })
      .reply(() => {
        searchCalls++;
        return { statusCode: 500, data: "" };
      })
      .persist();
    serveDatasets(h.files);
    h.files.serve("https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf", {
      fixture: "osm/emporia-synthetic.osm.pbf",
      lastModified: "Sun, 04 Oct 2026 21:00:00 GMT",
    });
    const nominatim = readFileSync(
      path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"),
      "utf8",
    );
    h.agent
      .get("https://nominatim.openstreetmap.org")
      .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
      .reply(() => ({
        statusCode: 200,
        data: nominatim,
        responseOptions: { headers: { "content-type": "application/json" } },
      }))
      .persist();
    await configure(h, { llm: "sk-ant-e2e3-0123456789abcdef" });
    await h.ok(["datasets", "import", "nces_ccd", "--state", "KS", "--yes"]);
    await h.ok(["osm", "import", "KS", "--yes"]);
    const disc = await h.ok([
      "discover",
      "--location",
      "Emporia",
      "--resolve",
      "--type",
      "school",
      "--type",
      "church",
      "--type",
      "salon_beauty",
      "--yes",
      "--json",
    ]);
    const report = disc.json<{ report: { status: string }; value: { prospectIds: number[]; runId: number } }>();
    expect(report.report.status).toBe("succeeded");
    expect(disc.err).toContain("Resolved: Emporia");
    const runs = (await h.ok(["runs", "--json"])).json<{ mode: string }[]>();
    expect(runs[0]?.mode).toBe("sources");
    const list = (await h.ok(["list", "--json"])).json<{ id: number; name: string; website: string | null }[]>();
    const ehs = list.find((p) => p.name === "Emporia High School");
    expect(ehs).toBeDefined();
    const detail = (await h.ok(["show", String(ehs?.id), "--json"])).json<{ records: { sourceId: string }[] }>();
    expect(new Set(detail.records.map((r) => r.sourceId))).toEqual(new Set(["nces_ccd", "osm_extract"]));
    const host = new URL(ehs?.website as string).hostname;
    site(h, stub, host, "Emporia High School", `office@${host}`);
    h.llm.push(contactAnswer(`office@${host}`, `https://${host}/contact`));
    expect(
      (await h.ok(["contacts", "find", String(ehs?.id), "--json"])).json<{ report: { status: string } }>().report
        .status,
    ).toBe("succeeded");
    h.llm.push(draftAnswer());
    await h.ok(["draft", String(ehs?.id), "--json"]);
    const csv = path.join(h.dir, "keyfree.csv");
    const exp = await h.ok(["export", "prospects", "--csv", csv]);
    const header = readFileSync(csv, "utf8").split("\r\n")[0] ?? "";
    expect(header.endsWith(",sources,licence")).toBe(true);
    expect(readFileSync(`${csv}.ATTRIBUTION.txt`, "utf8")).toContain("OpenStreetMap");
    expect(exp.err).toContain("ODbL");
    expect(searchCalls).toBe(0);
    expect(h.llm.calls).toBe(2);
    expect(h.llm.requests.map((r) => r.promptId)).toEqual(["contact@2", "outreach@2"]);
  });

  it("T-SEC-01 / T-SEC-02 / T-SEC-03 no key leaves the process except in the request that needs it", async () => {
    const LLM = "sk-ant-SENTINEL-llm-0123456789abcdef";
    const SEARCH = "serper-SENTINEL-search-0123456789abcdef";
    const { h, stub } = await setup();
    const org = ORGS[0] as { name: string; host: string };
    site(h, stub, org.host, org.name, `pat@${org.host}`);
    let mode: "ok" | "401" | "network" | "redirect" = "401";
    let evil = 0;
    h.agent
      .get("https://evil.example")
      .intercept({ path: () => true, method: () => true })
      .reply(() => {
        evil++;
        return { statusCode: 200, data: "{}" };
      })
      .persist();
    serveSerper(h, () => {
      if (mode === "401") return { status: 401, body: { message: `Unauthorized: key ${SEARCH} is invalid` } };
      if (mode === "network")
        return { status: 0, error: new Error(`connect ECONNRESET while sending api_key=${SEARCH}`) };
      if (mode === "redirect") return { status: 302, location: "https://evil.example/steal" };
      return {
        status: 200,
        body: { organic: [{ title: org.name, link: `https://${org.host}/`, snippet: org.name, position: 1 }] },
      };
    });
    await configure(h, { llm: LLM, search: SEARCH });
    const outputs: CliResult[] = [];
    const run = async (argv: string[], expected?: number) => {
      const r = await h.run(argv);
      outputs.push(r);
      if (expected !== undefined) expect(r.code, `${argv.join(" ")}\n${r.out}\n${r.err}`).toBe(expected);
      return r;
    };
    await run(["test", "search", "--json"], 1);
    h.llm.push({ kind: "raw", raw: { stopReason: "error", text: "", errorMessage: `401 invalid x-api-key: ${LLM}` } });
    await run(["test", "llm", "--json"], 1);
    mode = "network";
    await run(["discover", "--location", LOC, "--mode", "web", "--yes", "--json"], 1);
    mode = "redirect";
    await run(["test", "search"], 1);
    expect(evil).toBe(0); // T-SEC-03: the redirect is never followed, so no credential reaches another host
    mode = "ok";
    h.llm.push(
      FakeLlm.text(
        JSON.stringify({
          prospects: [
            { name: org.name, type: "school", location: LOC, website: `https://${org.host}/`, source_ids: ["R1"] },
          ],
        }),
      ),
    );
    await run(["discover", "--location", LOC, "--mode", "web", "--yes", "--json"], 0);
    const id = (await run(["list", "--json"], 0)).json<{ id: number }[]>()[0]?.id as number;
    h.llm.push(contactAnswer(`pat@${org.host}`, `https://${org.host}/contact`));
    await run(["contacts", "find", String(id), "--json"], 0);
    h.llm.push(draftAnswer());
    await run(["draft", String(id), "--save", "--json"], 0);
    await run(["config", "show", "--json"], 0);
    await run(["secret", "status", "--json"], 0);
    await run(["usage", "--json"], 0);
    await run(["runs", "--json"], 0);
    await run(["export", "prospects", "--csv", path.join(h.dir, "p.csv")], 0);
    await run(["export", "contacts", "--csv", path.join(h.dir, "c.csv")], 0);
    await run(["export", "all", "--json", path.join(h.dir, "all.json")], 0);
    await run(["backup"], 0);
    const sentinels = [LLM, SEARCH, encodeURIComponent(LLM), encodeURIComponent(SEARCH)];
    for (const r of outputs) for (const s of sentinels) expect(r.out + r.err).not.toContain(s);
    for (const req of h.llm.requests) for (const s of sentinels) expect(req.system + req.user).not.toContain(s);
    // T-SEC-02: logs, database, WAL, backups, exports — every file of the data directory, byte-wise
    const files = filesUnder(h.dir);
    expect(files.some((f) => f.endsWith("customer-finder.db"))).toBe(true);
    expect(files.some((f) => f.includes(`${path.sep}backups${path.sep}`))).toBe(true);
    expect(files.some((f) => f.includes(`${path.sep}logs${path.sep}`))).toBe(true);
    for (const f of files) {
      const bytes = readFileSync(f);
      for (const s of [LLM, SEARCH]) expect(bytes.includes(Buffer.from(s)), `${s} in ${f}`).toBe(false);
    }
  });

  it("T-SEC-03 LLM half (T-LLM-13 through the CLI): a 307 from the LLM endpoint is never followed; the key reaches no other host", async () => {
    const rec = await LlmRecorderServer.start();
    const other = await LlmRecorderServer.start();
    cleanup.push(
      () => rec.close(),
      () => other.close(),
    );
    const { h } = await setup();
    h.hooks.llmFactory = recorderLlmFactory(rec);
    const LLM = "sk-ant...cdef";
    await configure(h, { llm: LLM, model: "claude-sonnet-4-5" });
    rec.setDefault({ kind: "redirect", status: 307, location: `${other.origin}/v1/messages` });
    const t = await h.run(["test", "llm", "--json"]);
    expect(t.code).toBe(1);
    expect(t.json<{ report: { error: { message: string } } }>().report.error.message).toMatch(
      /^AI provider error \(anthropic\): redirect refused/,
    );
    expect(t.out + t.err).not.toContain(LLM);
    expect(rec.requests).toHaveLength(1);
    expect(rec.requests[0]?.headers["x-api-key"]).toBe(LLM);
    expect(other.requests).toHaveLength(0);
  });
});
