// A05 MS21d — operations of the egress tools (spec-M51; §3, §7.5, D055): T-MCP-18 (`waitMs` past → a running handle with
// the slot held; `operation_get` finishes it; cancelling the call that started an operation cancels the operation —
// CLI SIGINT parity; cancelling an `operation_get` only stops the wait; the table is bounded: 50 finished / 1 h,
// running ones never dropped; `notifications/progress` only for a request with a `progressToken`, carrying step names
// and counts only) and the result attribution of discover (ODbL for OSM-backed prospects). In-process harness; every
// network answer comes from the harness MockAgent.
import { afterEach, describe, expect, it, vi } from "vitest";
import { KEEP_FINISHED_MS, MAX_FINISHED, OperationTable } from "../../src/mcp/operations.js";
import { progressMessage } from "../../src/mcp/server.js";
import { emptyReport, type OperationResult, type ProgressEvent } from "../../src/services/operations/index.js";
import { FakeClock } from "../testkit/fake-clock.js";
import { McpHarness, NOMINATIM_FIXTURE, NOMINATIM_ORIGIN, seedPipeline } from "../testkit/mcp.js";

type Item = Record<string, unknown>;

const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});

/** A Nominatim on the harness spy that answers after `delayMs` (a slow operation). */
function slowNominatim(h: McpHarness, delayMs: number): void {
  h.agent
    .get(NOMINATIM_ORIGIN)
    .intercept({ path: (p) => p.startsWith("/search?"), method: "GET" })
    .reply(200, NOMINATIM_FIXTURE, { headers: { "content-type": "application/json" } })
    .delay(delayMs)
    .persist();
}

async function allowHarness(delayMs = 1_500): Promise<McpHarness> {
  const h = new McpHarness();
  live.push(h);
  slowNominatim(h, delayMs);
  await h.connect({ egress: "allow" });
  return h;
}

const GEOCODE = { action: "geocode", text: "Emporia, KS" };

