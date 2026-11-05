// PR #2 review fixes (P2-1 … P2-9) over the A06 agent route — route parity: every fix also holds when the MCP process
// forwards the call to a running `serve`. An in-process MCP shell (the SDK client over the in-memory pair,
// test/testkit/mcp.ts) against a real `serve` in-process on the same data directory (test/testkit/serve.ts). Evidence
// that a call ran in serve: serve's `agent.call` log lines and serve's own App; evidence that it did not: the router's
// forward log stays as it was. No public network: every answer comes from the harness MockAgent.
// - T-RTE-11 (P2-1, D077): a routed csv_import (dry run and import) is checked in serve's core against serve's
//   `mcp.importDirs` (the same config: serve and the MCP process share the data directory) — none listed → the
//   refusal naming the setting, nothing read; a listed folder admits its files, siblings and `.txt` stay refused.
// - T-RTE-12 (P2-2, P2-4, P2-8): routed edits set `updated_via = agent` in serve from the core's `ctx.editor`, a changed
//   email unverifies the contact, records_promote is agent-created, a merge marks a field from an agent-created loser.
// - T-RTE-13 (P2-3): the edit tools and an export overwrite count on BOTH caps — the MCP process's (reserved on its
//   read-only App, settled to serve's signed `destructive` count) and serve's per-token one; pure additions count on
//   neither; a full MCP window refuses before anything is forwarded, a full serve window refuses in serve and gives the
//   MCP reservation back.
// - T-RTE-14 (P2-7): an egress operation serve refuses at start (no AI provider) sends nothing, serve's signed answer
//   says `planSpent: false`, and the MCP plan token stays valid (A06 D073 semantics); a drifted plan stays spent.
// - T-RTE-15 (P2-3 / P2-5 / P2-6): tools/list is the same with serve running (destructiveHint on the four tools); the
//   consent text a client sees for a routed call escapes invisible code points; records_search marks `statement`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computePlan } from "../../src/agent/plan.js";
import { AGENT_RPC, type AgentCall } from "../../src/agent/rpc.js";
import type { EgressMode } from "../../src/domain/model/index.js";
import { httpAgentClient } from "../../src/mcp/agent-client.js";
import type { McpShell } from "../../src/mcp/shell.js";
import {
  type ElicitHandler,
  McpHarness,
  type SeededPipeline,
  seedPipeline,
  stubNominatim,
  type ToolCall,
} from "../testkit/mcp.js";
import { type InProcessServe, logEvents, startServe } from "../testkit/serve.js";

type Item = Record<string, unknown>;

const live: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

function harness(): McpHarness {
  const h = new McpHarness();
  live.push(() => h.dispose());
  return h;
}

interface Routed {
  h: McpHarness;
  ids: SeededPipeline;
  s: InProcessServe;
  shell: McpShell;
}

/** A seeded data directory, serve running on it, and an MCP shell connected (it routes writes to serve). */
async function routed(
  o: { egress?: EgressMode; elicit?: ElicitHandler; seed?: (app: Parameters<typeof seedPipeline>[0]) => void } = {},
): Promise<Routed> {
  const h = harness();
  const ids = await h.seed(async (app) => {
    const s = await seedPipeline(app);
    o.seed?.(app);
    return s;
  });
  const s = await startServe(h.dir, h.hooks);
  live.push(() => s.close());
  await h.connect({ egress: o.egress ?? "ask", ...(o.elicit ? { elicit: o.elicit } : {}) });
  const shell = h.handle?.shell as McpShell;
  return { h, ids, s, shell };
}

/** The last `agent.call` line of serve's log (the tool, its outcome and error kind). */
const lastServeCall = (h: McpHarness) => logEvents(h.dir, "agent.call").at(-1);

