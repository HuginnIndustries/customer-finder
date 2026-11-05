// A06 MS22c — the MCP router (§2, §5; D064, D067, D069): an in-process MCP shell (the SDK client over an in-memory
// pair, test/testkit/mcp.ts) and a real `serve` in-process on the same data directory (test/testkit/serve.ts: the
// container with lock mode `serve`, the HTTP server with the agent route on 127.0.0.1:0, `server.json` with the agent
// block). Evidence that a call ran in serve: serve's `agent.call` log lines, its OperationManager, its App and its
// web API; evidence that it did not: no log line, no router forward, the MCP write slot never opened.
// T-RTE-01 (every write tool and every egress tool runs in serve; reads make no route request), T-RTE-02 (no serve: no
// route request, A05 behaviour), T-RTE-05 (routed egress: consent before anything is sent, drift recomputed in serve,
// waitMs → handle → operation_get, operation_cancel forwarded, cancelling the starting call cancels in serve, progress
// relayed, the oversized-download follow-up round in both modes), T-RTE-06 (serve stopped between calls → local;
// stale server.json → local; serve gone between the decision and the call → one local retry; busy → look again →
// forward; a remote handle after serve stopped → not_found), T-RTE-07 (an agent block of another protocol, or serve
// answering for another app version → config_error naming both, nothing runs), T-RTE-08 (two MCP shells share serve's
// per-token destructive cap; each keeps its own). No public network: every answer comes from the harness MockAgent.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { READ_TOOLS } from "../../src/agent/read-tools.js";
import { AGENT_RPC, SERVER_STOPPED_MESSAGE } from "../../src/agent/rpc.js";
import { WRITE_TOOLS } from "../../src/agent/write-tools.js";
import { writeServerInfo } from "../../src/app/server-info.js";
import type { EgressMode } from "../../src/domain/model/index.js";
import { DESTRUCTIVE_LIMIT, DESTRUCTIVE_MESSAGE } from "../../src/mcp/limits.js";
import type { McpShell } from "../../src/mcp/shell.js";
import { PLAN_TOKEN_PATTERN } from "../../src/mcp/tokens.js";
import {
  type ElicitHandler,
  everyWriteCall,
  McpHarness,
  NOMINATIM_FIXTURE,
  NOMINATIM_ORIGIN,
  runWriteSequence,
  type SeededPipeline,
  seedPipeline,
  stubNominatim,
  writeCsvList,
} from "../testkit/mcp.js";
import { MockFileHost } from "../testkit/mock-file-host.js";
import { type InProcessServe, logEvents, startServe } from "../testkit/serve.js";

type Item = Record<string, unknown>;

const live: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

const GEOCODE = { action: "geocode", text: "Emporia, KS" };
const accept: ElicitHandler = () => ({ action: "accept", content: {} });
const RESOLVED = {
  osm_type: "relation",
  osm_id: 123,
  display_name: "Emporia, Lyon County, Kansas, United States",
  lat: 38.4,
  lon: -96.18,
  short_name: "Emporia, Kansas, US",
  boundingbox: [38.36, 38.45, -96.25, -96.13],
  state_code: "KS",
};

function harness(extra: ConstructorParameters<typeof McpHarness>[0] = {}): McpHarness {
  const h = new McpHarness(extra);
  live.push(() => h.dispose());
  return h;
}

async function serveOn(h: McpHarness, opts: Parameters<typeof startServe>[2] = {}): Promise<InProcessServe> {
  const s = await startServe(h.dir, h.hooks, opts);
  live.push(() => s.close());
  return s;
}

interface Routed {
  h: McpHarness;
  ids: SeededPipeline;
  s: InProcessServe;
  shell: McpShell;
}

/** A seeded data directory, serve running on it, and an MCP shell connected. */
async function routed(
  o: {
    egress?: EgressMode;
    elicit?: ElicitHandler;
    seed?: (app: Parameters<typeof seedPipeline>[0]) => void | Promise<void>;
  } = {},
): Promise<Routed> {
  const h = harness();
  const ids = await h.seed(async (app) => {
    const s = await seedPipeline(app);
    await o.seed?.(app);
    return s;
  });
  const s = await serveOn(h);
  await h.connect({ egress: o.egress ?? "ask", ...(o.elicit ? { elicit: o.elicit } : {}) });
  const shell = h.handle?.shell as McpShell;
  return { h, ids, s, shell };
}

