// MS13 exit gate (CLI shell, spec-M33 over the app container spec-M32): T-CLI-01..05, T-CLI-07, T-CLI-08, T-LOC-09
// (CLI), T-LOC-01 (CLI form), T-DS-04 (CLI half), the secret-store startup path ("keychain unavailable", spec-R021) and
// the real LLM adapter's error paths (MS1). T-CLI-06 (CLI ↔ HTTP parity) needs the server and is gated at MS14 (recheck N3e).
// Every run is in-process against the real container in a temp data directory: in-memory keychain, one MockAgent for
// the fixed hosts (net connect disabled), a scripted LLM. Harness default (recheck N5): `--mode web` with Serper
// configured unless the row says otherwise — without a mode and with nothing imported, discover is `needs_coverage`.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keychainService } from "../../src/adapters/secrets/index.js";
import { createApp } from "../../src/app/container.js";
import { CliHarness } from "../testkit/cli.js";
import { BMF_KS_URL, serveDatasets } from "../testkit/dataset-fixtures.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { LlmRecorderServer, recorderLlmFactory } from "../testkit/llm-recorder-server.js";
import { BrokenKeyring } from "../testkit/memory-keyring.js";

const LOC = "Springfield, IL";
const SERPER = "https://google.serper.dev";
const LLM_KEY = "sk-ant-cli-test-0123456789abcdef";
const SEARCH_KEY = "serper-cli-test-0123456789abcdef";
const ORGS = [1, 2, 3, 4, 5].map((n) => ({ name: `Springfield Org ${n}`, host: `org${n}.example` }));
const ORG_RESULTS = {
  organic: ORGS.map((o, i) => ({
    title: `${o.name} - home`,
    link: `https://${o.host}/`,
    snippet: o.name,
    position: i + 1,
  })),
};
const llmItems = () =>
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

const live: CliHarness[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  for (const h of live.splice(0)) await h.dispose();
});

function harness(extra: ConstructorParameters<typeof CliHarness>[0] = {}): CliHarness {
  const h = new CliHarness(extra);
  live.push(h);
  return h;
}