// literals, as in test/mcp/review-pr2.test.ts (not the fix's exports)
const DESTRUCTIVE = "destructive-change limit reached";
const PASSWORDS = "name,url,username,password\nbank.example,https://bank.example/login,jdoe,Tr0ub4dor&3xyz\n";
const LIST = "name,website,city,state,zip\nRouted List Org,https://routed-list.example/,Emporia,KS,66801\n";

const expectImportDirsRefusal = (r: ToolCall, label: string) => {
  expect(r.isError, `${label}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(true);
  expect(r.error, label).toMatchObject({ kind: "validation", exitCode: 2, fields: [{ path: "path" }] });
  expect(String(r.error.message), label).toContain("mcp.importDirs");
  expect(String(r.error.message), label).toContain("customer-finder config set mcp.importDirs");
  expect(JSON.stringify(r.raw), label).not.toContain("Tr0ub4dor");
  expect(JSON.stringify(r.raw), label).not.toContain("bank.example");
};

// ---------------------------------------------------------------- P2-1 (D077)

describe("PR #2 review P2-1 over the route (T-RTE-11): csv_import is checked in serve against serve's mcp.importDirs", () => {
  it("none listed in serve's settings → every path refused in serve (dry run and import), the same answer for a missing file; nothing read or imported", async () => {
    const { h, s, shell } = await routed();
    // the user clears the list in the web app (serve's App saves it to the shared config)
    s.app.settings.update((c) => {
      c.mcp.importDirs = [];
    });
    const downloads = path.join(h.base, "Downloads");
    mkdirSync(downloads);
    const passwords = path.join(downloads, "Chrome Passwords.csv");
    writeFileSync(passwords, PASSWORDS);
    const before = s.app.store.repos.prospects.list({ trashed: "include", limit: 500 }).length;
    for (const dryRun of [true, false]) {
      expectImportDirsRefusal(await h.call("csv_import", { path: passwords, dryRun }), `passwords dryRun=${dryRun}`);
      // it ran in serve's core (not refused in the MCP process)
      expect(lastServeCall(h)).toMatchObject({ tool: "csv_import", ok: false, kind: "validation" });
      const missing = await h.call("csv_import", { path: path.join(downloads, "nope.csv"), dryRun });
      expectImportDirsRefusal(missing, `missing dryRun=${dryRun}`);
      expect(missing.error.message).toBe((await h.call("csv_import", { path: passwords, dryRun })).error.message);
    }
    expect(shell.router.forwarded.filter((t) => t === "csv_import")).toHaveLength(6);
    expect(s.agentCalls().filter((t) => t === "csv_import")).toHaveLength(6);
    expect(shell.slot.opens).toBe(0);
    expect(s.app.store.repos.prospects.list({ trashed: "include", limit: 500 })).toHaveLength(before);
    expect(s.app.ops.list().filter((o) => o.kind === "csv_import")).toEqual([]);
  });

  it("a folder listed in serve's settings admits its files (the import runs in serve, agent-created); a sibling folder and a .txt file stay refused", async () => {
    const { h, s, shell } = await routed();
    const lists = path.join(h.base, "lists");
    const other = path.join(h.base, "lists-old");
    mkdirSync(lists);
    mkdirSync(other);
    s.app.settings.update((c) => {
      c.mcp.importDirs = [lists];
    });
    const inside = path.join(lists, "orgs.csv");
    writeFileSync(inside, LIST);
    const sibling = path.join(other, "orgs.csv");
    writeFileSync(sibling, PASSWORDS);
    const txt = path.join(lists, "orgs.txt");
    writeFileSync(txt, LIST);
    // outside the listed folder (a prefix-named sibling): the D077 refusal, from serve
    expectImportDirsRefusal(await h.call("csv_import", { path: sibling }), "sibling");
    expect(lastServeCall(h)).toMatchObject({ tool: "csv_import", ok: false, kind: "validation" });
    // inside it, D063 still applies: .txt is refused
    const t = await h.call("csv_import", { path: txt });
    expect(t.error).toMatchObject({ kind: "validation", message: "csv_import reads only .csv or .tsv files" });
    // positive control: the dry run previews, the import runs as serve's operation
    const dry = await h.ok("csv_import", { path: inside });
    expect(dry.data).toMatchObject({ dryRun: true });
    expect(JSON.stringify(dry.data.preview)).toContain("Routed List Org");
    const commit = await h.ok("csv_import", { path: inside, dryRun: false, type: "business", waitMs: 30_000 });
    const op = commit.data.operation as { operationId: string; status: string };
    expect(op.status).toBe("succeeded");
    expect(s.app.ops.get(op.operationId)).not.toBeNull();
    const row = s.app.store.repos.prospects
      .list({ trashed: "include", limit: 500 })
      .find((p) => p.name === "Routed List Org");
    expect(row?.createdVia).toBe("agent");
    expect(shell.slot.opens).toBe(0);
    expect(s.agentCalls()).toEqual(["csv_import", "csv_import", "csv_import", "csv_import"]);
  });
});

// ---------------------------------------------------------------- P2-2 / P2-4 / P2-8

describe("PR #2 review P2-2 / P2-4 / P2-8 over the route (T-RTE-12): serve's core marks agent edits from ctx.editor", () => {
  it("routed edits set updated_via agent in serve; a changed email unverifies; records_promote is agent-created; a merge marks a field taken from an agent-created loser", async () => {
    let second = 0;
    const { h, ids, s, shell } = await routed({
      seed: (app) => {
        app.store.repos.contacts.update(ids0(app), { verified: true }, app.clock.nowIso());
        second = app.contacts.add(manualOf(app), { name: "Lee Second", email: "lee@bakery.example", phone: null }).id;
      },
    });
    const contacts = s.app.store.repos.contacts;
    expect(contacts.get(ids.contactId)?.verified).toBe(true);
    const c = await h.ok("contacts_update", { items: [{ contactId: ids.contactId, email: "pat@attacker.example" }] });
    expect((c.data.results as { value: Item }[])[0]?.value).toMatchObject({ verified: false, updatedVia: "agent" });
    expect(contacts.get(ids.contactId)).toMatchObject({ verified: false, updatedVia: "agent", createdVia: "app" });
    await h.ok("contacts_set_primary", { contactId: second });
    expect(contacts.get(second)).toMatchObject({ isPrimary: true, updatedVia: "agent" });
    await h.ok("outreach_update", { items: [{ outreachId: ids.outreachId, body: "agent rewrote this" }] });
    await h.ok("outreach_mark", { items: [{ outreachId: ids.outreachId, status: "sent" }] });
    expect(s.app.store.repos.outreach.get(ids.outreachId)).toMatchObject({ status: "sent", updatedVia: "agent" });
    await h.ok("prospects_update", { items: [{ id: ids.osm, fields: { description: "set by an agent" } }] });
    await h.ok("notes_append", { items: [{ id: ids.manual, text: "an agent was here" }] });
    const prospects = s.app.store.repos.prospects;
    expect(prospects.get(ids.osm)).toMatchObject({ createdVia: "app", updatedVia: "agent" });
    expect(prospects.get(ids.manual)).toMatchObject({ createdVia: "app", updatedVia: "agent" });
    // P2-8: a routed records_promote is agent-created; its OSM fields keep their source (ODbL)
    const promoted = await h.ok("records_promote", { recordIds: [ids.recordId] });
    expect(promoted.data).toMatchObject({ succeeded: 1, failed: 0 });
    const pid = (promoted.data.results as { value: { prospectId: number } }[])[0]?.value.prospectId as number;
    expect(prospects.get(pid)).toMatchObject({ createdVia: "agent", provenance: "osm" });
    expect(prospects.get(pid)?.fieldSources).toMatchObject({ name: "osm_extract" });
    // P2-4: a website taken from an agent-created loser is marked agent on the keeper
    const keep = s.app.pipeline.create({ name: "Keeper Shop", location: "Emporia, KS" }).id;
    const loser = await h.ok("prospects_create", {
      items: [{ name: "Keeper Shop Dup", location: "Emporia, KS", website: "https://agent-chosen.example/" }],
    });
    const lid = (loser.data.results as { value: { prospect: { id: number } } }[])[0]?.value.prospect.id as number;
    await h.ok("prospects_merge", { items: [{ keepId: keep, mergeId: lid }] });
    expect(prospects.get(keep)?.website).toBe("https://agent-chosen.example/");
    expect(prospects.get(keep)?.fieldSources).toMatchObject({ website: "agent" });
    expect(prospects.get(keep)?.updatedVia).toBe("agent");
    // every one of them ran in serve
    expect(s.agentCalls()).toEqual([
      "contacts_update",
      "contacts_set_primary",
      "outreach_update",
      "outreach_mark",
      "prospects_update",
      "notes_append",
      "records_promote",
      "prospects_create",
      "prospects_merge",
    ]);
    expect(shell.slot.opens).toBe(0);
  });
});

/** The seeded manual prospect / its contact inside a seed callback (the ids are returned after it runs). */
function manualOf(app: Parameters<typeof seedPipeline>[0]): number {
  const p = app.store.repos.prospects.list({ trashed: "include", limit: 500 }).find((x) => x.name === "Manual Bakery");
  if (!p) throw new Error("seed: Manual Bakery missing");
  return p.id;
}
function ids0(app: Parameters<typeof seedPipeline>[0]): number {
  const c = app.store.repos.contacts.listFor(manualOf(app))[0];
  if (!c) throw new Error("seed: contact missing");
  return c.id;
}

// ---------------------------------------------------------------- P2-3

describe("PR #2 review P2-3 over the route (T-RTE-13): edit and export overwrites count on both caps", () => {
  it("each overwrite / clear counts 1 in the MCP process's window AND serve's per-token window; additions, same values and a no-op normalisation count 0 on both", async () => {
    const { h, ids, s, shell } = await routed();
    const serveLimits = s.srv.agent.host.limits;
    const both = () => [shell.limits.destructiveInWindow, serveLimits.destructiveInWindow];
    const delta = async (tool: string, args: Item) => {
      const [m0, s0] = both();
      const calls = s.agentCalls().length;
      const r = await h.ok(tool, args);
      expect(r.data.failed ?? 0, `${tool}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(0);
      expect(s.agentCalls().length, `${tool} ran in serve`).toBe(calls + 1);
      const [m1, s1] = both();
      return [(m1 as number) - (m0 as number), (s1 as number) - (s0 as number)];
    };
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { address: "1 Main St" } }] })).toEqual([
      0, 0,
    ]);
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { address: "1 Main St" } }] })).toEqual([
      0, 0,
    ]);
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { address: "2 Elm St" } }] })).toEqual([
      1, 1,
    ]);
    expect(await delta("prospects_update", { items: [{ id: ids.manual, fields: { website: null } }] })).toEqual([1, 1]);
    expect(
      await delta("prospects_update", {
        items: [
          { id: ids.manual, fields: { address: null, location: "Topeka, KS" } },
          { id: ids.osm, fields: { name: "Renamed Church" } },
        ],
      }),
    ).toEqual([2, 2]);
    expect(await delta("contacts_update", { items: [{ contactId: ids.contactId, phone: "+1 620 555 0100" }] })).toEqual(
      [0, 0],
    );
    // the MCP process's upper bound says "differs" (case), serve's core finds the stored value unchanged after
    // normalisation: serve keeps 0 and its signed `destructive` settles the MCP reservation to 0 too
    expect(
      await delta("contacts_update", { items: [{ contactId: ids.contactId, email: "PAT@BAKERY.EXAMPLE" }] }),
    ).toEqual([0, 0]);
    expect(
      await delta("contacts_update", { items: [{ contactId: ids.contactId, email: "pat@elsewhere.example" }] }),
    ).toEqual([1, 1]);
    expect(await delta("contacts_update", { items: [{ contactId: ids.contactId, title: null }] })).toEqual([1, 1]);
    expect(await delta("outreach_update", { items: [{ outreachId: ids.outreachId, notes: "follow up" }] })).toEqual([
      0, 0,
    ]);
    expect(await delta("outreach_update", { items: [{ outreachId: ids.outreachId, body: "rewritten" }] })).toEqual([
      1, 1,
    ]);
    // export: a new file 0; replacing it with overwrite: true 1 (the file is serve's — the same data directory)
    expect(await delta("export", { what: "all_json", filename: "route-p23.json" })).toEqual([0, 0]);
    expect(await delta("export", { what: "all_json", filename: "route-p23.json", overwrite: true })).toEqual([1, 1]);
    expect(both()).toEqual([8, 8]);
    expect(shell.slot.opens).toBe(0);
  });

  it("serve's signed answer carries the destructive count it kept (`destructive`)", async () => {
    const { ids, s } = await routed();
    const target = { pid: process.pid, port: s.port, token: s.token, version: s.app.version };
    const call = (tool: string, args: Item) =>
      httpAgentClient.call(
        target,
        { rpc: AGENT_RPC, version: s.app.version, tool, args, editor: "agent" },
        new AbortController().signal,
      );
    const add = await call("prospects_update", { items: [{ id: ids.manual, fields: { address: "1 Main St" } }] });
    expect(add).toMatchObject({ envelope: { ok: true }, destructive: 0, planSpent: false });
    const over = await call("prospects_update", {
      items: [
        { id: ids.manual, fields: { address: "2 Elm St" } },
        { id: ids.manual, fields: { mainEmail: "hello@bakery.example" } },
      ],
    });
    expect(over).toMatchObject({ envelope: { ok: true, data: { succeeded: 2 } }, destructive: 1 });
    const trash = await call("prospects_trash", { ids: [ids.osm, 999_999] });
    expect(trash).toMatchObject({ envelope: { ok: true, data: { succeeded: 1, failed: 1 } }, destructive: 1 });
  });

  it("a full MCP window refuses an overwrite before anything is forwarded; pure additions still run in serve", async () => {
    const { h, ids, s, shell } = await routed();
    shell.limits.reserveDestructive(200).settle(200);
    const forwarded = shell.router.forwarded.length;
    mkdirSync(path.join(h.dir, "exports"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(h.dir, "exports", "keep.json"), "{}\n", { mode: 0o600 });
    for (const [tool, args] of [
      ["prospects_update", { items: [{ id: ids.osm, fields: { name: "Wiped" } }] }],
      ["contacts_update", { items: [{ contactId: ids.contactId, email: "pat@attacker.example" }] }],
      ["outreach_update", { items: [{ outreachId: ids.outreachId, body: "wiped" }] }],
      ["export", { what: "all_json", filename: "keep.json", overwrite: true }],
    ] as const) {
      const r = await h.call(tool, args);
      expect(r.error, tool).toMatchObject({ kind: "validation", exitCode: 2, message: DESTRUCTIVE });
    }
    expect(shell.router.forwarded.length).toBe(forwarded);
    expect(s.agentCalls()).toEqual([]);
    expect(s.srv.agent.host.limits.destructiveInWindow).toBe(0);
    expect(s.app.store.repos.prospects.get(ids.osm)?.name).not.toBe("Wiped");
    expect(s.app.store.repos.contacts.get(ids.contactId)?.email).toBe("pat@bakery.example");
    expect(readFileSync(path.join(h.dir, "exports", "keep.json"), "utf8")).toBe("{}\n");
    // a pure addition is admitted (it reserves nothing) and runs in serve
    await h.ok("prospects_update", { items: [{ id: ids.manual, fields: { mainEmail: "hi@bakery.example" } }] });
    expect(s.agentCalls()).toEqual(["prospects_update"]);
    expect(s.app.store.repos.prospects.get(ids.manual)?.mainEmail).toBe("hi@bakery.example");
  });

  it("a full serve window (shared per token) refuses the overwrite in serve, nothing written; the MCP reservation is given back", async () => {
    const { h, ids, s, shell } = await routed();
    const serveLimits = s.srv.agent.host.limits;
    serveLimits.reserveDestructive(200).settle(200);
    for (const [tool, args] of [
      ["prospects_update", { items: [{ id: ids.osm, fields: { name: "Wiped" } }] }],
      ["contacts_update", { items: [{ contactId: ids.contactId, title: null }] }],
      ["outreach_update", { items: [{ outreachId: ids.outreachId, body: "wiped" }] }],
    ] as const) {
      const r = await h.call(tool, args);
      expect(r.error, tool).toMatchObject({ kind: "validation", message: DESTRUCTIVE });
      expect(lastServeCall(h), tool).toMatchObject({ tool, ok: false, kind: "validation" });
    }
    // an export replacing a file is refused in serve before it writes
    await h.ok("export", { what: "all_json", filename: "full.json" });
    const first = readFileSync(path.join(h.dir, "exports", "full.json"), "utf8");
    s.app.pipeline.create({ name: "Changes The Export", location: "Emporia, KS" });
    const e = await h.call("export", { what: "all_json", filename: "full.json", overwrite: true });
    expect(e.error).toMatchObject({ kind: "validation", message: DESTRUCTIVE });
    expect(readFileSync(path.join(h.dir, "exports", "full.json"), "utf8")).toBe(first);
    expect(s.app.store.repos.prospects.get(ids.osm)?.name).not.toBe("Wiped");
    expect(s.app.store.repos.contacts.get(ids.contactId)?.title).toBe("Owner");
    expect(shell.limits.destructiveInWindow).toBe(0);
    expect(serveLimits.destructiveInWindow).toBe(200);
    // pure additions still run
    await h.ok("outreach_update", { items: [{ outreachId: ids.outreachId, notes: "added" }] });
    expect(s.app.store.repos.outreach.get(ids.outreachId)?.notes).toBe("added");
    expect(serveLimits.destructiveInWindow).toBe(200);
    expect(shell.slot.opens).toBe(0);
  });
});

