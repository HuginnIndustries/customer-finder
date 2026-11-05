// PR #3 final review R3-1 / R3-2 at the MCP boundary — the in-process harness (the real shell, the SDK client over an
// in-memory pair; no network). The ids continue the A05 table:
// - T-MCP-53 (R3-1) prospects_merge folds a verified duplicate contact into the kept one with `verified` only when the
//   kept contact holds the same phone by letters and digits: `1-800-FLOWERS` into `1-800-ATTACKR` drops the flag;
//   `1 800 flowers` keeps it;
// - T-MCP-54 (R3-2, D082) csv_import holds at most two file contents in memory at once per process: of three
//   concurrent dry runs of a large file two read it and one is refused `operation_busy` (exit 4) before reading; a call
//   that failed or was cancelled after reading gives its slot back; an import holds its slot until its operation
//   ends.
// Determinism: `CsvImportService.prototype.preview` (and, for the import, the `done` of `commit`) is wrapped by the
// test so the calls that read their file wait at a gate the test opens — the gate sits after the read, so a call at
// the gate holds its file's bytes. The tests use literals, not the fix's new exports, so they fail on 4c9edde on the
// behaviour, not on an import.
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  concurrentDryRuns,
  expectBusy,
  gatePreview,
  holdOperationEnd,
  largeCsv,
  MiB,
  until,
} from "../testkit/csv-gate.js";
import { McpHarness } from "../testkit/mcp.js";

const live: McpHarness[] = [];
const restore: (() => void)[] = [];
afterEach(async () => {
  for (const f of restore.splice(0).reverse()) f();
  for (const h of live.splice(0)) await h.dispose();
});
function harness(): McpHarness {
  const h = new McpHarness();
  live.push(h);
  return h;
}

describe("PR #3 final review R3-1 over MCP (T-MCP-53): prospects_merge compares a folded phone by letters and digits", () => {
  it("T-MCP-53 a verified 1-800-FLOWERS folded into 1-800-ATTACKR is not verified (dry run and merge); 1 800 flowers keeps it", async () => {
    const h = harness();
    const ids = await h.seed((app) => {
      const make = (n: string, keptPhone: string, droppedPhone: string) => {
        const keep = app.pipeline.create({ name: `Keep ${n}`, location: "Emporia, KS" }).id;
        const drop = app.pipeline.create({ name: `Drop ${n}`, location: "Emporia, KS" }).id;
        const kept = app.contacts.add(keep, { name: "Flo", email: null, phone: keptPhone }).id;
        const dropped = app.contacts.add(drop, { name: "Flo", email: null, phone: droppedPhone }).id;
        app.store.repos.contacts.update(dropped, { verified: true }, app.clock.nowIso());
        return { keep, drop, kept, dropped };
      };
      return { vanity: make("A", "1-800-ATTACKR", "1-800-FLOWERS"), same: make("B", "1-800-FLOWERS", "1 800 flowers") };
    });
    await h.connect();
    const merge = async (p: { keep: number; drop: number }, dryRun: boolean) => {
      const r = await h.ok("prospects_merge", { items: [{ keepId: p.keep, mergeId: p.drop }], dryRun });
      const res = (r.data.results as { value?: { warnings: string[] }; error?: unknown }[])[0];
      expect(res?.error, JSON.stringify(res)).toBeUndefined();
      return (res?.value?.warnings ?? []).join("\n");
    };
    expect(await merge(ids.vanity, true)).toMatch(/verified flag dropped/);
    expect(await merge(ids.vanity, false)).toMatch(/verified flag dropped/);
    expect(await merge(ids.same, false)).toMatch(/verified flag carried over/);
    const stored = await h.seed((app) => ({
      vanity: app.store.repos.contacts.get(ids.vanity.kept),
      same: app.store.repos.contacts.get(ids.same.kept),
    }));
    expect(stored.vanity).toMatchObject({ phone: "1-800-ATTACKR", verified: false, updatedVia: "agent" });
    expect(stored.same).toMatchObject({ phone: "1-800-FLOWERS", verified: true });
  });
});

