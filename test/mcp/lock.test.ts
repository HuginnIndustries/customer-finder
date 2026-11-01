// A05 MS21b — access and the instance lock in the MCP shell (spec-M51; §4, D051): T-MCP-05 (every read tool works
// while another process holds the lock and a write transaction is open), T-MCP-06 (the write slot against another
// holder: `operation_busy`, exit 4, details pid + mode, for every waiting caller; tested at the slot because the write
// tools arrive in MS21c), T-MCP-07 (parallel writers share one App, `hold()` pins it, the lock is released when the
// count reaches zero, never held between calls), plus the per-call read-App open cost (§4 budget: median ≤ 150 ms).
// The "other process" is a real child process whose pid is written into the lock (no isAlive seam).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ServiceError } from "../../src/domain/model/index.js";
import { errorBody } from "../../src/mcp/envelope.js";
import { McpHarness, seedPipeline } from "../testkit/mcp.js";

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
