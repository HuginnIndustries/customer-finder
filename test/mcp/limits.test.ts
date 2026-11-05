// A05 MS21c — T-MCP-19 (§8.2, §11 T4 / T10, D058): the per-call cap of every batch tool (whole-call `validation`,
// `fields[0].path` = the array, nothing opened), the per-process rolling cap of 200 destructive items per hour across
// trash / merge / contacts_remove / notes_replace (dry-run merges and failed items do not count; since PR #2 review
// P2-3 also the edit-tool items that clear or overwrite a stored value) and the rolling cap of
// 600 tool calls per minute over every tool — both on the shell's FakeClock, both refusing with `validation`, exit 2,
// `details {limit, windowMs, retryAfterMs}`. Plus the units behind them: McpLimits and the shell's OperationTable.
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  CALL_RATE_LIMIT,
  CALL_RATE_MESSAGE,
  CALL_RATE_WINDOW_MS,
  DESTRUCTIVE_LIMIT,
  DESTRUCTIVE_MESSAGE,
  DESTRUCTIVE_WINDOW_MS,
  McpLimits,
} from "../../src/mcp/limits.js";
import { KEEP_FINISHED_MS, MAX_FINISHED, OperationTable } from "../../src/mcp/operations.js";
import { emptyReport, failedReport, type OperationResult } from "../../src/services/operations/index.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { McpHarness, seedPipeline } from "../testkit/mcp.js";

const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});

type Item = Record<string, unknown>;

/** Every batch tool of §8.2: name, the capped array, the cap, one entry. */
const CAPS: readonly [string, string, number, (i: number) => unknown][] = [
  ["prospects_set_status", "items", 100, (i) => ({ id: i + 1, status: "new" })],
  ["prospects_create", "items", 50, (i) => ({ name: `Cap Prospect ${i}` })],
  ["prospects_update", "items", 100, (i) => ({ id: i + 1, fields: { address: "1 Main St" } })],
  ["notes_append", "items", 100, (i) => ({ id: i + 1, text: "x" })],
  ["notes_replace", "items", 50, (i) => ({ id: i + 1, notes: "x" })],
  ["contacts_add", "items", 100, (i) => ({ prospectId: 1, name: `Cap Contact ${i}` })],
  ["contacts_update", "items", 100, (i) => ({ contactId: i + 1, title: "x" })],
  ["contacts_remove", "contactIds", 50, (i) => i + 1000],
  ["outreach_save", "items", 50, (i) => ({ prospectId: 9999, body: `draft ${i}` })],
  ["outreach_update", "items", 50, (i) => ({ outreachId: i + 1000, notes: "x" })],
  ["outreach_mark", "items", 100, (i) => ({ outreachId: i + 1000, status: "sent" })],
  ["prospects_merge", "items", 10, (i) => ({ keepId: 9000, mergeId: 9001 + i })],
  ["prospects_trash", "ids", 25, (i) => i + 1000],
  ["prospects_restore", "ids", 100, (i) => i + 1000],
  ["records_promote", "recordIds", 100, (i) => i + 100_000],
];

