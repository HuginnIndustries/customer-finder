// PR #2 second-review follow-ups (Q2-1 … Q2-3) over the A06 agent route — route parity: an in-process MCP shell (the
// SDK client over the in-memory pair, test/testkit/mcp.ts) against a real `serve` in-process on the same data
// directory (test/testkit/serve.ts); the routed calls run in serve's core, so the file is checked, opened and read
// in serve. Evidence that a call ran in serve: serve's `agent.call` log lines and serve's own App. No network.
// - T-RTE-16 (Q2-2, D081 / Q2-3): a routed csv_import whose file is swapped for a link after the check is refused in
//   serve or reads the checked file, never the target; a hard-linked file is refused; a normal file previews and
//   imports; behind a directory link that leads out, a missing and an existing file get the same refusal;
// - T-RTE-17 (Q2-1): a routed contacts_update that changes only a vanity number's letters unverifies in serve.
// The tests use literals, not the fix's new exports, so they fail on 54af5c7 on the behaviour, not on an import.
import fs, { linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpShell } from "../../src/mcp/shell.js";
import { McpHarness, type SeededPipeline, seedPipeline, type ToolCall } from "../testkit/mcp.js";
import { type InProcessServe, logEvents, startServe } from "../testkit/serve.js";

type Item = Record<string, unknown>;

const live: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

interface Routed {
  h: McpHarness;
  ids: SeededPipeline;
  s: InProcessServe;
  shell: McpShell;
}

/** A seeded data directory, serve running on it, and an MCP shell connected (it routes writes to serve). */
async function routed(seed?: (app: Parameters<typeof seedPipeline>[0], ids: SeededPipeline) => void): Promise<Routed> {
  const h = new McpHarness();
  live.push(() => h.dispose());
  const ids = await h.seed(async (app) => {
    const s = await seedPipeline(app);
    seed?.(app, s);
    return s;
  });
  const s = await startServe(h.dir, h.hooks);
  live.push(() => s.close());
  await h.connect({ egress: "ask" });
  return { h, ids, s, shell: h.handle?.shell as McpShell };
}

const lastServeCall = (h: McpHarness) => logEvents(h.dir, "agent.call").at(-1);

const PASSWORDS = "name,url,username,password\nbank.example,https://bank.example/login,jdoe,Tr0ub4dor&3xyz\n";
const LIST = "name,website,city,state,zip\nRouted Q2 Org,https://routed-q2.example/,Emporia,KS,66801\n";

/** Runs `swap` once, right before the first `open` / `openSync` of `target` (serve's read), then lets it through. */
function raceOpen(target: string, swap: () => void): () => boolean {
  const mod = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = (["open", "openSync"] as const).map((n) => [n, mod[n] as (...a: unknown[]) => unknown] as const);
  let fired = false;
  for (const [n, orig] of saved) {
    mod[n] = function (this: unknown, ...args: unknown[]) {
      if (!fired && String(args[0]) === target) {
        fired = true;
        swap();
      }
      return orig.apply(this, args);
    };
  }
  syncBuiltinESMExports();
  const undo = () => {
    for (const [n, orig] of saved) mod[n] = orig;
    syncBuiltinESMExports();
  };
  live.push(undo);
  return () => fired;
}

function expectNeverTheTarget(r: ToolCall, label: string): void {
  const raw = JSON.stringify(r.raw);
  expect(raw, label).not.toContain("Tr0ub4dor");
  expect(raw, label).not.toContain("bank.example");
  if (r.isError) expect(r.error, label).toMatchObject({ kind: "validation", fields: [{ path: "path" }] });
  // a dry run previews the checked rows; an import is an operation over them (the caller checks the rows it created)
  else if (r.data.dryRun === true) expect(raw, label).toContain("Routed Q2 Org");
  else expect(r.data.operation, label).toMatchObject({ status: "succeeded" });
}