describe("MS21d T-MCP-18 operations", () => {
  it("waitMs past → a running handle (slot held); operation_get finishes it with the value and attribution", async () => {
    const h = await allowHarness();
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    expect(started.isError, JSON.stringify(started.sc)).toBe(false);
    expect(started.data).toMatchObject({ kind: "geocode", status: "running", progress: [] });
    expect(started.data.operationId).toEqual(expect.any(String));
    expect(started.data.value).toBeUndefined();
    // the write slot (and the lock) is held through the operation (§4)
    expect(shell.slot.isOpen).toBe(true);
    const done = await h.call("operation_get", { operationId: started.data.operationId as string, waitMs: 20_000 });
    expect(done.isError, JSON.stringify(done.sc)).toBe(false);
    expect(done.data).toMatchObject({ status: "succeeded", operationId: started.data.operationId });
    expect((done.data.value as { candidates: unknown[] }).candidates.length).toBeGreaterThan(0);
    expect((done.sc.attribution as Item[]).map((a) => a.source)).toEqual(["nominatim"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(shell.slot.isOpen).toBe(false);
    // waitMs bounds (§7.5): at most 100 000
    const t = await h.planToken(GEOCODE);
    expect((await h.call("geocode", { planToken: t, waitMs: 100_001 })).error).toMatchObject({
      kind: "validation",
      fields: [expect.objectContaining({ path: "waitMs" })],
    });
    expect((await h.call("operation_get", { operationId: "x", waitMs: -1 })).error).toMatchObject({
      kind: "validation",
    });
  });

  it("cancelling the call that started an operation cancels the operation (CLI SIGINT parity)", async () => {
    const h = await allowHarness(5_000);
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const ac = new AbortController();
    const call = h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 30_000 }, h.client, {
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(shell.operations.running).toBe(1));
    ac.abort();
    await expect(call).rejects.toThrow();
    // the client sent notifications/cancelled; the operation ends cancelled and the slot is released
    expect(h.sent.some((m) => "method" in m && m.method === "notifications/cancelled")).toBe(true);
    await vi.waitFor(() => expect(shell.operations.states().map((s) => s.status)).toEqual(["cancelled"]));
    await vi.waitFor(() => expect(shell.slot.isOpen).toBe(false));
    const [state] = shell.operations.states();
    const got = await h.call("operation_get", { operationId: state?.operationId as string });
    expect(got.error).toMatchObject({ kind: "cancelled", exitCode: 130, operationId: state?.operationId });
  });

  it("cancelling an operation_get only stops the wait; the operation runs on", async () => {
    const h = await allowHarness(1_500);
    const shell = h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const started = await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 0 });
    const id = started.data.operationId as string;
    const ac = new AbortController();
    const wait = h.call("operation_get", { operationId: id, waitMs: 30_000 }, h.client, { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await expect(wait).rejects.toThrow();
    expect(shell.operations.get(id)?.status).toBe("running");
    const done = await h.call("operation_get", { operationId: id, waitMs: 20_000 });
    expect(done.data).toMatchObject({ status: "succeeded" });
  });

  it("notifications/progress only when the request carries a progressToken; step names and counts only", async () => {
    const h = await allowHarness(10);
    const progressOnWire = () =>
      h.wire.filter((m) => "method" in m && m.method === "notifications/progress") as unknown as {
        params: { progressToken: unknown; progress: number; message?: string };
      }[];
    // no progressToken: no notification
    await h.call("geocode", { planToken: await h.planToken(GEOCODE), waitMs: 20_000 });
    expect(progressOnWire()).toEqual([]);
    // with a progressToken (the SDK client sets one for onprogress): the operation's events arrive (another text: an
    // identical one is served from the process-wide cache before anyone could listen, review R2)
    const seen: { progress: number; message?: string }[] = [];
    const other = { action: "geocode", text: "Emporia, Kansas" };
    const r = await h.call("geocode", { planToken: await h.planToken(other), waitMs: 20_000 }, h.client, {
      onprogress: (p) => seen.push(p),
    });
    expect(r.isError).toBe(false);
    const wire = progressOnWire();
    expect(wire.length).toBeGreaterThan(0);
    for (const n of wire) expect(n.params.message).toMatch(/^[a-z_]+( [A-Za-z_]+=-?\d+(\.\d+)?)*$/);
    expect(seen.some((p) => p.message === "done")).toBe(true);
    // the message builder: numeric data only — never a URL, a name or a region string
    const e: ProgressEvent = {
      seq: 3,
      at: "2026-10-06T08:00:00.000Z",
      event: "fetching",
      data: { url: "https://bakery.example/team", i: 2, n: 7, region: "north-america/us/kansas" },
    };
    expect(progressMessage(e)).toBe("fetching i=2 n=7");
    expect(progressMessage({ seq: 1, at: e.at, event: "extracting" })).toBe("extracting");
  });

  it("discover (zero-destination, sources mode) carries the ODbL attribution of the OSM-backed prospects it saved", async () => {
    const h = new McpHarness();
    live.push(h);
    await h.seed(async (app) => {
      await seedPipeline(app);
      app.settings.update((c) => {
        c.budgets.enrichmentLookups = 0;
      });
    });
    await h.connect({ egress: "ask" });
    const p = await h.planToken({ action: "discover", location: "Emporia, KS", types: ["school"] });
    const r = await h.call("discover", { planToken: p, waitMs: 30_000 });
    expect(r.isError, JSON.stringify(r.sc).slice(0, 400)).toBe(false);
    const v = r.data.value as { runId: number; prospectIds: number[] };
    expect(v.runId).toEqual(expect.any(Number));
    expect(v.prospectIds.length).toBeGreaterThan(0);
    expect((r.sc.attribution as Item[]).find((a) => a.source === "osm_extract")).toMatchObject({ licence: "ODbL-1.0" });
    expect(h.agent.attempts).toEqual([]);
  });

  it("the table is bounded: 50 finished entries / 1 h; running entries are never dropped; follow-up and attribution hooks", async () => {
    const clock = new FakeClock();
    const table = new OperationTable(() => clock.now().getTime());
    const finishers: ((r: OperationResult<unknown>) => void)[] = [];
    const track = (id: string, extra: Partial<Parameters<OperationTable["track"]>[0]> = {}) =>
      table.track(
        {
          operationId: id,
          kind: "geocode",
          done: new Promise((r) => finishers.push(r)),
          cancel: () => false,
          events: () => [],
          ...extra,
        },
        () => undefined,
      );
    const running = track("op_running");
    expect(running.status).toBe("running");
    for (let i = 0; i < MAX_FINISHED + 5; i++) {
      track(`op_${i}`);
      finishers.at(-1)?.({ report: emptyReport("succeeded") });
      await new Promise((r) => setTimeout(r, 0));
      clock.advance(1);
    }
    expect(table.size).toBe(MAX_FINISHED + 1);
    expect(table.get("op_0")).toBeNull();
    expect(table.get(`op_${MAX_FINISHED + 4}`)).toMatchObject({ status: "succeeded" });
    clock.advance(KEEP_FINISHED_MS);
    expect(table.size).toBe(1);
    expect(table.get("op_running")).toMatchObject({ status: "running" });
    // follow-up token + attribution hooks run at settle
    track("op_follow", {
      followUp: (r) => (r.report.status === "needs_confirmation" ? "pln_follow" : undefined),
      attribution: () => [{ source: "osm_extract", text: "t", url: null, licence: "ODbL-1.0", data_timestamp: null }],
    });
    finishers.at(-1)?.({ report: emptyReport("needs_confirmation"), value: { sourceId: "osm_extract", runs: [] } });
    await new Promise((r) => setTimeout(r, 0));
    expect(table.get("op_follow")).toMatchObject({ status: "needs_confirmation", followUpPlanToken: "pln_follow" });
    expect(table.attribution("op_follow").map((a) => a.source)).toEqual(["osm_extract"]);
  });
});