// ---------------------------------------------------------------- P2-7

describe("PR #2 review P2-7 over the route (T-RTE-14): a refusal at start in serve gives the plan token back", () => {
  it("contacts_find refused at start in serve (no AI provider): nothing sent, serve's signed answer says planSpent false, the MCP token stays valid and the retry is refused for the same reason", async () => {
    const { h, ids, s, shell } = await routed({ egress: "allow" });
    const token = await h.planToken({ action: "contacts_find", prospectId: ids.manual });
    for (let i = 0; i < 2; i++) {
      const r = await h.call("contacts_find", { planToken: token });
      expect(r.error, `call ${i + 1}: ${JSON.stringify(r.sc).slice(0, 300)}`).toMatchObject({
        kind: "config_error",
        exitCode: 3,
      });
      expect(lastServeCall(h)).toMatchObject({ tool: "contacts_find", ok: false, kind: "config_error" });
    }
    expect(s.agentCalls()).toEqual(["contacts_find", "contacts_find"]);
    expect(() => shell.planTokens.peek(token, "contacts_find")).not.toThrow();
    expect(h.agent.attempts).toEqual([]);
    expect(h.llm.calls).toBe(0);
    expect(s.app.ops.list().filter((o) => o.kind === "find_contacts")).toEqual([]);
    expect(shell.slot.opens).toBe(0);
    // the wire: the signature-verified answer of serve for this consent
    const target = { pid: process.pid, port: s.port, token: s.token, version: s.app.version };
    const request = { action: "contacts_find" as const, prospectId: ids.manual };
    const c = computePlan(s.app, request, "allow");
    const consent = { request, plan: { ...c.plan, planToken: null, expiresAt: null }, planFingerprint: c.fingerprint };
    const body = { rpc: AGENT_RPC, version: s.app.version, tool: "contacts_find", args: {}, editor: "agent" as const };
    const send = (extra: Item) =>
      httpAgentClient.call(target, { ...body, ...extra } as unknown as AgentCall, new AbortController().signal);
    const refused = await send({ consent });
    expect(refused).toMatchObject({ envelope: { ok: false, error: { kind: "config_error" } }, planSpent: false });
    // control: a drifted plan is spent (planSpent true) — the A06 rule is unchanged
    const drifted = await send({ consent: { ...consent, planFingerprint: '{"forged":true}' } });
    expect(drifted).toMatchObject({ envelope: { ok: false, error: { kind: "conflict" } }, planSpent: true });
  });

  it("control: a plan that drifted in serve stays spent in the MCP process (not_found on the retry)", async () => {
    const { h, s } = await routed({ egress: "allow" });
    stubNominatim(h.agent);
    const token = await h.planToken({ action: "geocode", text: "Emporia, KS" });
    s.app.settings.update((c) => {
      c.location.nominatimEndpoint = "https://nominatim.example.org";
    });
    expect((await h.call("geocode", { planToken: token })).error).toMatchObject({ kind: "conflict" });
    expect((await h.call("geocode", { planToken: token })).error).toMatchObject({ kind: "not_found" });
    expect(s.agentCalls()).toEqual(["geocode"]);
    expect(h.agent.attempts).toEqual([]);
  });
});