/** A Nominatim on the harness spy that answers after `delayMs` (a slow operation in serve). */
function slowNominatim(h: McpHarness, delayMs: number): void {
  h.agent
    .get(NOMINATIM_ORIGIN)
    .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
    .reply(200, NOMINATIM_FIXTURE, { headers: { "content-type": "application/json" } })
    .delay(delayMs)
    .persist();
}

const nominatimHits = (h: McpHarness) => h.agent.attempts.filter((a) => a.includes("/search?"));

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

/** A live process of someone else, written into `instance.lock` as the holder. */
async function foreignHolder(dir: string, mode: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  live.push(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  writeFileSync(
    path.join(dir, "instance.lock"),
    JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString(), mode }),
  );
  return child;
}

const lockOf = (dir: string) =>
  existsSync(path.join(dir, "instance.lock"))
    ? (JSON.parse(readFileSync(path.join(dir, "instance.lock"), "utf8")) as { pid: number; mode: string })
    : null;

describe("A06 MS22c T-RTE-01 serve running: writes and egress run in serve, reads stay local", () => {
  it("every write tool runs in serve (rows created_via agent, visible in serve's web API); the MCP write slot never opens", async () => {
    const { h, ids, s, shell } = await routed();
    const done = await runWriteSequence(everyWriteCall(ids, writeCsvList(h.base, 3)), (n, a) => h.call(n, a));
    for (const { name, r } of done) expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(false);
    // exactly this sequence ran in serve, every one of the 19 write tools, nothing locally
    expect(s.agentCalls()).toEqual(done.map((d) => d.name));
    expect(new Set(s.agentCalls())).toEqual(new Set(WRITE_TOOLS.map((t) => t.name)));
    expect(shell.router.forwarded).toEqual(done.map((d) => d.name));
    expect(shell.slot.opens).toBe(0);
    expect(lockOf(h.dir)).toMatchObject({ pid: process.pid, mode: "serve" });
    // the rows serve wrote are the agent's, through serve's own web API
    const created = done.find((d) => d.name === "prospects_create")?.r.data as {
      results: { value: { prospect: { id: number } } }[];
    };
    const id = created.results[0]?.value.prospect.id as number;
    const p = (await s.web(`/api/v1/prospects/${id}`)).json<{ prospect: Item }>();
    expect(p.prospect).toMatchObject({ name: "Agent Prospect", createdVia: "agent" });
    const manual = (await s.web(`/api/v1/prospects/${ids.manual}`)).json<{
      prospect: Item;
      contacts: Item[];
      outreach: Item[];
    }>();
    expect(manual.contacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Sam Agent", createdVia: "agent" })]),
    );
    expect(manual.outreach).toEqual(
      expect.arrayContaining([expect.objectContaining({ body: "An agent's draft", createdVia: "agent" })]),
    );
    expect(String(manual.prospect.notes)).toContain("agent note");
    // the CSV import ran as serve's operation (the web app sees it), the export landed in the data dir
    const csv = done.find((d) => d.name === "csv_import" && d.args.dryRun === false)?.r.data as {
      operation: { operationId: string };
    };
    expect(s.app.ops.get(csv.operation.operationId)).not.toBeNull();
    expect(shell.operations.remote(csv.operation.operationId)).toMatchObject({ kind: "csv_import" });
    expect(existsSync(path.join(h.dir, "exports", "everything.csv"))).toBe(true);
  });

  it("every read tool stays local: no route request while serve runs", async () => {
    const { h, ids, s, shell } = await routed();
    const reads: [string, Item][] = [
      ["app_status", {}],
      ["profile_get", {}],
      ["prospects_list", {}],
      ["prospects_get", { ids: [ids.manual] }],
      ["records_search", { q: "church" }],
      ["types_list", {}],
      ["sources_list", {}],
      ["coverage", { location: "Emporia, KS" }],
      ["usage_summary", {}],
      ["runs_list", {}],
      ["plan", GEOCODE],
      ["outreach_brief", { prospectId: ids.manual }],
      ["operation_get", { operationId: "op_unknown", waitMs: 0 }],
    ];
    expect(new Set(reads.map((r) => r[0]))).toEqual(new Set(READ_TOOLS.map((t) => t.name)));
    for (const [name, args] of reads) {
      const r = await h.call(name, args);
      if (name !== "operation_get") expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 200)}`).toBe(false);
    }
    expect((await h.ok("app_status")).data.lock).toEqual({ held: true, pid: process.pid, mode: "serve" });
    expect(s.agentCalls()).toEqual([]);
    expect(shell.router.forwarded).toEqual([]);
    expect(shell.slot.opens).toBe(0);
  });

  it("every egress tool runs in serve: its operation lives in serve's OperationManager (allow mode)", async () => {
    const { h, ids, s, shell } = await routed({
      egress: "allow",
      seed: async (app) => {
        app.settings.update((c) => {
          c.llm.provider = "anthropic";
          c.llm.model = "claude-test";
          c.search.provider = "serper";
          c.budgets.enrichmentLookups = 0; // a zero-destination (local) discover
        });
        await app.settings.setSecret("llm:anthropic", "sk-ant-route-test-0000000000");
      },
    });
    stubNominatim(h.agent);
    const plans: [string, Item][] = [
      ["geocode", GEOCODE],
      ["discover", { action: "discover", location: "Emporia", resolved: RESOLVED, types: ["school"] }],
      ["contacts_find", { action: "contacts_find", prospectId: ids.manual }],
      ["datasets_import", { action: "datasets_import", source: "nces_ccd", states: ["KS"] }],
      ["osm_import", { action: "osm_import", region: "north-america/us/kansas" }],
    ];
    for (const [tool, plan] of plans) {
      const r = await h.call(tool, { planToken: await h.planToken(plan), waitMs: 30_000 });
      const opId = (r.isError ? r.error.operationId : r.data.operationId) as string;
      expect(opId, `${tool}: ${JSON.stringify(r.sc).slice(0, 300)}`).toEqual(expect.any(String));
      expect(s.app.ops.get(opId), tool).not.toBeNull();
      expect(shell.operations.remote(opId), tool).toMatchObject({ operationId: opId });
      expect(shell.operations.get(opId), tool).toBeNull();
    }
    expect(s.agentCalls()).toEqual(plans.map((p) => p[0]));
    expect(shell.slot.opens).toBe(0);
    expect(nominatimHits(h)).toHaveLength(1);
  });
});

describe("A06 MS22c T-RTE-02 serve not running: no route request, A05 behaviour", () => {
  it("writes take the local write slot; a stale server.json (dead pid, no lock) changes nothing", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    await h.connect();
    const shell = h.handle?.shell as McpShell;
    await h.ok("notes_append", { items: [{ id: ids.manual, text: "local 1" }] });
    expect(shell.slot.opens).toBe(1);
    writeServerInfo(path.join(h.dir, "server.json"), {
      pid: 2_147_483_000,
      port: await closedPort(),
      launchUrl: "http://127.0.0.1:1/launch?token=old",
      startedAt: "x",
      agent: { token: "S".repeat(43), rpc: AGENT_RPC, version: shell.version },
    });
    await h.ok("notes_append", { items: [{ id: ids.manual, text: "local 2" }] });
    expect(shell.slot.opens).toBe(2);
    expect(shell.router.forwarded).toEqual([]);
    expect(lockOf(h.dir)).toBeNull();
  });

  it("a serve holder whose server.json names another pid (or has no agent block) is not routed: operation_busy as in A05", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    await h.connect();
    const shell = h.handle?.shell as McpShell;
    const holder = await foreignHolder(h.dir, "serve");
    const port = await closedPort();
    for (const info of [
      { pid: 2_147_483_000, agent: { token: "S".repeat(43), rpc: AGENT_RPC, version: shell.version } },
      { pid: holder.pid as number },
    ]) {
      writeServerInfo(path.join(h.dir, "server.json"), { port, launchUrl: "", startedAt: "", ...info });
      const r = await h.call("notes_append", { items: [{ id: ids.manual, text: "x" }] });
      expect(r.error).toMatchObject({ kind: "operation_busy", details: { pid: holder.pid, mode: "serve" } });
    }
    expect(shell.router.forwarded).toEqual([]);
  });
});

describe("A06 MS22c T-RTE-05 routed egress", () => {
  it("ask: the human is asked before anything is sent; the accepted plan runs once, in serve; the token is spent", async () => {
    const atAsk: number[] = [];
    let h0: McpHarness | null = null;
    const { h, s, shell } = await routed({
      elicit: () => {
        atAsk.push(nominatimHits(h0 as McpHarness).length);
        return { action: "accept", content: {} };
      },
    });
    h0 = h;
    const seen = stubNominatim(h.agent);
    const token = await h.planToken(GEOCODE);
    const r = await h.call("geocode", { planToken: token, waitMs: 30_000 });
    expect(r.isError, JSON.stringify(r.sc).slice(0, 300)).toBe(false);
    expect(r.data).toMatchObject({ kind: "geocode", status: "succeeded" });
    expect((r.sc.attribution as Item[]).map((a) => a.source)).toEqual(["nominatim"]);
    expect(h.elicitations).toHaveLength(1);
    expect(String(h.elicitations[0]?.message)).toContain('the location text "Emporia, KS"');
    expect(atAsk).toEqual([0]);
    expect(seen).toEqual(["Emporia, KS"]);
    expect(s.agentCalls()).toEqual(["geocode"]);
    expect(s.app.ops.get(r.data.operationId as string)).not.toBeNull();
    // single use: the token was taken in this process
    expect((await h.call("geocode", { planToken: token })).error).toMatchObject({ kind: "not_found" });
    expect(shell.slot.opens).toBe(0);
  });

  it("ask: declined → nothing forwarded, nothing sent", async () => {
    const { h, s } = await routed({ elicit: () => ({ action: "decline" }) });
    stubNominatim(h.agent);
    const r = await h.call("geocode", { planToken: await h.planToken(GEOCODE) });
    expect(r.error).toMatchObject({ kind: "cancelled", exitCode: 130, message: "Declined — nothing was sent" });
    expect(s.agentCalls()).toEqual([]);
    expect(nominatimHits(h)).toEqual([]);
  });

  it("drift is recomputed in serve: a config change after the plan (allow) or after the human accepted (ask) → conflict, nothing sent", async () => {
    // allow: the MCP side checks only the token; serve finds the new endpoint
    const a = await routed({ egress: "allow" });
    stubNominatim(a.h.agent);
    const t = await a.h.planToken(GEOCODE);
    a.s.app.settings.update((c) => {
      c.location.nominatimEndpoint = "https://nominatim.other.example";
    });
    const r = await a.h.call("geocode", { planToken: t });
    expect(r.error).toMatchObject({
      kind: "conflict",
      message: expect.stringMatching(/^The plan changed — plan again/),
    });
    expect(r.error.message).toMatch(/Nothing was sent\.$/);
    expect(a.s.agentCalls()).toEqual(["geocode"]);
    expect(logEvents(a.h.dir, "agent.call").at(-1)).toMatchObject({ tool: "geocode", ok: false, kind: "conflict" });
    expect(a.h.agent.attempts).toEqual([]);
    // the drift spent the token (as locally)
    expect((await a.h.call("geocode", { planToken: t })).error).toMatchObject({ kind: "not_found" });
    // ask: the plan passed the local check before the question; serve's config changed while the human was asked
    let b0: Routed | null = null;
    const b = await routed({
      elicit: () => {
        b0?.s.app.settings.update((c) => {
          c.network.contact = "changed@shop.example";
        });
        return { action: "accept", content: {} };
      },
    });
    b0 = b;
    stubNominatim(b.h.agent);
    const rb = await b.h.call("geocode", { planToken: await b.h.planToken(GEOCODE) });
    expect(rb.error).toMatchObject({ kind: "conflict" });
    expect(String(rb.error.message)).toContain("network.contact changed");
    expect(b.h.elicitations).toHaveLength(1);
    expect(b.h.agent.attempts).toEqual([]);
  });

  it("serve refused before using the plan (the prospect is gone there) → the token stays valid, as for a local call", async () => {
    const { h, ids, s } = await routed({ egress: "allow" });
    const token = await h.planToken({ action: "contacts_find", prospectId: ids.manual });
    s.app.trash.trash(ids.manual);
    s.app.trash.purge(ids.manual, { confirm: true });
    const r = await h.call("contacts_find", { planToken: token });
    expect(r.error).toMatchObject({ kind: "not_found" });
    expect(s.agentCalls()).toEqual(["contacts_find"]);
    expect(s.app.ops.list()).toEqual([]);
    // planSpent: false → the token was put back (single use is about executions, and none started)
    expect(h.handle?.shell.planTokens.peek(token, "contacts_find").token).toBe(token);
  });

  it("waitMs past → a running handle; operation_get (forwarded) finishes it; progress relayed from the response", async () => {
    const { h, s, shell } = await routed({ egress: "allow" });
    slowNominatim(h, 800);
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    expect(started.data).toMatchObject({ kind: "geocode", status: "running" });
    const id = started.data.operationId as string;
    expect(shell.operations.remote(id)).toMatchObject({ kind: "geocode" });
    const seen: { message?: string }[] = [];
    const done = await h.call("operation_get", { operationId: id, waitMs: 20_000 }, h.client, {
      onprogress: (p) => seen.push(p),
    });
    expect(done.isError, JSON.stringify(done.sc).slice(0, 300)).toBe(false);
    expect(done.data).toMatchObject({ operationId: id, status: "succeeded" });
    expect((done.sc.attribution as Item[]).map((a) => a.source)).toEqual(["nominatim"]);
    expect(seen.some((p) => p.message === "done")).toBe(true);
    expect(s.agentCalls()).toEqual(["geocode", "operation_get"]);
  });

  it("operation_cancel of a routed operation is forwarded; cancelling the starting call cancels the operation in serve", async () => {
    const { h, s, shell } = await routed({ egress: "allow" });
    slowNominatim(h, 5_000);
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    const id = started.data.operationId as string;
    const c = await h.call("operation_cancel", { operationId: id });
    expect(c.isError, JSON.stringify(c.sc).slice(0, 300)).toBe(false);
    expect(c.data).toMatchObject({ operationId: id, status: "cancelled" });
    expect(s.app.ops.get(id)?.report?.status).toBe("cancelled");
    expect(s.agentCalls()).toEqual(["geocode", "operation_cancel"]);
    // cancelling the call that started an operation: the request is aborted, serve cancels the operation
    const ac = new AbortController();
    const call = h.call(
      "geocode",
      { planToken: await h.planToken({ action: "geocode", text: "Topeka, KS" }), waitMs: 30_000 },
      h.client,
      { signal: ac.signal },
    );
    const host = s.srv.agent.host;
    await vi.waitFor(() => expect(host.operations.running).toBe(1));
    ac.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(host.operations.states().map((x) => x.status)).toEqual(["cancelled", "cancelled"]));
    expect(shell.slot.opens).toBe(0);
  });

  describe("§7.3 oversized download over the route", () => {
    const PBF = path.resolve(import.meta.dirname, "../fixtures/sources/osm/emporia-synthetic.osm.pbf");
    const URL_KS = "https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf";

    function oversizedHost(h: McpHarness): MockFileHost {
      const host = new MockFileHost();
      live.push(() => host.close());
      host.serve(URL_KS, { bytes: new Uint8Array(readFileSync(PBF)), lastModified: "Sun, 04 Oct 2026 21:00:00 GMT" });
      h.agent
        .get("https://download.geofabrik.de")
        .intercept({ path: () => true, method: () => true })
        .reply((o) => {
          const r = host.respond(new URL(o.path, "https://download.geofabrik.de").href, o.method, {});
          if (o.method === "HEAD")
            return {
              ...r,
              responseOptions: { headers: { ...r.responseOptions?.headers, "content-length": "2000000" } },
            };
          return r;
        })
        .persist();
      return host;
    }

    const small = (app: Parameters<typeof seedPipeline>[0]): void => {
      app.settings.update((c) => {
        c.datasets.maxDownloadBytes = 1_000_000;
      });
    };

    it("ask: serve's follow-up becomes a second consent round in the MCP process; accept → the confirmed re-run in serve", async () => {
      const { h, s, shell } = await routed({ egress: "ask", elicit: accept, seed: small });
      const host = oversizedHost(h);
      const r = await h.call("osm_import", {
        planToken: await h.planToken({ action: "osm_import", region: "KS" }),
        waitMs: 60_000,
      });
      expect(r.isError, JSON.stringify(r.sc).slice(0, 600)).toBe(false);
      expect(r.data).toMatchObject({ kind: "dataset_import", status: "succeeded" });
      expect(h.elicitations).toHaveLength(2);
      expect(h.elicitations[1]?.message).toMatch(
        /kansas-latest\.osm\.pbf is 2000000 bytes, above the 1000000-byte limit/,
      );
      expect(host.count("HEAD")).toBe(2);
      expect(host.count("GET")).toBe(1);
      expect((r.sc.attribution as Item[]).map((a) => a.source)).toContain("osm_extract");
      expect(s.agentCalls()).toEqual(["osm_import", "osm_import"]);
      expect(shell.slot.opens).toBe(0);
    }, 60_000);

    it("allow: followUpPlanToken minted by the MCP process (never serve's); the same tool accepts it once → re-run in serve", async () => {
      const { h, s } = await routed({ egress: "allow", seed: small });
      const host = oversizedHost(h);
      const first = await h.call("osm_import", {
        planToken: await h.planToken({ action: "osm_import", region: "KS" }),
        waitMs: 60_000,
      });
      expect(first.data).toMatchObject({
        status: "needs_confirmation",
        followUpPlanToken: expect.stringMatching(PLAN_TOKEN_PATTERN),
      });
      expect(host.count("GET")).toBe(0);
      const follow = first.data.followUpPlanToken as string;
      // the same handle on operation_get (forwarded): the same follow-up token, minted once
      const got = await h.call("operation_get", { operationId: first.data.operationId as string, waitMs: 0 });
      expect(got.data.followUpPlanToken).toBe(follow);
      expect((await h.call("datasets_import", { planToken: follow })).error).toMatchObject({ kind: "not_found" });
      const second = await h.call("osm_import", { planToken: follow, waitMs: 60_000 });
      expect(second.isError, JSON.stringify(second.sc).slice(0, 600)).toBe(false);
      expect(second.data).toMatchObject({ status: "succeeded" });
      expect(host.count("GET")).toBe(1);
      expect(s.agentCalls()).toEqual(["osm_import", "operation_get", "osm_import"]);
      expect((await h.call("osm_import", { planToken: follow })).error).toMatchObject({ kind: "not_found" });
    }, 60_000);
  });
});

describe("A06 MS22c T-RTE-06 fallback", () => {
  it("serve stops between calls → the next write runs locally; a remote handle answers not_found 'the server … has stopped'", async () => {
    const { h, ids, s, shell } = await routed({ egress: "allow" });
    slowNominatim(h, 5_000);
    await h.ok("notes_append", { items: [{ id: ids.manual, text: "routed" }] });
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    const id = started.data.operationId as string;
    expect(s.agentCalls()).toEqual(["notes_append", "geocode"]);
    await s.close();
    expect(existsSync(path.join(h.dir, "server.json"))).toBe(false);
    await h.ok("notes_append", { items: [{ id: ids.manual, text: "local after serve stopped" }] });
    expect(shell.router.forwarded).toEqual(["notes_append", "geocode"]);
    expect(shell.slot.opens).toBe(1);
    const got = await h.call("operation_get", { operationId: id });
    expect(got.error).toMatchObject({ kind: "not_found", message: SERVER_STOPPED_MESSAGE });
    expect(got.error.message).toContain("the server that ran this operation has stopped");
    expect((await h.call("operation_cancel", { operationId: id })).error).toMatchObject({ kind: "not_found" });
    const notes = (await h.ok("prospects_get", { ids: [ids.manual] })).data.items as { prospect: { notes: string } }[];
    expect(notes[0]?.prospect.notes).toMatch(/routed[\s\S]*local after serve stopped/);
  });

  it("serve gone between the decision and the call (connection refused) → one local retry through the write slot", async () => {
    // a serve holder (pid 4242) the router sees alive once; by the time the slot opens it is gone (a stale lock)
    let checks = 0;
    const h = harness({ isAlive: (pid) => (pid === 4242 ? ++checks === 1 : pid === process.pid) });
    const ids = await h.seed(seedPipeline);
    await h.connect();
    const shell = h.handle?.shell as McpShell;
    writeFileSync(path.join(h.dir, "instance.lock"), JSON.stringify({ pid: 4242, startedAt: "x", mode: "serve" }));
    writeServerInfo(path.join(h.dir, "server.json"), {
      pid: 4242,
      port: await closedPort(),
      launchUrl: "",
      startedAt: "",
      agent: { token: "T".repeat(43), rpc: AGENT_RPC, version: shell.version },
    });
    const r = await h.call("notes_append", { items: [{ id: ids.manual, text: "retried locally" }] });
    expect(r.isError, JSON.stringify(r.sc).slice(0, 300)).toBe(false);
    expect(shell.router.forwarded).toEqual(["notes_append"]);
    expect(shell.slot.opens).toBe(1);
    // the holder stays alive: the forward fails, the one local retry meets the lock → the normal busy error
    const g = harness({ isAlive: (pid) => pid === 4242 || pid === process.pid });
    const gids = await g.seed(seedPipeline);
    await g.connect({ egress: "allow" });
    const gshell = g.handle?.shell as McpShell;
    writeFileSync(path.join(g.dir, "instance.lock"), JSON.stringify({ pid: 4242, startedAt: "x", mode: "serve" }));
    writeServerInfo(path.join(g.dir, "server.json"), {
      pid: 4242,
      port: await closedPort(),
      launchUrl: "",
      startedAt: "",
      agent: { token: "T".repeat(43), rpc: AGENT_RPC, version: gshell.version },
    });
    const b = await g.call("notes_append", { items: [{ id: gids.manual, text: "x" }] });
    expect(b.error).toMatchObject({ kind: "operation_busy", details: { pid: 4242, mode: "serve" } });
    expect(gshell.router.forwarded).toEqual(["notes_append"]);
    // egress: a refused forward puts the token back and runs locally once (here: busy again — the token stays valid)
    stubNominatim(g.agent);
    const tok = await g.planToken(GEOCODE);
    const e = await g.call("geocode", { planToken: tok });
    expect(e.error).toMatchObject({ kind: "operation_busy" });
    expect(gshell.planTokens.peek(tok, "geocode").token).toBe(tok);
    expect(nominatimHits(g)).toEqual([]);
  });

  it("the lock was free when the router looked, then serve took it: the write slot fails busy → look again → forward", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    // D071: this serve answers the hello as pid 4242 (the pid its server.json names)
    const s = await serveOn(h, { serverJson: false, pid: 4242 });
    // serve's lock and server.json under a pid the router first sees dead, then alive
    let checks = 0;
    h.hooks.isAlive = (pid) => (pid === 4242 ? ++checks > 1 : pid === process.pid);
    await h.connect();
    const shell = h.handle?.shell as McpShell;
    writeFileSync(path.join(h.dir, "instance.lock"), JSON.stringify({ pid: 4242, startedAt: "x", mode: "serve" }));
    writeServerInfo(path.join(h.dir, "server.json"), {
      pid: 4242,
      port: s.port,
      launchUrl: "",
      startedAt: "",
      agent: { token: s.token, rpc: AGENT_RPC, version: shell.version },
    });
    const r = await h.call("notes_append", { items: [{ id: ids.manual, text: "forwarded after busy" }] });
    expect(r.isError, JSON.stringify(r.sc).slice(0, 300)).toBe(false);
    expect(s.agentCalls()).toEqual(["notes_append"]);
    expect(shell.router.forwarded).toEqual(["notes_append"]);
    expect(s.app.store.repos.prospects.get(ids.manual)?.notes).toContain("forwarded after busy");
  });
});

describe("A06 MS22c T-RTE-07 version skew", () => {
  it("an agent block of another protocol → config_error naming both versions; nothing forwarded or run", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    const s = await serveOn(h, { serverJson: false });
    await h.connect();
    const shell = h.handle?.shell as McpShell;
    writeServerInfo(s.app.paths.serverJson, {
      pid: process.pid,
      port: s.port,
      launchUrl: s.srv.launchUrl,
      startedAt: "x",
      agent: { token: s.token, rpc: 2, version: "2.0.0" },
    });
    const r = await h.call("notes_append", { items: [{ id: ids.manual, text: "skew" }] });
    expect(r.error).toMatchObject({
      kind: "config_error",
      exitCode: 3,
      message: `customer-finder serve (pid ${process.pid}) runs version 2.0.0 (agent protocol 2), this MCP server runs ${shell.version} (agent protocol 1) — restart one of them`,
    });
    expect(shell.router.forwarded).toEqual([]);
    expect(s.agentCalls()).toEqual([]);
    expect(shell.slot.opens).toBe(0);
    expect(s.app.store.repos.prospects.get(ids.manual)?.notes).not.toContain("skew");
  });

  it("serve answering for another app version → its config_error is the tool error; nothing runs", async () => {
    const h = harness();
    const ids = await h.seed(seedPipeline);
    const s = await serveOn(h, { agentVersion: "9.9.9-skew" });
    await h.connect({ egress: "allow" });
    const shell = h.handle?.shell as McpShell;
    stubNominatim(h.agent);
    const r = await h.call("prospects_create", { items: [{ name: "Skewed" }] });
    expect(r.error).toMatchObject({
      kind: "config_error",
      message: `customer-finder serve (pid ${process.pid}) runs version 9.9.9-skew, this MCP server runs ${shell.version} — restart one of them`,
    });
    const tok = await h.planToken(GEOCODE);
    const e = await h.call("geocode", { planToken: tok });
    expect(e.error).toMatchObject({ kind: "config_error" });
    expect(String(e.error.message)).toContain("9.9.9-skew");
    // a refusal of the call itself ran nothing: the plan token stays valid
    expect(shell.planTokens.peek(tok, "geocode").token).toBe(tok);
    expect(shell.router.forwarded).toEqual(["prospects_create", "geocode"]);
    expect(s.agentCalls()).toEqual([]);
    expect(nominatimHits(h)).toEqual([]);
    expect(s.app.store.repos.prospects.list({ trashed: "include", limit: 500 }).map((p) => p.name)).not.toContain(
      "Skewed",
    );
    void ids;
  });
});

describe("A06 MS22c T-RTE-08 rolling caps with serve running", () => {
  it("two MCP processes routing to one serve share serve's per-token destructive cap; each keeps its own cap too", async () => {
    const h1 = harness();
    const ids = await h1.seed(seedPipeline);
    const s = await serveOn(h1);
    await h1.connect();
    // a second MCP process on the same data directory (its own shell, limits and plan tokens)
    const h2 = harness();
    await h2.connect({ dataDir: h1.dir });
    const replace = (h: McpHarness) =>
      h.call("notes_replace", { items: Array.from({ length: 50 }, () => ({ id: ids.manual, notes: "replaced" })) });
    for (let i = 0; i < 3; i++) expect((await replace(h1)).data).toMatchObject({ succeeded: 50 });
    expect((await replace(h2)).data).toMatchObject({ succeeded: 50 });
    // serve's per-token budget is spent (150 + 50); the second process alone has used only 50 of its own
    const refused = await replace(h2);
    expect(refused.error).toMatchObject({
      kind: "validation",
      message: DESTRUCTIVE_MESSAGE,
      details: expect.objectContaining({ limit: DESTRUCTIVE_LIMIT }),
    });
    const shell1 = h1.handle?.shell as McpShell;
    const shell2 = h2.handle?.shell as McpShell;
    expect(s.srv.agent.host.limits.destructiveInWindow).toBe(DESTRUCTIVE_LIMIT);
    expect(shell1.limits.destructiveInWindow).toBe(150);
    expect(shell2.limits.destructiveInWindow).toBe(50); // the refused call gave its reservation back
    expect(s.agentCalls()).toEqual(Array.from({ length: 5 }, () => "notes_replace"));
    // the MCP side's own cap still applies before anything is forwarded
    const h3 = harness();
    await h3.connect({ dataDir: h1.dir });
    const shell3 = h3.handle?.shell as McpShell;
    shell3.limits.reserveDestructive(DESTRUCTIVE_LIMIT - 10);
    const local = await h3.call("notes_replace", {
      items: Array.from({ length: 20 }, () => ({ id: ids.manual, notes: "x" })),
    });
    expect(local.error).toMatchObject({ kind: "validation", message: DESTRUCTIVE_MESSAGE });
    expect(shell3.router.forwarded).toEqual([]);
  });
});
