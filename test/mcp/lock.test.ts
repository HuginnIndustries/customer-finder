// A05 MS21b/MS21c — access and the instance lock in the MCP shell (spec-M51; §4, D051): T-MCP-05 (every read tool
// works while another process holds the lock and a write transaction is open), T-MCP-06 (the write slot against
// another holder: `operation_busy`, exit 4, details pid + mode, for every waiting caller — at the slot and, since
// MS21c, for every local write tool), T-MCP-07 (parallel writers share one App, `hold()` pins it, the lock is released
// when the count reaches zero, never held between calls — at the slot and for parallel write tool calls), plus the
// per-call read-App open cost (§4 budget: median ≤ 150 ms).
// The "other process" is a real child process whose pid is written into the lock (no isAlive seam).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { errorBody } from "../../src/agent/envelope.js";
import { ServiceError } from "../../src/domain/model/index.js";
import { httpAgentClient } from "../../src/mcp/agent-client.js";
import { Router } from "../../src/mcp/router.js";
import type { McpShell } from "../../src/mcp/shell.js";
import { everyWriteCall, McpHarness, runWriteSequence, seedPipeline, writeCsvList } from "../testkit/mcp.js";

const live: McpHarness[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const h of live.splice(0)) await h.dispose();
});

async function seeded() {
  const h = new McpHarness();
  live.push(h);
  const ids = await h.seed(seedPipeline);
  await h.connect();
  return { h, ids };
}