/** Serper on its fixed origin through the harness MockAgent; `reply` is read per request. */
function serveSerper(h: CliHarness, reply: () => { status: number; body: unknown }) {
  const seen: { body: string; headers: unknown }[] = [];
  h.agent
    .get(SERPER)
    .intercept({ path: "/search", method: "POST" })
    .reply((opts) => {
      seen.push({ body: String(opts.body), headers: opts.headers });
      const r = reply();
      return {
        statusCode: r.status,
        data: JSON.stringify(r.body),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    })
    .persist();
  return seen;
}

async function configureWeb(h: CliHarness, o: { search?: boolean } = {}) {
  await h.ok(["secret", "set", "llm:anthropic"], { stdin: `${LLM_KEY}\n` });
  await h.ok(["config", "set", "llm.provider", '"anthropic"']);
  await h.ok(["config", "set", "llm.model", '"claude-test"']);
  await h.ok(["config", "set", "budgets.enrichmentLookups", "0"]);
  await h.ok(["profile", "set", "--kind", "a sign and banner shop", "--offering", "custom signs and banners"]);
  if (o.search ?? true) {
    await h.ok(["secret", "set", "search:serper"], { stdin: SEARCH_KEY });
    await h.ok(["config", "set", "search.provider", '"serper"']);
  }
}

/** Opens the app in-process with the harness seams (seeding / inspection between CLI runs). */
async function withApp<T>(
  h: CliHarness,
  fn: (app: Awaited<ReturnType<typeof createApp>>) => T | Promise<T>,
): Promise<T> {
  const app = await createApp({ dataDir: h.dir, access: "write", test: h.hooks });
  try {
    return await fn(app);
  } finally {
    await app.close();
  }
}

describe("MS13 CLI shell", () => {
  it("T-CLI-01 scripted discover --mode web --yes --json → JSON report, exit 0 (harness default per recheck N5)", async () => {
    const h = harness();
    serveSerper(h, () => ({ status: 200, body: ORG_RESULTS }));
    await configureWeb(h);
    h.llm.push(llmItems());
    const r = await h.ok(["discover", "--location", LOC, "--mode", "web", "--yes", "--json"]);
    const j = r.json<{
      operationId: string;
      report: { status: string };
      value: { runId: number; prospectIds: number[] };
    }>();
    expect(j.report.status).toBe("succeeded");
    expect(j.value.prospectIds).toHaveLength(5);
    const list = (await h.ok(["list", "--json"])).json<{ name: string; provenance: string }[]>();
    expect(list.map((p) => p.name).sort()).toEqual(ORGS.map((o) => o.name));
    expect(new Set(list.map((p) => p.provenance))).toEqual(new Set(["web_search"]));
  });

  it("T-CLI-01 / N5: without a mode and with nothing imported, discover is needs_coverage (exit 3, no run row)", async () => {
    const h = harness();
    const r = await h.run(["discover", "--location", LOC, "--yes", "--json"]);
    expect(r.code).toBe(3);
    expect(r.json<{ error: { kind: string } }>().error.kind).toBe("needs_coverage");
    expect((await h.ok(["runs", "--json"])).json()).toEqual([]);
  });

  it("T-CLI-02 exit codes: success 0, empty 0, operation failure 1, bad flag 2, config error 3 (lock busy 4: T-CLI-05)", async () => {
    const h = harness();
    let reply: { status: number; body: unknown } = { status: 200, body: ORG_RESULTS };
    serveSerper(h, () => reply);
    await configureWeb(h);
    h.llm.push(llmItems());
    expect((await h.run(["discover", "--location", LOC, "--mode", "web"])).code).toBe(0);
    reply = { status: 200, body: { organic: [] } };
    const empty = await h.run(["discover", "--location", "Elsewhere", "--mode", "web", "--json"]);
    expect(empty.code).toBe(0);
    expect(empty.json<{ report: { status: string } }>().report.status).toBe("empty");
    reply = { status: 500, body: { message: "upstream down" } };
    const failed = await h.run(["discover", "--location", "Third place", "--mode", "web", "--json"]);
    expect(failed.code).toBe(1);
    expect(failed.json<{ report: { status: string; error: { message: string } } }>().report.error.message).toContain(
      "Web search failed (serper)",
    );
    expect((await h.run(["list", "--bogus"])).code).toBe(2);
    expect((await h.run(["frobnicate"])).code).toBe(2);
    await h.ok(["config", "set", "search.provider", '"none"']);
    const cfg = await h.run(["discover", "--location", LOC, "--mode", "web"]);
    expect(cfg.code).toBe(3);
    expect(cfg.err).toContain("Web mode needs a search provider");
  });

  it("T-CLI-03 SIGINT during discover → cancelled, nothing saved, exit 130 within 2 s", async () => {
    const h = harness();
    serveSerper(h, () => ({ status: 200, body: ORG_RESULTS }));
    await configureWeb(h);
    h.llm.push(
      (req) =>
        new Promise((resolve) => {
          req.signal.addEventListener("abort", () =>
            resolve({ kind: "raw", raw: { stopReason: "aborted", text: "" } }),
          );
        }),
    );
    let sentAt = 0;
    const r = await h.run(["discover", "--location", LOC, "--mode", "web", "--json"], {
      interrupt: (sigint) => {
        const t = setInterval(() => {
          if (h.llm.calls > 0) {
            clearInterval(t);
            sentAt = Date.now();
            sigint();
          }
        }, 5);
      },
    });
    expect(r.code).toBe(130);
    expect(Date.now() - sentAt).toBeLessThan(2_000);
    expect(r.json<{ report: { status: string } }>().report.status).toBe("cancelled");
    expect((await h.ok(["list", "--json"])).json()).toEqual([]);
    const runs = (await h.ok(["runs", "--json"])).json<{ status: string }[]>();
    expect(runs.map((x) => x.status)).toEqual(["cancelled"]);
  });

  it("T-CLI-04 secrets via stdin only: stored without echo; --value is an unknown flag (exit 2)", async () => {
    const h = harness();
    const r = await h.ok(["secret", "set", "llm:anthropic"], { stdin: `${LLM_KEY}\n` });
    expect(r.out + r.err).not.toContain(LLM_KEY);
    expect(h.keyring.entries.get(`${keychainService(h.dir)}\nllm:anthropic`)).toBe(LLM_KEY);
    const bad = await h.run(["secret", "set", "llm:openai", "--value", "sk-should-not-work"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/Unknown option '--value'/);
    expect(h.keyring.entries.has(`${keychainService(h.dir)}\nllm:openai`)).toBe(false);
    const status = (await h.ok(["secret", "status", "--json"])).json<{
      secrets: Record<string, { present: boolean }>;
    }>();
    expect(status.secrets["llm:anthropic"]).toEqual({ present: true });
    expect(JSON.stringify(status)).not.toContain(LLM_KEY);
  });

  it("T-CLI-05 instance lock: a mutating command while another process holds it → exit 4 with the spec message", async () => {
    const h = harness();
    await h.ok(["types", "list"]);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    cleanup.push(() => child.kill());
    const pid = child.pid as number;
    writeFileSync(
      path.join(h.dir, "instance.lock"),
      JSON.stringify({ pid, startedAt: new Date().toISOString(), mode: "serve" }),
    );
    const r = await h.run(["note", "1", "hello"]);
    expect(r.code).toBe(4);
    expect(r.err).toContain(`customer-finder serve (pid ${pid}) holds the data directory — stop it or use the web app`);
    // read-only commands open the database read-only and do not need the lock (spec-R007)
    expect((await h.run(["list"])).code).toBe(0);
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    // a stale lock (dead pid) is taken over
    expect((await h.run(["config", "set", "budgets.concurrency", "2"])).code).toBe(0);
  });

  it("T-CLI-07 confirmations without --yes on a non-TTY are refused with 'use --yes'", async () => {
    const h = harness();
    const seen = serveSerper(h, () => ({ status: 200, body: ORG_RESULTS }));
    await configureWeb(h);
    const id = await withApp(h, (app) => {
      const p = app.pipeline.create({ name: "Trash Me" });
      app.trash.trash(p.id);
      return p.id;
    });
    const purge = await h.run(["trash", "purge", String(id)]);
    expect(purge.code).toBe(2);
    expect(purge.err).toContain("use --yes");
    expect((await h.ok(["list", "--trashed", "only", "--json"])).json()).toHaveLength(1);
    const backup = (await h.ok(["backup", "--json"])).json<{ path: string }>();
    const restore = await h.run(["backup", "restore", backup.path]);
    expect(restore.code).toBe(2);
    expect(restore.err).toContain("use --yes");
    await h.ok(["config", "set", "budgets.confirmAboveCalls", "0"]);
    const disc = await h.run(["discover", "--location", LOC, "--mode", "web"]);
    expect(disc.code).toBe(2);
    expect(disc.err).toContain("use --yes");
    expect(seen).toHaveLength(0);
    // a TTY answer of yes confirms; --yes confirms without asking
    expect((await h.run(["trash", "purge", String(id)], { tty: true, answer: true })).code).toBe(0);
    expect((await h.ok(["list", "--trashed", "only", "--json"])).json()).toHaveLength(0);
    expect((await h.run(["backup", "restore", backup.path, "--yes"])).code).toBe(0);
  });

  it("T-CLI-08 A01 commands against the container (real adapters over MockAgent fixtures)", async () => {
    const h = harness();
    serveDatasets(h.files);
    h.files.serve("https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf", {
      fixture: "osm/emporia-synthetic.osm.pbf",
      lastModified: "Sun, 04 Oct 2026 21:00:00 GMT",
    });
    const ccd = await h.ok(["datasets", "import", "nces_ccd", "--state", "KS", "--yes", "--json"]);
    expect(ccd.json<{ report: { status: string } }>().report.status).toBe("succeeded");
    const osm = await h.ok(["osm", "import", "north-america/us/kansas", "--yes", "--json"]);
    expect(osm.json<{ report: { status: string } }>().report.status).toBe("succeeded");
    expect((await h.ok(["osm", "regions", "--json"])).json<{ scope: { region: string } }[]>()[0]?.scope.region).toBe(
      "north-america/us/kansas",
    );
    const recs = (await h.ok(["records", "search", "--q", "valley", "--json"])).json<
      { name: string; sourceId: string }[]
    >();
    expect(recs.map((r) => r.name)).toContain("Closed Valley School");
    const before = (await h.ok(["list", "--json"])).json<unknown[]>().length;
    const csv = path.resolve(import.meta.dirname, "../fixtures/sources/csv/user-list-utf8-bom.csv");
    const dry = (await h.ok(["import", "csv", csv, "--dry-run", "--json"])).json<{
      preview: { rows: unknown[] };
      mapping: Record<string, string>;
    }>();
    expect(dry.preview.rows.length).toBeGreaterThan(0);
    expect(dry.mapping).toMatchObject({ name: "Organization", website: "Web", zip: "Postal" });
    expect((await h.ok(["list", "--json"])).json<unknown[]>()).toHaveLength(before);
    expect((await h.ok(["datasets", "runs", "--json"])).json<{ kind: string }[]>().map((r) => r.kind)).not.toContain(
      "csv",
    );
    await configureWeb(h, { search: false });
    const typesBefore = (await h.ok(["types", "list", "--json"])).json<unknown[]>().length;
    h.llm.push(
      FakeLlm.text(
        JSON.stringify({
          suggestions: [
            {
              type_id: "sign_buyers",
              label: "Sign buyer",
              plural_label: "Sign buyers",
              rationale: "They buy signs.",
              web_queries: ["sign buyers near me"],
              osm_tags: [],
            },
          ],
        }),
      ),
    );
    const sug = await h.ok(["types", "suggest", "--json"]);
    expect(
      sug.json<{ value: { suggestions: { type_id: string }[] } }>().value.suggestions.map((s) => s.type_id),
    ).toEqual(["sign_buyers"]);
    expect((await h.ok(["types", "list", "--json"])).json<unknown[]>()).toHaveLength(typesBefore);
    const ovp = await h.run(["sources", "overpass", "public"]);
    expect(ovp.code).toBe(3);
    expect(ovp.err).toContain("acknowledge the Overpass usage policy");
    expect((await h.ok(["sources", "overpass", "public", "--acknowledge-policy", "--json"])).json()).toMatchObject({
      id: "osm_overpass",
      optedIn: true,
    });
  });

  it("T-DS-04 (CLI half) a download above datasets.maxDownloadBytes without --yes is refused before any GET", async () => {
    const h = harness();
    serveDatasets(h.files, { bmf: { contentLength: 600_000_000 } });
    const r = await h.run(["datasets", "import", "irs_bmf", "--state", "KS"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("use --yes");
    expect(h.files.count("GET", BMF_KS_URL)).toBe(0);
  });

  it("T-LOC-09 (CLI) locate discloses the endpoint first and prints candidates with the OSM attribution; T-LOC-01 plan makes no geocoder request", async () => {
    const h = harness();
    let requests = 0;
    const fixture = readFileSync(
      path.resolve(import.meta.dirname, "../fixtures/sources/nominatim/emporia-ks.json"),
      "utf8",
    );
    h.agent
      .get("https://nominatim.openstreetmap.org")
      .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
      .reply(() => {
        requests++;
        return { statusCode: 200, data: fixture, responseOptions: { headers: { "content-type": "application/json" } } };
      })
      .persist();
    await h.ok(["plan", "--location", "Emporia, KS"]);
    expect(requests).toBe(0);
    const r = await h.ok(["locate", "Emporia"]);
    expect(requests).toBe(1);
    expect(r.err).toContain("https://nominatim.openstreetmap.org");
    expect(r.out).toContain("Emporia");
    expect(r.out).toContain("© OpenStreetMap contributors");
    const j = (await h.ok(["locate", "Emporia, Kansas", "--json"])).json<{ disclosure: string }>();
    expect(j.disclosure).toContain("https://nominatim.openstreetmap.org");
  });

  it("secret store startup path: no keychain → the app starts, status shows the opt-in text, secret set exits 3, file backend after explicit choice", async () => {
    const h = harness({ keyring: new BrokenKeyring() });
    expect((await h.run(["list"])).code).toBe(0);
    const st = (await h.ok(["secret", "status", "--json"])).json<{ active: string; error: string }>();
    expect(st.active).toBe("unavailable");
    expect(st.error).toContain("OS keychain unavailable — choose 'Store keys in a file'");
    const set = await h.run(["secret", "set", "llm:anthropic"], { stdin: LLM_KEY });
    expect(set.code).toBe(3);
    expect(set.err).toContain("OS keychain unavailable");
    expect(existsSync(path.join(h.dir, "secrets.json"))).toBe(false);
    expect((await h.run(["secret", "backend", "file"])).code).toBe(2);
    await h.ok(["secret", "backend", "file", "--yes"]);
    await h.ok(["secret", "set", "llm:anthropic"], { stdin: LLM_KEY });
    const file = path.join(h.dir, "secrets.json");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await h.ok(["secret", "status", "--json"])).json<{ active: string }>().active).toBe("file");
  });

  it("backend switch keychain → file moves the secrets and deletes them from the keychain (spec-R022)", async () => {
    const h = harness();
    await h.ok(["secret", "set", "search:serper"], { stdin: SEARCH_KEY });
    const r = (await h.ok(["secret", "backend", "file", "--yes", "--json"])).json<{ moved: string[] }>();
    expect(r.moved).toEqual(["search:serper"]);
    expect(h.keyring.entries.size).toBe(0);
    expect(JSON.parse(readFileSync(path.join(h.dir, "secrets.json"), "utf8")).secrets).toEqual({
      "search:serper": SEARCH_KEY,
    });
  });

  it("real LLM adapter, production factory (no test hook): a model unknown to pi-ai and an unsupported provider fail visibly before any request (C02)", async () => {
    const h = harness({ llmFactory: undefined });
    serveSerper(h, () => ({ status: 200, body: ORG_RESULTS }));
    await configureWeb(h); // llm.model "claude-test" is not in pi-ai 1.0.4's Anthropic catalogue
    const t = await h.run(["test", "llm", "--json"]);
    expect(t.code).toBe(3);
    expect(t.json<{ report: { error: { message: string } } }>().report.error.message).toBe(
      "AI provider not ready: the model is not known for this provider",
    );
    const d = await h.run(["discover", "--location", LOC, "--mode", "web", "--json"]);
    expect(d.code).toBe(3);
    expect(d.out + d.err).toContain("AI provider not ready: the model is not known for this provider");
    expect(d.out + d.err).not.toContain("No prospects found");
    await h.ok(["config", "set", "llm.provider", '"google"']);
    const g = await h.run(["test", "llm", "--json"]);
    expect(g.code).toBe(3);
    expect(g.json<{ report: { error: { message: string } } }>().report.error.message).toMatch(
      /^AI provider not ready: this provider cannot be used directly in this build/,
    );
  });

  it("real LLM adapter against the recorder: an invalid key is a visible provider error (exit 1), never 'no results'", async () => {
    const rec = await LlmRecorderServer.start();
    try {
      const h = harness({ llmFactory: recorderLlmFactory(rec) });
      serveSerper(h, () => ({ status: 200, body: ORG_RESULTS }));
      await configureWeb(h);
      await h.ok(["config", "set", "llm.model", '"claude-sonnet-4-5"']);
      rec.setDefault({ kind: "status", status: 401, body: { error: { message: `invalid x-api-key ${LLM_KEY}` } } });
      const t = await h.run(["test", "llm", "--json"]);
      expect(t.code).toBe(1);
      const msg = t.json<{ report: { error: { message: string } } }>().report.error.message;
      expect(msg).toMatch(/^AI provider error \(anthropic\): 401 /);
      expect(msg).not.toContain(LLM_KEY);
      const d = await h.run(["discover", "--location", LOC, "--mode", "web", "--yes", "--json"]);
      expect(d.code).toBe(1);
      expect(d.out + d.err).toMatch(/AI provider error \(anthropic\): 401/);
      expect(d.out + d.err).not.toContain("No prospects found");
      expect(d.out + d.err).not.toContain(LLM_KEY);
      expect(rec.requests.length).toBe(2);
      expect(rec.requests.every((r) => r.headers["x-api-key"] === LLM_KEY)).toBe(true);
    } finally {
      await rec.close();
    }
  });
});