describe("PR #2 second review Q2-2 / Q2-3 over the route (T-RTE-16): serve opens the file once and reads what it checked", () => {
  it("a swap for a link after the check is refused in serve or reads the checked file, never the target (dry run and import); a hard link is refused; a normal file previews and imports in serve", async () => {
    const { h, s, shell } = await routed();
    const lists = path.join(h.base, "lists");
    const downloads = path.join(h.base, "Downloads");
    mkdirSync(lists);
    mkdirSync(downloads);
    s.app.settings.update((c) => {
      c.mcp.importDirs = [lists];
    });
    const passwords = path.join(downloads, "pw.csv");
    writeFileSync(passwords, PASSWORDS);
    const prospects = () => s.app.store.repos.prospects.list({ trashed: "include", limit: 500 }).map((p) => p.name);
    for (const dryRun of [true, false]) {
      const file = path.join(lists, `swap-${dryRun}.csv`);
      writeFileSync(file, LIST);
      const real = realpathSync.native(file);
      const fired = raceOpen(real, () => {
        renameSync(real, `${real}.orig`);
        symlinkSync(passwords, real);
      });
      expectNeverTheTarget(await h.call("csv_import", { path: file, dryRun, waitMs: 20_000 }), `swap dryRun=${dryRun}`);
      expect(fired(), "the swap happened").toBe(true);
      expect(lastServeCall(h)).toMatchObject({ tool: "csv_import" });
      live.pop()?.();
    }
    expect(prospects()).not.toContain("bank.example");
    // a hard link to the file outside: refused in serve, nothing read
    const hard = path.join(lists, "hard.csv");
    linkSync(passwords, hard);
    for (const dryRun of [true, false]) {
      const r = await h.call("csv_import", { path: hard, dryRun, waitMs: 20_000 });
      expect(r.isError, `hard dryRun=${dryRun}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(true);
      expect(r.error).toMatchObject({ kind: "validation", fields: [{ path: "path" }] });
      expect(String(r.error.message)).toMatch(/hard link/);
      expect(JSON.stringify(r.raw)).not.toContain("Tr0ub4dor");
      expect(lastServeCall(h)).toMatchObject({ tool: "csv_import", ok: false, kind: "validation" });
    }
    // positive control: a normal file previews and imports as serve's operation
    const file = path.join(lists, "orgs.csv");
    writeFileSync(file, LIST);
    const dry = await h.ok("csv_import", { path: file });
    expect(JSON.stringify(dry.data.preview)).toContain("Routed Q2 Org");
    const commit = await h.ok("csv_import", { path: file, dryRun: false, type: "business", waitMs: 20_000 });
    expect((commit.data.operation as { status: string }).status).toBe("succeeded");
    expect(prospects()).toContain("Routed Q2 Org");
    expect(prospects()).not.toContain("bank.example");
    expect(shell.slot.opens).toBe(0);
    expect(s.agentCalls().filter((t) => t === "csv_import")).toHaveLength(6);
  });

  it("behind a directory link inside the listed folder that leads out, a missing and an existing file get the same refusal from serve; a missing file inside is 'No such file'", async () => {
    const { h, s } = await routed();
    const lists = path.join(h.base, "lists");
    const downloads = path.join(h.base, "Downloads");
    mkdirSync(lists);
    mkdirSync(downloads);
    s.app.settings.update((c) => {
      c.mcp.importDirs = [lists];
    });
    writeFileSync(path.join(downloads, "pw.csv"), PASSWORDS);
    symlinkSync(downloads, path.join(lists, "dirlink"));
    const answer = async (p: string) => {
      const r = await h.call("csv_import", { path: p });
      expect(r.isError, p).toBe(true);
      expect(lastServeCall(h)).toMatchObject({ tool: "csv_import", ok: false, kind: "validation" });
      return JSON.stringify({ message: r.error.message, fields: r.error.fields, details: r.error.details });
    };
    const existing = await answer(path.join(lists, "dirlink", "pw.csv"));
    expect(existing).toContain("mcp.importDirs");
    expect(await answer(path.join(lists, "dirlink", "missing.csv"))).toBe(existing);
    expect(await answer(path.join(lists, "gone.csv"))).toContain("No such file");
  });
});

describe("PR #2 second review Q2-1 over the route (T-RTE-17): serve's core compares a phone's letters too", () => {
  it("a routed contacts_update 1-800-FLOWERS → 1-800-ATTACKR unverifies in serve; spacing and case only keep verified", async () => {
    const { h, ids, s } = await routed((app, seeded) => {
      app.store.repos.contacts.update(seeded.contactId, { phone: "1-800-FLOWERS", verified: true }, app.clock.nowIso());
    });
    const contacts = s.app.store.repos.contacts;
    expect(contacts.get(ids.contactId)).toMatchObject({ phone: "1-800-FLOWERS", verified: true });
    const update = async (phone: string) =>
      (
        (await h.ok("contacts_update", { items: [{ contactId: ids.contactId, phone }] })).data.results as {
          value: Item;
        }[]
      )[0]?.value;
    expect(await update("1 800 flowers")).toMatchObject({ verified: true, updatedVia: "agent" });
    expect(await update("1-800-ATTACKR")).toMatchObject({ verified: false, updatedVia: "agent" });
    expect(contacts.get(ids.contactId)).toMatchObject({ phone: "1-800-ATTACKR", verified: false, updatedVia: "agent" });
    expect(s.agentCalls()).toEqual(["contacts_update", "contacts_update"]);
  });
});