describe("PR #3 final review R3-2 over MCP (T-MCP-54): at most two csv_import file contents in memory at once", () => {
  async function setup(bytes = 16 * MiB) {
    const h = harness();
    await h.seed((app) => {
      app.settings.update((c) => {
        c.mcp.importDirs = [h.base];
      });
    });
    await h.connect();
    const file = path.join(h.base, "large-list.csv");
    const size = largeCsv(file, bytes);
    const dry = () => h.call("csv_import", { path: file, dryRun: true });
    return { h, file, size, dry };
  }

  it("T-MCP-54 three concurrent dry runs of a large file: two read it and preview it, one is refused operation_busy (exit 4) before reading — the memory held is two files, not three", async () => {
    const { size, dry } = await setup();
    const g = gatePreview((f) => restore.push(f));
    const before = process.memoryUsage().arrayBuffers;
    const { answered, all } = await concurrentDryRuns(dry, 3, () => g.state.entered);
    const during = process.memoryUsage().arrayBuffers;
    expect(g.state.entered, "calls that read the file").toBe(2);
    expect(answered.length, "calls refused before reading").toBe(1);
    expectBusy(answered[0], "the third call");
    // the two that read it hold two copies of the file at the gate, never three
    expect(during - before, `${during - before} bytes of ArrayBuffers for a ${size}-byte file`).toBeLessThan(
      2.5 * size,
    );
    g.open();
    const results = await all;
    const ok = results.filter((r) => !r.isError);
    expect(ok.length).toBe(2);
    for (const r of ok) expect(r.data).toMatchObject({ dryRun: true, preview: { fileName: "large-list.csv" } });
  }, 60_000);

  it("T-MCP-54 a call that failed after reading, or was cancelled at the gate, gives its slot back: two more calls read again", async () => {
    const { h, dry } = await setup(2 * MiB);
    const g = gatePreview((f) => restore.push(f));
    // two calls that read the file and then fail
    g.state.failing = 2;
    for (const r of await Promise.all([dry(), dry()])) {
      expect(r.isError).toBe(true);
      expect(r.error.kind, JSON.stringify(r.error)).not.toBe("operation_busy");
    }
    g.reset();
    // a call cancelled while it holds the file
    const ac = new AbortController();
    const cancelled = h.call("csv_import", { path: path.join(h.base, "large-list.csv"), dryRun: true }, h.client, {
      signal: ac.signal,
    });
    cancelled.catch(() => undefined);
    expect(await until(() => g.state.entered === 1)).toBe(true);
    ac.abort();
    await cancelled.catch(() => undefined);
    // the server saw the cancellation: the call's own signal aborted it at the gate (it never went on)
    expect(await until(() => g.state.aborted === 1), "the tool call was aborted in the server").toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    g.reset();
    // none of them kept a slot: of three concurrent calls, two read again and one is busy
    const { answered, all } = await concurrentDryRuns(dry, 3, () => g.state.entered);
    expect(g.state.entered, "calls that read the file").toBe(2);
    expect(answered.length).toBe(1);
    expectBusy(answered[0], "the third call");
    g.open();
    expect((await all).filter((r) => !r.isError).length).toBe(2);
  }, 60_000);

  it("T-MCP-54 an import gives its slot back when its operation ends, and when it is refused or fails before starting (a re-import that needs confirmation, a failed read)", async () => {
    const { h, file, dry } = await setup(2 * MiB);
    const imported = await h.call("csv_import", { path: file, dryRun: false, waitMs: 25_000 });
    expect(imported.data.operation, JSON.stringify(imported.sc).slice(0, 300)).toMatchObject({ status: "succeeded" });
    const again = await h.call("csv_import", { path: file, dryRun: false, waitMs: 25_000 });
    expect(again.error, JSON.stringify(again.sc).slice(0, 300)).toMatchObject({ kind: "needs_confirmation" });
    const g = gatePreview((f) => restore.push(f));
    g.state.failing = 1;
    const failed = await h.call("csv_import", { path: file, dryRun: false, confirmReimport: true, waitMs: 25_000 });
    expect(failed.isError, JSON.stringify(failed.sc).slice(0, 300)).toBe(true);
    expect(failed.error.kind).not.toBe("operation_busy");
    expect(g.state.entered, "the failed import read the file").toBe(1);
    g.reset();
    // none of the three kept a slot
    const { answered, all } = await concurrentDryRuns(dry, 3, () => g.state.entered);
    expect(g.state.entered, "calls that read the file").toBe(2);
    expect(answered.length).toBe(1);
    expectBusy(answered[0], "the third call");
    g.open();
    expect((await all).filter((r) => !r.isError).length).toBe(2);
  }, 60_000);

  it("T-MCP-54 an import holds its slot until its operation ends: with it running, one of two dry runs is busy; after it, both read", async () => {
    const { h, file, dry } = await setup(2 * MiB);
    const op = holdOperationEnd((f) => restore.push(f));
    const started = await h.call("csv_import", { path: file, dryRun: false, waitMs: 0 });
    expect(started.isError, JSON.stringify(started.sc).slice(0, 300)).toBe(false);
    expect(op.state.held, "the import started (its operation's end is held)").toBe(1);
    const g = gatePreview((f) => restore.push(f));
    const first = await concurrentDryRuns(dry, 2, () => g.state.entered);
    expect(g.state.entered, "dry runs that read the file while the import holds its bytes").toBe(1);
    expect(first.answered.length).toBe(1);
    expectBusy(first.answered[0], "the second dry run");
    g.open();
    expect((await first.all).filter((r) => !r.isError).length).toBe(1);
    // the operation ends: its slot is given back
    op.open();
    await new Promise((r) => setTimeout(r, 50));
    g.reset();
    const second = await concurrentDryRuns(dry, 2, () => g.state.entered);
    expect(g.state.entered, "dry runs that read the file after the import ended").toBe(2);
    expect(second.answered.length).toBe(0);
    g.open();
    expect((await second.all).filter((r) => !r.isError).length).toBe(2);
  }, 60_000);
});
