// PR #3 final review R3-1 / R3-2 over the A06 agent route — route parity: an in-process MCP shell (the SDK client over
// the in-memory pair, test/testkit/mcp.ts) against a real `serve` in-process on the same data directory
// (test/testkit/serve.ts); the routed calls run in serve's core. Evidence that a call ran in serve: serve's
// `agent.call` log lines and serve's own App. No network.
// - T-RTE-18 (R3-2, D082) a routed csv_import reads its file in serve under serve's process-wide content slots: of
//   three concurrent routed dry runs of a large file two read it in serve and one is refused `operation_busy` (exit 4)
//   before reading; calls that failed in serve after reading give their slots back;
// - T-RTE-18 (R3-1) a routed prospects_merge folds a verified `1-800-FLOWERS` into `1-800-ATTACKR` without the flag.
// The tests use literals, not the fix's new exports, so they fail on 4c9edde on the behaviour, not on an import.
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { concurrentDryRuns, expectBusy, gatePreview, largeCsv, MiB } from "../testkit/csv-gate.js";
import { McpHarness } from "../testkit/mcp.js";
import { type InProcessServe, logEvents, startServe } from "../testkit/serve.js";

const live: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of live.splice(0).reverse()) await f();
});

/** A data directory (its import folder listed), serve running on it, and an MCP shell connected (it routes). */
async function routed(seed?: Parameters<McpHarness["seed"]>[0]): Promise<{ h: McpHarness; s: InProcessServe }> {
  const h = new McpHarness();
  live.push(() => h.dispose());
  await h.seed(async (app) => {
    app.settings.update((c) => {
      c.mcp.importDirs = [h.base];
    });
    await seed?.(app);
  });
  const s = await startServe(h.dir, h.hooks);
  live.push(() => s.close());
  await h.connect();
  return { h, s };
}

const serveCalls = (h: McpHarness, tool: string) => logEvents(h.dir, "agent.call").filter((l) => l.tool === tool);

describe("PR #3 final review R3-2 over the route (T-RTE-18): serve holds at most two csv_import contents at once", () => {
  it("three concurrent routed dry runs of a large file: two read it in serve, one is refused operation_busy before reading; failed calls give their slots back", async () => {
    const { h } = await routed();
    const file = path.join(h.base, "large-list.csv");
    largeCsv(file, 8 * MiB);
    const dry = () => h.call("csv_import", { path: file, dryRun: true });
    const g = gatePreview((f) => live.push(f));
    const { answered, all } = await concurrentDryRuns(dry, 3, () => g.state.entered);
    expect(g.state.entered, "routed calls that read the file in serve").toBe(2);
    expect(answered.length).toBe(1);
    expectBusy(answered[0], "the third routed call");
    g.open();
    const results = await all;
    expect(results.filter((r) => !r.isError).length).toBe(2);
    // every one ran in serve (the refusal too: serve's core refused it)
    expect(serveCalls(h, "csv_import").length).toBe(3);
    // two calls that read the file in serve and then fail there give their slots back
    g.reset();
    g.state.failing = 2;
    for (const r of await Promise.all([dry(), dry()])) {
      expect(r.isError).toBe(true);
      expect(r.error.kind, JSON.stringify(r.error)).not.toBe("operation_busy");
    }
    g.reset();
    const again = await concurrentDryRuns(dry, 3, () => g.state.entered);
    expect(g.state.entered, "routed calls that read the file again").toBe(2);
    expect(again.answered.length).toBe(1);
    expectBusy(again.answered[0], "the third routed call, again");
    g.open();
    expect((await again.all).filter((r) => !r.isError).length).toBe(2);
    expect(serveCalls(h, "csv_import").length).toBe(8);
  }, 60_000);
});

describe("PR #3 final review R3-1 over the route (T-RTE-18): a routed merge compares a folded phone by letters and digits", () => {
  it("a routed prospects_merge of a verified 1-800-FLOWERS into 1-800-ATTACKR keeps the flag off in serve", async () => {
    let ids = { keep: 0, drop: 0, kept: 0 };
    const { h, s } = await routed((app) => {
      const keep = app.pipeline.create({ name: "Routed Keep", location: "Emporia, KS" }).id;
      const drop = app.pipeline.create({ name: "Routed Drop", location: "Emporia, KS" }).id;
      const kept = app.contacts.add(keep, { name: "Flo", email: null, phone: "1-800-ATTACKR" }).id;
      const dropped = app.contacts.add(drop, { name: "Flo", email: null, phone: "1-800-FLOWERS" }).id;
      app.store.repos.contacts.update(dropped, { verified: true }, app.clock.nowIso());
      ids = { keep, drop, kept };
    });
    const r = await h.ok("prospects_merge", { items: [{ keepId: ids.keep, mergeId: ids.drop }] });
    const res = (r.data.results as { value?: { warnings: string[] } }[])[0];
    expect((res?.value?.warnings ?? []).join("\n")).toMatch(/verified flag dropped/);
    expect(serveCalls(h, "prospects_merge").length).toBe(1);
    expect(s.app.store.repos.contacts.get(ids.kept)).toMatchObject({ phone: "1-800-ATTACKR", verified: false });
  });
});