/** A live process of someone else, written into `instance.lock` as the holder. */
async function foreignHolder(dir: string, mode: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(child);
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

describe("MS21b MCP access and the instance lock (§4)", () => {
  it("T-MCP-05 every read tool works while another process holds the lock and a write transaction is open", async () => {
    const { h, ids } = await seeded();
    const holder = await foreignHolder(h.dir, "serve");
    // the holder is mid-write (WAL: readers are not blocked)
    const writer = new Database(path.join(h.dir, "customer-finder.db"));
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("UPDATE prospects SET notes = 'uncommitted' WHERE id = ?").run(ids.manual);
    try {
      const args: [string, Record<string, unknown>][] = [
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
        ["plan", { action: "geocode", text: "Emporia, KS" }],
        ["outreach_brief", { prospectId: ids.manual }],
      ];
      for (const [name, a] of args) {
        const r = await h.call(name, a);
        expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 200)}`).toBe(false);
      }
      const status = (await h.ok("app_status")).data;
      expect(status.lock).toEqual({ held: true, pid: holder.pid, mode: "serve" });
      const got = (await h.ok("prospects_get", { ids: [ids.manual] })).data as {
        items: { prospect: { notes: string } }[];
      };
      expect(got.items[0]?.prospect.notes).not.toBe("uncommitted");
      // reads never took (or removed) the lock
      expect(lockOf(h.dir)).toMatchObject({ pid: holder.pid, mode: "serve" });
      expect(h.handle?.shell.slot.opens).toBe(0);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
  });

  it("T-MCP-06 the write slot against another holder: operation_busy, exit 4, pid + mode, for every waiter", async () => {
    const { h } = await seeded();
    const slot = h.handle?.shell.slot;
    if (!slot) throw new Error("no shell");
    for (const mode of ["serve", "cli"]) {
      const holder = await foreignHolder(h.dir, mode);
      const results = await Promise.allSettled([slot.acquire(), slot.acquire(), slot.acquire()]);
      for (const r of results) {
        expect(r.status).toBe("rejected");
        const e = (r as PromiseRejectedResult).reason as ServiceError;
        expect(e).toBeInstanceOf(ServiceError);
        expect(e.kind).toBe("operation_busy");
        expect(e.details).toEqual({ pid: holder.pid, mode });
        expect(e.message).toContain(`(pid ${holder.pid})`);
        const body = errorBody(e);
        expect(body).toMatchObject({
          kind: "operation_busy",
          exitCode: 4,
          httpStatus: 409,
          details: { pid: holder.pid, mode },
        });
      }
      // one open attempt for the three parallel callers, nothing left counted or open
      expect(slot.refs).toBe(0);
      expect(slot.isOpen).toBe(false);
      expect(lockOf(h.dir)).toMatchObject({ pid: holder.pid, mode });
      holder.kill("SIGKILL");
      await new Promise((r) => holder.once("exit", r));
    }
    expect(slot.opens).toBe(2);
    // the holder is gone (stale lock): the slot takes over in mode mcp and gives it back afterwards
    await slot.with(async (lease) => {
      expect(lease.app.pipeline.create({ name: "Written via the slot" }).id).toBeGreaterThan(0);
      expect(lockOf(h.dir)).toEqual(expect.objectContaining({ pid: process.pid, mode: "mcp" }));
    });
    expect(lockOf(h.dir)).toBeNull();
  });

  it("T-MCP-07 parallel writers share one App; hold() pins it; the lock is released when the count reaches zero", async () => {
    const { h } = await seeded();
    const slot = h.handle?.shell.slot;
    if (!slot) throw new Error("no shell");
    expect(lockOf(h.dir)).toBeNull();
    const [a, b] = await Promise.all([slot.acquire(), slot.acquire()]);
    expect(slot.opens).toBe(1);
    expect(a?.app).toBe(b?.app);
    expect(slot.refs).toBe(2);
    expect(lockOf(h.dir)).toEqual(expect.objectContaining({ pid: process.pid, mode: "mcp" }));
    // reads keep working (no lock) and report this process as the holder
    expect((await h.ok("app_status")).data.lock).toEqual({ held: true, pid: process.pid, mode: "mcp" });
    // an operation started by call a pins the slot after both calls return
    const unpin = a?.hold();
    await a?.release();
    await a?.release(); // idempotent
    await b?.release();
    expect(slot.refs).toBe(1);
    expect(slot.isOpen).toBe(true);
    expect(lockOf(h.dir)).not.toBeNull();
    // a call arriving while the operation runs shares the same App
    const c = await slot.acquire();
    expect(c.app).toBe(a?.app);
    expect(slot.opens).toBe(1);
    await c.release();
    unpin?.();
    unpin?.(); // idempotent
    await new Promise((r) => setTimeout(r, 0));
    await slot.with(() => undefined); // waits for the close queue; reopens once
    expect(slot.opens).toBe(2);
    expect(slot.isOpen).toBe(false);
    expect(slot.refs).toBe(0);
    expect(lockOf(h.dir)).toBeNull();
    // a write from the CLI / server can take the lock between MCP calls (the slot is not held for the lifetime)
    // and shutdown closes a pinned slot whatever is counted, then refuses new leases
    const d = await slot.acquire();
    d.hold();
    await h.handle?.close();
    expect(lockOf(h.dir)).toBeNull();
    expect(slot.isOpen).toBe(false);
    await expect(slot.acquire()).rejects.toMatchObject({ kind: "cancelled" });
  });

  it("T-MCP-06 (tools, MS21c) every local write tool while serve holds the lock: operation_busy, exit 4, pid + mode; read-App tools still work", async () => {
    const { h, ids } = await seeded();
    const holder = await foreignHolder(h.dir, "serve");
    // A06 D075: after a busy by serve the router looks for serve's server.json for up to 2 s (none comes here) —
    // instantly in this test
    const shell = h.handle?.shell as McpShell;
    (shell as unknown as { router: Router }).router = new Router(shell, httpAgentClient, {
      sleep: async () => undefined,
    });
    const csv = writeCsvList(h.base, 3);
    // the tools that run on a read App (export, the merge and csv dry runs) or on no App (operation_cancel) are not
    // blocked; every other call needs the write slot
    const readish = (name: string, args: Record<string, unknown>) =>
      name === "export" ||
      name === "operation_cancel" ||
      (name === "prospects_merge" && args.dryRun === true) ||
      (name === "csv_import" && args.dryRun !== false);
    const seen = new Set<string>();
    const done = await runWriteSequence(everyWriteCall(ids, csv), (name, args) => h.call(name, args));
    for (const { name, args, r } of done) {
      if (readish(name, args)) {
        if (name !== "operation_cancel")
          expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 200)}`).toBe(false);
        continue;
      }
      seen.add(name);
      expect(r.isError, name).toBe(true);
      expect(r.error, name).toMatchObject({
        kind: "operation_busy",
        exitCode: 4,
        httpStatus: 409,
        details: { pid: holder.pid, mode: "serve" },
      });
      expect(String(r.error.message), name).toContain(`customer-finder serve (pid ${holder.pid})`);
    }
    expect(seen.size).toBe(17); // all but export and operation_cancel (merge and csv_import: their writing forms)
    // nothing was written, the holder still holds the lock, and this process never took it
    const p = (await h.ok("prospects_get", { ids: [ids.manual] })).data.items as { prospect: { status: string } }[];
    expect(p[0]?.prospect.status).toBe("new");
    expect(lockOf(h.dir)).toMatchObject({ pid: holder.pid, mode: "serve" });
    expect(h.handle?.shell.slot.isOpen).toBe(false);
    expect(h.handle?.shell.slot.refs).toBe(0);
  });

  it("T-MCP-07 (tools, MS21c) parallel write calls share one write App; the lock is released when the last one ends", async () => {
    const { h, ids } = await seeded();
    const slot = h.handle?.shell.slot;
    if (!slot) throw new Error("no shell");
    const opens = slot.opens;
    const rs = await Promise.all([
      h.call("notes_append", { items: [{ id: ids.manual, text: "parallel 1" }] }),
      h.call("contacts_add", { items: [{ prospectId: ids.manual, name: "Parallel Person" }] }),
      h.call("prospects_set_status", { items: [{ id: ids.osm, status: "researching" }] }),
      h.call("outreach_save", { items: [{ prospectId: ids.manual, body: "parallel draft" }] }),
      h.call("prospects_create", { items: [{ name: "Parallel Org" }] }),
      h.call("contacts_set_primary", { contactId: ids.contactId }),
    ]);
    for (const r of rs) {
      expect(r.isError, JSON.stringify(r.sc).slice(0, 200)).toBe(false);
      if (Array.isArray(r.data.results)) expect(r.data.failed).toBe(0);
    }
    expect(slot.opens).toBe(opens + 1);
    expect(slot.refs).toBe(0);
    expect(slot.isOpen).toBe(false);
    expect(lockOf(h.dir)).toBeNull();
    // a write from another process can take the lock between MCP calls
    await h.seed((app) => app.pipeline.create({ name: "Written by the CLI between calls" }));
    expect((await h.call("notes_append", { items: [{ id: ids.manual, text: "after" }] })).isError).toBe(false);
    expect(slot.opens).toBe(opens + 2);
  });

  it("measurement: the per-call read App open cost (§4 budget: median ≤ 150 ms)", async () => {
    const { h } = await seeded();
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    shell.readOpenMs.length = 0;
    for (let i = 0; i < 40; i++) await h.ok(i % 2 === 0 ? "app_status" : "prospects_list");
    const sorted = [...shell.readOpenMs].sort((x, y) => x - y);
    const median = sorted[Math.floor(sorted.length / 2)] as number;
    const p90 = sorted[Math.floor(sorted.length * 0.9)] as number;
    process.stdout.write(
      `[MS21b] read App open: median ${median.toFixed(1)} ms, p90 ${p90.toFixed(1)} ms, max ${(sorted.at(-1) as number).toFixed(1)} ms over ${sorted.length} calls\n`,
    );
    expect(sorted).toHaveLength(40);
    expect(median).toBeLessThanOrEqual(150);
  });
});