describe("MS21c T-MCP-19 caps and rolling limits", () => {
  it("T-MCP-19 per-call caps: one entry over the cap fails the whole call (validation, fields[0].path = the array) and opens nothing", async () => {
    const h = new McpHarness();
    live.push(h);
    await h.connect();
    for (const [name, key, max, entry] of CAPS) {
      const r = await h.call(name, { [key]: Array.from({ length: max + 1 }, (_, i) => entry(i)) });
      expect(r.isError, name).toBe(true);
      expect(r.error, name).toMatchObject({
        kind: "validation",
        exitCode: 2,
        httpStatus: 422,
        fields: [{ path: key, message: `At most ${max} entries` }],
        details: { max, got: max + 1 },
      });
    }
    // refused before anything opened: no data directory, no write slot
    expect(existsSync(h.dir)).toBe(false);
    expect(h.handle?.shell.slot.opens).toBe(0);
    // at the cap the call runs (per-item refusals are not a whole-call error)
    await h.seed(seedPipeline);
    let destroyed = 0;
    const deltas: Record<string, number> = {};
    for (const [name, key, max, entry] of CAPS) {
      const before = h.handle?.shell.limits.destructiveInWindow ?? 0;
      const r = await h.call(name, { [key]: Array.from({ length: max }, (_, i) => entry(i)) });
      expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 200)}`).toBe(false);
      expect((r.data.results as Item[]).length, name).toBe(max);
      if (["notes_replace", "contacts_remove", "prospects_merge", "prospects_trash"].includes(name))
        destroyed += r.data.succeeded as number;
      const delta = (h.handle?.shell.limits.destructiveInWindow ?? 0) - before;
      if (delta !== 0) deltas[name] = delta;
    }
    // only the destructive items that succeeded are counted; the rest were given back. PR #2 review P2-3: of the edit
    // tools only the item that overwrote a stored value counts — the seeded contact's title "Owner" → "x"; the
    // addresses prospects_update set were all empty before (pure additions), the outreach ids do not exist
    expect(deltas).toEqual({ notes_replace: 50, contacts_update: 1 });
    expect(h.handle?.shell.limits.destructiveInWindow).toBe(destroyed + 1);
  });

  it("T-MCP-19 the rolling destructive cap: 200 items per hour across trash / merge / contacts_remove / notes_replace", async () => {
    const clock = new FakeClock();
    const h = new McpHarness({ clock });
    live.push(h);
    const ids = await h.seed(seedPipeline);
    const bulk = await h.seed((app) => {
      const out: number[] = [];
      for (let i = 0; i < 40; i++) out.push(app.pipeline.create({ name: `Bulk ${i}`, notes: "keep me" }).id);
      return out;
    });
    await h.connect();
    const limits = h.handle?.shell.limits;
    if (!limits) throw new Error("no shell");
    expect((await h.ok("prospects_trash", { ids: bulk.slice(0, 25) })).data.succeeded).toBe(25);
    expect(limits.destructiveInWindow).toBe(25);
    clock.advance(10 * 60_000);
    // earlier destructive calls of this process (a looping agent) used 170 more
    limits.reserveDestructive(170).settle(170);
    expect(limits.destructiveInWindow).toBe(195);
    const refused = await h.call("notes_replace", { items: bulk.slice(25, 35).map((id) => ({ id, notes: null })) });
    expect(refused.isError).toBe(true);
    expect(refused.error).toMatchObject({
      kind: "validation",
      exitCode: 2,
      message: DESTRUCTIVE_MESSAGE,
      details: { limit: DESTRUCTIVE_LIMIT, windowMs: DESTRUCTIVE_WINDOW_MS, requested: 10 },
    });
    // the five oldest items (the trash call, 10 min ago) must leave the window first
    expect((refused.error.details as Item).retryAfterMs).toBe(DESTRUCTIVE_WINDOW_MS - 10 * 60_000);
    // nothing was written, and the refusal took no lock
    const kept = (await h.ok("prospects_get", { ids: [bulk[25]] })).data.items as { prospect: Item }[];
    expect(kept[0]?.prospect.notes).toBe("keep me");
    // exactly what is left fits
    expect(
      (await h.ok("notes_replace", { items: bulk.slice(25, 30).map((id) => ({ id, notes: null })) })).isError,
    ).toBe(false);
    expect(limits.destructiveInWindow).toBe(DESTRUCTIVE_LIMIT);
    for (const [name, args] of [
      ["contacts_remove", { contactIds: [ids.contactId] }],
      ["prospects_trash", { ids: [bulk[30]] }],
      ["prospects_merge", { items: [{ keepId: ids.manual, mergeId: ids.osm }] }],
      ["notes_replace", { items: [{ id: ids.manual, notes: "x" }] }],
    ] as const) {
      expect((await h.call(name, args)).error, name).toMatchObject({
        kind: "validation",
        message: DESTRUCTIVE_MESSAGE,
      });
    }
    // a dry-run merge is not destructive and still runs; non-destructive writes are not limited
    const dry = await h.ok("prospects_merge", { items: [{ keepId: ids.manual, mergeId: ids.osm }], dryRun: true });
    expect((dry.data.results as Item[])[0]?.ok).toBe(true);
    expect((await h.ok("notes_append", { items: [{ id: ids.manual, text: "still fine" }] })).isError).toBe(false);
    expect(limits.destructiveInWindow).toBe(DESTRUCTIVE_LIMIT);
    // an hour after the trash call its 25 items leave the window
    clock.advance(DESTRUCTIVE_WINDOW_MS - 10 * 60_000);
    expect(limits.destructiveInWindow).toBe(175);
    // failed items cost nothing
    const misses = await h.ok("prospects_trash", { ids: [9001, 9002, 9003] });
    expect(misses.data).toMatchObject({ succeeded: 0, failed: 3 });
    expect(limits.destructiveInWindow).toBe(175);
    expect((await h.ok("contacts_remove", { contactIds: [ids.contactId] })).data.succeeded).toBe(1);
    expect(limits.destructiveInWindow).toBe(176);
  });

  it("T-MCP-19 the rolling call-rate cap: 600 calls per minute over every tool; the refusal is exact and not counted", async () => {
    const clock = new FakeClock();
    const h = new McpHarness({ clock });
    live.push(h);
    await h.seed(seedPipeline);
    await h.connect();
    const limits = h.handle?.shell.limits;
    if (!limits) throw new Error("no shell");
    for (let i = 0; i < CALL_RATE_LIMIT - 2; i++) limits.admitCall();
    clock.advance(1_000);
    // an argument error still counts as a call; so does a read
    expect((await h.call("prospects_list", { limit: 0 })).error).toMatchObject({ kind: "validation" });
    expect((await h.call("app_status")).isError).toBe(false);
    expect(limits.callsInWindow).toBe(CALL_RATE_LIMIT);
    for (const [name, args] of [
      ["app_status", {}],
      ["notes_append", { items: [{ id: 1, text: "x" }] }],
      ["operation_get", { operationId: "op_1" }],
    ] as const) {
      const r = await h.call(name, args);
      expect(r.isError, name).toBe(true);
      expect(r.error, name).toMatchObject({
        kind: "validation",
        exitCode: 2,
        message: CALL_RATE_MESSAGE,
        details: { limit: CALL_RATE_LIMIT, windowMs: CALL_RATE_WINDOW_MS, retryAfterMs: CALL_RATE_WINDOW_MS - 1_000 },
      });
    }
    // refused calls were not recorded: the window still holds exactly 600
    expect(limits.callsInWindow).toBe(CALL_RATE_LIMIT);
    clock.advance(CALL_RATE_WINDOW_MS - 1_000);
    // the 598 pre-filled calls left the window; the two real ones (1 s later) are still in it
    expect(limits.callsInWindow).toBe(2);
    expect((await h.call("app_status")).isError).toBe(false);
  });

  it("McpLimits unit: reservations, refunds, retryAfterMs and the window edges", () => {
    let now = 0;
    const l = new McpLimits(() => now);
    const a = l.reserveDestructive(150);
    a.settle(100); // 50 failed → refunded
    a.settle(0); // idempotent
    expect(l.destructiveInWindow).toBe(100);
    now = 1_000;
    l.reserveDestructive(100).settle(100);
    expect(() => l.reserveDestructive(1)).toThrowError(DESTRUCTIVE_MESSAGE);
    // 50 must expire first: the oldest 100 are from t=0, now is t=1 s
    expect(() => l.reserveDestructive(50)).toThrow(
      expect.objectContaining({
        kind: "validation",
        details: { limit: 200, windowMs: 3_600_000, retryAfterMs: 3_599_000, requested: 50 },
      }),
    );
    now = 3_600_000;
    expect(l.destructiveInWindow).toBe(100);
    expect(() => l.reserveDestructive(0)).not.toThrow();
    for (let i = 0; i < CALL_RATE_LIMIT; i++) l.admitCall();
    expect(() => l.admitCall()).toThrowError(CALL_RATE_MESSAGE);
    now += CALL_RATE_WINDOW_MS;
    expect(() => l.admitCall()).not.toThrow();
  });

  it("OperationTable unit: wait / timeout, cancel, settle releases the hold, 1 h and 50-entry bounds, unknown ids", async () => {
    const clock = new FakeClock();
    const table = new OperationTable(() => clock.now().getTime());
    let finish: (r: OperationResult<unknown>) => void = () => undefined;
    let cancels = 0;
    let released = 0;
    const s0 = table.track(
      {
        operationId: "op_1",
        kind: "csv_import",
        done: new Promise((r) => {
          finish = r;
        }),
        cancel: () => {
          cancels++;
          finish({ report: failedReport("cancelled", "Cancelled", "csv_import") });
          return true;
        },
        events: () => [{ seq: 1, at: clock.nowIso(), event: "started", data: { rows: 3 } }],
      },
      () => released++,
    );
    expect(s0).toMatchObject({ operationId: "op_1", status: "running" });
    expect(await table.wait("op_1", 5)).toMatchObject({ status: "running", progress: [{ event: "started" }] });
    // a wait whose signal aborts only stops waiting
    const ac = new AbortController();
    const waiting = table.wait("op_1", 60_000, ac.signal);
    ac.abort();
    expect((await waiting)?.status).toBe("running");
    expect(table.running).toBe(1);
    expect(table.cancel("op_1")).toBe(true);
    const done = await table.wait("op_1", 1_000);
    expect(done).toMatchObject({ status: "cancelled", report: { status: "cancelled", error: { kind: "cancelled" } } });
    expect(cancels).toBe(1);
    expect(released).toBe(1);
    expect(table.cancel("op_1")).toBe(false);
    expect(table.get("nope")).toBeNull();
    expect(await table.wait("nope", 10)).toBeNull();
    // finished entries stay readable for an hour
    clock.advance(KEEP_FINISHED_MS - 1);
    expect(table.get("op_1")).not.toBeNull();
    clock.advance(1);
    expect(table.get("op_1")).toBeNull();
    // at most 50 finished entries (the oldest go first); running ones are never dropped
    table.track(
      {
        operationId: "op_run",
        kind: "csv_import",
        done: new Promise(() => undefined),
        cancel: () => true,
        events: () => [],
      },
      () => undefined,
    );
    for (let i = 0; i < MAX_FINISHED + 10; i++) {
      clock.advance(1);
      table.track(
        {
          operationId: `op_f${i}`,
          kind: "csv_import",
          done: Promise.resolve({ report: emptyReport("succeeded"), value: { i } }),
          cancel: () => false,
          events: () => [],
        },
        () => undefined,
      );
      await table.wait(`op_f${i}`, 1_000);
    }
    expect(table.get("op_f0")).toBeNull();
    expect(table.get(`op_f${MAX_FINISHED + 9}`)).toMatchObject({ status: "succeeded", value: { i: MAX_FINISHED + 9 } });
    expect(table.get("op_run")?.status).toBe("running");
    table.cancelAll();
  });
});