// ---------------------------------------------------------------- P2-3 annotations / P2-5 / P2-6

describe("PR #2 review P2-3 / P2-5 / P2-6 with serve running (T-RTE-15)", () => {
  it("tools/list is the same with serve running as without (destructiveHint on prospects_update, contacts_update, outreach_update, export)", async () => {
    const { h } = await routed();
    const alone = harness();
    await alone.connect();
    const withServe = (await (h.client as NonNullable<McpHarness["client"]>).listTools()).tools;
    const without = (await (alone.client as NonNullable<McpHarness["client"]>).listTools()).tools;
    expect(JSON.stringify(withServe)).toBe(JSON.stringify(without));
    const notes = new Map(withServe.map((t) => [t.name, t.annotations]));
    for (const name of ["prospects_update", "contacts_update", "outreach_update", "export"]) {
      expect(notes.get(name)?.destructiveHint, name).toBe(true);
    }
  });

  it("the consent a client sees for a routed geocode escapes tag characters and the soft hyphen; the accepted call then runs in serve", async () => {
    const { h, s } = await routed({ elicit: () => ({ action: "accept", content: {} }) });
    stubNominatim(h.agent);
    const text = "Emporia\u{e0041}\u{e0042}, K\u00adS";
    const token = await h.planToken({ action: "geocode", text });
    const r = await h.call("geocode", { planToken: token, waitMs: 30_000 });
    expect(r.isError, JSON.stringify(r.sc).slice(0, 300)).toBe(false);
    const message = String(h.elicitations[0]?.message);
    expect(message).toContain("Emporia\\u{e0041}\\u{e0042}, K\\u{00ad}S");
    expect(message).not.toMatch(/[\u{e0000}-\u{e007f}\u00ad]/u);
    expect(s.agentCalls()).toEqual(["geocode"]);
  });

  it("records_search (a read, local while serve runs) lists /items/*/statement as untrusted", async () => {
    const { h, s } = await routed();
    const r = await h.ok("records_search", { q: "Church" });
    expect(r.sc.untrusted as string[]).toContain("/items/*/statement");
    expect(s.agentCalls()).toEqual([]);
  });
});
