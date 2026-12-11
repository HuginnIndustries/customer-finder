// A05 MS21c — the 19 local write tools of §8.2 one by one (spec-M51): a happy path and the main refusal per tool, the
// §5 batch shape (per-item results, a partial failure is not `isError`, whole-call errors are), agent marking
// (`created_via` / `field_sources` = agent, evidence URLs, §9.1 / §9.3 / §9.6), T-MCP-26 (prospects_create dedupe →
// per-item duplicate + existingId), csv_import as an operation with `waitMs`, `operation_get` / `operation_cancel` on
// the shell's operation table, and every result checked against the advertised outputSchema with the text block
// equal to structuredContent (T-MCP-08 extended to the write tools). In-process harness, offline.
import type { Tool } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { CSV_VALUE_IDS_MAX } from "../../src/agent/write-tools.js";
import {
  blockOf,
  MCP_SECRET,
  McpHarness,
  type SeededPipeline,
  seedPipeline,
  type ToolCall,
  validateJson,
  writeCsvList,
} from "../testkit/mcp.js";

const live: McpHarness[] = [];
afterEach(async () => {
  for (const h of live.splice(0)) await h.dispose();
});

type Item = Record<string, unknown>;
type Res = { index: number; ok: boolean; value?: Item; error?: Item };

interface Env {
  h: McpHarness;
  ids: SeededPipeline;
  tools: Map<string, Tool>;
  /** Calls a tool and checks the result against its advertised output schema and the text block. */
  call(name: string, args: Item): Promise<ToolCall>;
  /** A batch call that must not be a whole-call error; returns its per-item results. */
  batch(name: string, args: Item): Promise<{ r: ToolCall; results: Res[] }>;
  get(
    id: number,
    includeTrashed?: boolean,
  ): Promise<Item & { prospect: Item; contacts: Item[]; outreach: Item[]; sources: Item[] }>;
}

async function seeded(): Promise<Env> {
  const h = new McpHarness();
  live.push(h);
  const ids = await h.seed(seedPipeline);
  const client = await h.connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t] as const));
  const call = async (name: string, args: Item) => {
    const r = await h.call(name, args);
    const v = validateJson((tools.get(name) as Tool).outputSchema as Item, r.sc);
    expect(v, `${name}: ${JSON.stringify(r.sc).slice(0, 300)}`).toEqual({ valid: true });
    expect(blockOf(r.text).value).toEqual(r.sc);
    return r;
  };
  const batch = async (name: string, args: Item) => {
    const r = await call(name, args);
    expect(r.isError, `${name}: ${JSON.stringify(r.sc).slice(0, 300)}`).toBe(false);
    const results = r.data.results as Res[];
    expect(results.map((x) => x.index)).toEqual(results.map((_, i) => i));
    expect(r.data.succeeded).toBe(results.filter((x) => x.ok).length);
    expect(r.data.failed).toBe(results.filter((x) => !x.ok).length);
    return { r, results };
  };
  const get = async (id: number, includeTrashed = false) => {
    const r = await h.ok("prospects_get", { ids: [id], includeTrashed });
    return (r.data.items as Item[])[0] as Item & {
      prospect: Item;
      contacts: Item[];
      outreach: Item[];
      sources: Item[];
    };
  };
  return { h, ids, tools, call, batch, get };
}

describe("MS21c MCP local write tools (§8.2)", () => {
  it("prospects_set_status: per-item results; unknown and trashed prospects fail alone; a bad status fails the call", async () => {
    const e = await seeded();
    await e.h.seed((app) => {
      app.pipeline.create({ name: "To Be Trashed" });
      app.trash.trash(app.pipeline.list({ q: "To Be Trashed" })[0]?.id as number);
    });
    const trashed = (await e.h.seed((app) => app.pipeline.list({ trashed: "only" })))[0]?.id as number;
    const { r, results } = await e.batch("prospects_set_status", {
      items: [
        { id: e.ids.manual, status: "contacted" },
        { id: 9999, status: "lost" },
        { id: trashed, status: "qualified" },
        { id: e.ids.osm, status: "qualified" },
      ],
    });
    expect(r.data).toMatchObject({ succeeded: 2, failed: 2 });
    expect(results[0]).toEqual({ index: 0, ok: true, value: { id: e.ids.manual, status: "contacted" } });
    expect(results[1]?.error).toMatchObject({ kind: "not_found", exitCode: 1, httpStatus: 404 });
    expect(results[2]?.error).toMatchObject({ kind: "conflict", exitCode: 1, httpStatus: 409 });
    expect((await e.get(e.ids.osm)).prospect.status).toBe("qualified");
    const bad = await e.call("prospects_set_status", { items: [{ id: e.ids.manual, status: "won" }] });
    expect(bad.isError).toBe(true);
    expect(bad.error).toMatchObject({ kind: "validation", exitCode: 2, fields: [{ path: "items.0.status" }] });
    expect((await e.get(e.ids.manual)).prospect.status).toBe("contacted");
  });

  it("T-MCP-26 prospects_create: created_via agent, field_sources agent, evidence; a dedupe hit is a per-item duplicate + existingId", async () => {
    const e = await seeded();
    const { r, results } = await e.batch("prospects_create", {
      items: [
        {
          name: "Agent Gym",
          type: "business",
          location: "Emporia, KS",
          website: "https://Gym.example",
          mainEmail: "Info@Gym.example",
          evidenceUrl: "https://gym.example/about",
        },
        { name: "Manual Bakery", website: "https://bakery.example" },
        { name: "Plain Org", mainEmail: "not an email" },
        { name: "Plain Org" },
      ],
    });
    expect(r.data).toMatchObject({ succeeded: 2, failed: 2 });
    expect(results[1]?.error).toMatchObject({
      kind: "duplicate",
      exitCode: 1,
      httpStatus: 409,
      details: { existingId: e.ids.manual },
    });
    expect(results[2]?.error).toMatchObject({ kind: "validation", exitCode: 2, fields: [{ path: "mainEmail" }] });
    const gym = (results[0]?.value as { prospect: Item } | undefined)?.prospect ?? {};
    expect(gym).toMatchObject({
      name: "Agent Gym",
      type: "business",
      provenance: "manual",
      mainEmail: "info@gym.example",
    });
    expect(r.sc.untrusted).toEqual(
      expect.arrayContaining(["/results/*/value/prospect/name", "/results/*/value/prospect/website"]),
    );
    expect(r.sc.attribution).toEqual([]);
    const d = await e.get(gym.id as number);
    expect(d.prospect).toMatchObject({
      createdVia: "agent",
      fieldSources: { name: "agent", type: "agent", location: "agent", website: "agent", main_email: "agent" },
    });
    expect(d.sources).toEqual([
      expect.objectContaining({ url: "https://gym.example/about", kind: "page", provider: "agent" }),
    ]);
    expect(String(d.sources[0]?.title)).toMatch(/website/);
    const plain = (results[3]?.value as { prospect: Item } | undefined)?.prospect ?? {};
    expect((await e.get(plain.id as number)).prospect).toMatchObject({
      createdVia: "agent",
      type: "other",
      fieldSources: { name: "agent" },
    });
    // §11 T3: an agent-planted website is flagged by plan like an agent-edited one
    const plan = await e.h.ok("plan", { action: "contacts_find", prospectId: gym.id });
    expect((plan.data.warnings as string[]).join("\n")).toMatch(/set by an MCP client/);
    // a status or an unknown field is an argument error of the whole call
    const bad = await e.call("prospects_create", { items: [{ name: "X", status: "new" }] });
    expect(bad.error).toMatchObject({ kind: "validation", exitCode: 2 });
  });

  it("prospects_update: name overwrites the display name, field_sources agent / cleared, evidence, per-item refusals", async () => {
    const e = await seeded();
    const before = (await e.get(e.ids.osm)).prospect;
    expect((before.fieldSources as Item).name).toBe("osm_extract");
    const { r, results } = await e.batch("prospects_update", {
      items: [
        {
          id: e.ids.osm,
          fields: { name: "Community Church of Emporia", mainEmail: "Office@Church.example", website: null },
          evidenceUrl: "https://church.example/contact",
        },
        { id: e.ids.manual, fields: { mainEmail: "not an email" } },
        { id: 9999, fields: { address: "1 Main St" } },
        { id: e.ids.manual, fields: {}, evidenceUrl: "https://bakery.example/menu" },
      ],
    });
    expect(r.data).toMatchObject({ succeeded: 2, failed: 2 });
    const v = results[0]?.value as { prospect: Item; changed: string[] };
    expect(v.prospect).toMatchObject({ name: "Community Church of Emporia", mainEmail: "office@church.example" });
    expect(v.changed).toEqual(expect.arrayContaining(["name", "mainEmail"]));
    expect(results[1]?.error).toMatchObject({ kind: "validation", fields: [{ path: "mainEmail" }] });
    expect(results[2]?.error).toMatchObject({ kind: "not_found" });
    expect(results[3]?.value).toMatchObject({ changed: [] });
    const after = await e.get(e.ids.osm);
    const fs = after.prospect.fieldSources as Item;
    expect(fs).toMatchObject({ name: "agent", main_email: "agent" });
    expect(fs.website).toBeUndefined();
    expect(after.prospect.website).toBeNull();
    expect(after.sources).toEqual(
      expect.arrayContaining([expect.objectContaining({ url: "https://church.example/contact", provider: "agent" })]),
    );
    // the source / legal name stays on the record link; records_search still finds the record behind the prospect
    expect((after.records as Item[])[0]).toMatchObject({ sourceKey: "node/1002" });
    const rec = (await e.h.ok("records_search", { q: "Example Community Church" })).data.items as Item[];
    expect(rec[0]?.linkedProspectId).toBe(e.ids.osm);
    // OSM-backed: the result carries the ODbL attribution
    expect((r.sc.attribution as Item[]).map((a) => a.source)).toEqual(["osm_extract"]);
    // status / notes are not prospects_update fields; an item with nothing to do is refused
    for (const fields of [{ status: "new" }, { notes: "x" }]) {
      const bad = await e.call("prospects_update", { items: [{ id: e.ids.manual, fields }] });
      expect(bad.error).toMatchObject({ kind: "validation", exitCode: 2 });
    }
    const empty = await e.call("prospects_update", { items: [{ id: e.ids.manual, fields: {} }] });
    expect(empty.error).toMatchObject({ kind: "validation", fields: [{ path: "items.0.fields" }] });
  });

  it("notes_append / notes_replace: atomic append with the separator, the 10 000 refusal, replace counts as destructive", async () => {
    const e = await seeded();
    // the stored note (prospects_get shows it redacted: the seeded secret is in it)
    const before = `call back after 3pm; the key is ${MCP_SECRET}`;
    const big = "x".repeat(5_000);
    const { results } = await e.batch("notes_append", {
      items: [
        { id: e.ids.manual, text: "Called; follow up Friday" },
        { id: e.ids.manual, text: big },
        { id: e.ids.manual, text: big },
        { id: 9999, text: "x" },
      ],
    });
    expect(results.map((x) => x.ok)).toEqual([true, true, false, false]);
    expect(results[0]?.value).toEqual({ id: e.ids.manual, notesLength: before.length + 2 + 24 });
    expect(results[2]?.error).toMatchObject({ kind: "validation", message: expect.stringMatching(/10 000/) });
    const p = (await e.get(e.ids.manual)).prospect;
    expect(String(p.notes)).toContain("\n\nCalled; follow up Friday\n\nxxx");
    expect((p.fieldSources as Item).notes).toBe("agent");
    expect((await e.call("notes_append", { items: [{ id: e.ids.manual, text: `${big}x` }] })).error).toMatchObject({
      kind: "validation",
      fields: [{ path: "items.0.text" }],
    });
    const limits = e.h.handle?.shell.limits;
    expect(limits?.destructiveInWindow).toBe(0);
    const rep = await e.batch("notes_replace", {
      items: [
        { id: e.ids.manual, notes: null },
        { id: e.ids.osm, notes: "fresh" },
        { id: 9999, notes: "x" },
      ],
    });
    expect(rep.results.map((x) => x.value ?? x.error?.kind)).toEqual([
      { id: e.ids.manual, notesLength: 0 },
      { id: e.ids.osm, notesLength: 5 },
      "not_found",
    ]);
    expect((await e.get(e.ids.manual)).prospect.notes).toBeNull();
    // two destructive items kept, the failed one given back
    expect(limits?.destructiveInWindow).toBe(2);
  });

  it("contacts_add / update / set_primary / remove: agent contacts, sourceUrl, duplicates, detached drafts", async () => {
    const e = await seeded();
    const add = await e.batch("contacts_add", {
      items: [
        {
          prospectId: e.ids.manual,
          name: "Sam Agent",
          title: "Manager",
          email: "Sam@Bakery.example",
          notes: `seen on the team page ${MCP_SECRET}`,
          sourceUrl: "bakery.example/team",
        },
        { prospectId: e.ids.manual, name: "Pat Baker", email: "pat@bakery.example" },
        { prospectId: e.ids.manual, name: "Bad Source", sourceUrl: "ftp://files.example/a" },
        { prospectId: 9999, name: "Nobody" },
      ],
    });
    const sam = add.results[0]?.value as Item;
    expect(sam).toMatchObject({
      prospectId: e.ids.manual,
      name: "Sam Agent",
      email: "sam@bakery.example",
      provenance: "manual",
      createdVia: "agent",
      verified: false,
      isPrimary: false,
      sourceUrl: "https://bakery.example/team",
      notes: "seen on the team page ***",
    });
    expect(add.results[1]?.error).toMatchObject({ kind: "duplicate", details: { existingId: e.ids.contactId } });
    expect(add.results[2]?.error).toMatchObject({ kind: "validation", fields: [{ path: "sourceUrl" }] });
    expect(add.results[3]?.error).toMatchObject({ kind: "not_found" });
    expect(add.r.sc.untrusted).toEqual(expect.arrayContaining(["/results/*/value/name", "/results/*/value/email"]));
    expect(JSON.stringify(add.r.sc)).not.toContain(MCP_SECRET);
    const upd = await e.batch("contacts_update", {
      items: [
        { contactId: sam.id, title: "Owner", phone: "+1 620 555 0199" },
        { contactId: 9999, name: "Y" },
      ],
    });
    expect(upd.results[0]?.value).toMatchObject({ title: "Owner", phone: "+1 620 555 0199", createdVia: "agent" });
    expect(upd.results[1]?.error).toMatchObject({ kind: "not_found" });
    expect((await e.call("contacts_update", { items: [{ contactId: sam.id }] })).error).toMatchObject({
      kind: "validation",
    });
    const primary = await e.call("contacts_set_primary", { contactId: sam.id });
    expect(primary.isError).toBe(false);
    expect((primary.data.contact as Item).isPrimary).toBe(true);
    expect((await e.call("contacts_set_primary", { contactId: 9999 })).error).toMatchObject({ kind: "not_found" });
    const rm = await e.batch("contacts_remove", { contactIds: [e.ids.contactId, 9999] });
    expect(rm.results[0]?.value).toEqual({ contactId: e.ids.contactId, detachedDrafts: 1 });
    expect(rm.results[1]?.error).toMatchObject({ kind: "not_found" });
    const d = await e.get(e.ids.manual);
    expect(d.contacts.map((c) => c.name)).toEqual(["Sam Agent"]);
    expect(d.outreach[0]).toMatchObject({
      contactId: null,
      recipientName: "Pat Baker",
      recipientEmail: "pat@bakery.example",
    });
  });

  it("outreach_save / update / mark: agent drafts (origin manual, drafted, snapshot), SM3 refusals per item", async () => {
    const e = await seeded();
    const save = await e.batch("outreach_save", {
      items: [
        {
          prospectId: e.ids.manual,
          subject: "Banner for the bakery",
          body: "Hi Pat, …",
          contactId: e.ids.contactId,
          promptVersion: "outreach@2",
        },
        { prospectId: 9999, body: "x" },
        { prospectId: e.ids.manual, body: "x", contactId: 9999 },
      ],
    });
    const draft = save.results[0]?.value as Item;
    expect(draft).toMatchObject({
      status: "drafted",
      origin: "manual",
      createdVia: "agent",
      promptVersion: "outreach@2",
      recipientName: "Pat Baker",
      recipientEmail: "pat@bakery.example",
    });
    expect(save.results.slice(1).map((x) => x.error?.kind)).toEqual(["not_found", "not_found"]);
    expect(save.r.sc.untrusted).toEqual(expect.arrayContaining(["/results/*/value/body", "/results/*/value/subject"]));
    expect((await e.call("outreach_save", { items: [{ prospectId: e.ids.manual }] })).error).toMatchObject({
      kind: "validation",
    });
    const upd = await e.batch("outreach_update", { items: [{ outreachId: draft.id, body: "Edited by the agent" }] });
    expect(upd.results[0]?.value).toMatchObject({ body: "Edited by the agent", subject: "Banner for the bakery" });
    const mark = await e.batch("outreach_mark", {
      items: [
        { outreachId: draft.id, status: "sent" },
        { outreachId: e.ids.outreachId, status: "replied" },
      ],
    });
    expect(mark.results[0]?.value).toMatchObject({ id: draft.id, status: "sent", sentAt: expect.any(String) });
    expect(mark.results[1]?.error).toMatchObject({ kind: "conflict" });
    const late = await e.batch("outreach_update", {
      items: [
        { outreachId: draft.id, subject: "Too late" },
        { outreachId: draft.id, notes: "they called back" },
      ],
    });
    expect(late.results[0]?.error).toMatchObject({ kind: "conflict" });
    expect(late.results[1]?.value).toMatchObject({ notes: "they called back" });
    expect(e.h.agent.attempts).toEqual([]);
  });

  it("prospects_merge: the dry run reads only and costs nothing; a merge moves, trashes and counts; per-item refusals", async () => {
    const e = await seeded();
    const shell = e.h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const opens = shell.slot.opens;
    const dry = await e.batch("prospects_merge", {
      items: [{ keepId: e.ids.manual, mergeId: e.ids.osm }],
      dryRun: true,
    });
    expect(dry.results[0]?.value).toMatchObject({ keepId: e.ids.manual, mergeId: e.ids.osm, dryRun: true });
    expect(shell.slot.opens).toBe(opens); // a read App, not the write slot
    expect(shell.limits.destructiveInWindow).toBe(0);
    expect((await e.get(e.ids.osm)).prospect.deletedAt).toBeNull();
    const merged = await e.batch("prospects_merge", {
      items: [
        { keepId: e.ids.manual, mergeId: e.ids.osm },
        { keepId: e.ids.manual, mergeId: e.ids.osm },
        { keepId: e.ids.manual, mergeId: e.ids.manual },
      ],
    });
    const rep = merged.results[0]?.value as Item & { moved: Item; conflicts: Item[] };
    expect(rep).toMatchObject({ dryRun: false, moved: { records: 1 } });
    expect(rep.conflicts.map((c) => c.field)).toContain("name");
    expect(merged.results[1]?.error).toMatchObject({ kind: "conflict" });
    expect(merged.results[2]?.error).toMatchObject({ kind: "validation" });
    expect(merged.r.sc.untrusted).toEqual(
      expect.arrayContaining(["/results/*/value/conflicts/*/kept", "/results/*/value/conflicts/*/dropped"]),
    );
    expect((merged.r.sc.attribution as Item[]).map((a) => a.licence)).toEqual(["ODbL-1.0"]);
    expect(shell.limits.destructiveInWindow).toBe(1);
    const keeper = await e.get(e.ids.manual);
    expect((keeper.records as Item[]).map((l) => l.role)).toEqual(["merged"]);
    expect((keeper.prospect.fieldSources as Item).notes).toBe("agent");
    expect((await e.get(e.ids.osm, true)).prospect.deletedAt).not.toBeNull();
  });

  it("prospects_trash / prospects_restore: reversible, per-item refusals, only trash counts as destructive", async () => {
    const e = await seeded();
    const limits = e.h.handle?.shell.limits;
    const t = await e.batch("prospects_trash", { ids: [e.ids.osm, 9999, e.ids.osm] });
    expect(t.results.map((x) => x.value ?? x.error?.kind)).toEqual([{ id: e.ids.osm }, "not_found", "conflict"]);
    expect(limits?.destructiveInWindow).toBe(1);
    expect((await e.h.ok("prospects_get", { ids: [e.ids.osm] })).data.missing).toEqual([e.ids.osm]);
    const r = await e.batch("prospects_restore", { ids: [e.ids.osm, e.ids.manual] });
    expect(r.results.map((x) => x.value ?? x.error?.kind)).toEqual([{ id: e.ids.osm }, "conflict"]);
    expect((await e.get(e.ids.osm)).prospect.deletedAt).toBeNull();
    expect(limits?.destructiveInWindow).toBe(1);
  });

  it("records_promote: the CLI's records add — new prospects, duplicate with existingId, unknown records and types", async () => {
    const e = await seeded();
    const schools = (await e.h.ok("records_search", { typeIds: ["school"], limit: 200 })).data.items as Item[];
    const free = schools.filter((s) => s.linkedProspectId === null);
    expect(free.length).toBeGreaterThan(1);
    const church = (
      (await e.h.ok("records_search", { q: "Example Community Church" })).data.items as Item[]
    )[0] as Item;
    const { r, results } = await e.batch("records_promote", { recordIds: [free[0]?.id, church.id, 999_999] });
    expect(results[0]?.value).toEqual({ recordId: free[0]?.id, prospectId: expect.any(Number) });
    expect(results[1]?.error).toMatchObject({ kind: "duplicate", details: { existingId: e.ids.osm } });
    expect(results[2]?.error).toMatchObject({ kind: "not_found" });
    expect((r.sc.attribution as Item[]).map((a) => a.source)).toEqual(["osm_extract"]);
    const typed = await e.batch("records_promote", { recordIds: [free[1]?.id], type: "nope" });
    expect(typed.results[0]?.error).toMatchObject({ kind: "validation", fields: [{ path: "type" }] });
  });

  it("csv_import: dry run by default; commit runs as an operation within waitMs; re-import needs confirmation", async () => {
    const e = await seeded();
    const shell = e.h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const file = writeCsvList(e.h.base, 5);
    const dry = await e.call("csv_import", { path: file });
    expect(dry.isError).toBe(false);
    expect(dry.data).toMatchObject({
      dryRun: true,
      onDuplicate: "skip",
      matches: [],
      mapping: { name: "name", website: "website", city: "city", state: "state", zip: "zip" },
    });
    expect((dry.data.preview as { rows: string[][] }).rows).toHaveLength(5);
    expect((dry.sc.warnings as string[]).at(-1)).toMatch(/Dry run/);
    expect(dry.sc.untrusted).toEqual(
      expect.arrayContaining(["/preview/rows/*/*", "/preview/headers/*", "/matches/*/name"]),
    );
    expect(((await e.h.ok("app_status")).data.counts as Item).new).toBe(2);
    expect(shell.slot.opens).toBe(0); // the dry run used a read App
    const commit = await e.call("csv_import", { path: file, dryRun: false, type: "business" });
    expect(commit.isError).toBe(false);
    const op = commit.data.operation as Item & { report: Item; value: Item & { created: number[] } };
    expect(op).toMatchObject({ kind: "csv_import", status: "succeeded", operationId: expect.any(String) });
    expect(op.value.created).toHaveLength(5);
    expect(op.value.idsTruncated).toBe(false);
    expect((op.report.counts as Item).created).toBe(5);
    expect((op.progress as Item[]).at(-1)).toMatchObject({ event: "done" });
    const list = (await e.h.ok("prospects_list", { q: "CSV Org" })).data.items as Item[];
    expect(list).toHaveLength(5);
    expect(list[0]).toMatchObject({ provenance: "user_list", type: "business" });
    // the operation's hold was released with its end: no lock held between calls
    await new Promise((r) => setTimeout(r, 0));
    expect(shell.slot.isOpen).toBe(false);
    // the same file again needs confirmReimport (needs_confirmation, exit 2)
    const again = await e.call("csv_import", { path: file, dryRun: false });
    expect(again.error).toMatchObject({
      kind: "needs_confirmation",
      exitCode: 2,
      details: { previousRunId: expect.any(Number) },
    });
    const confirmed = await e.call("csv_import", { path: file, dryRun: false, confirmReimport: true });
    expect((confirmed.data.operation as { value: Item }).value).toMatchObject({ created: [], skipped: 5 });
    // type and typeColumn together are an argument error; an unknown saved mapping is not_found
    expect((await e.call("csv_import", { path: file, type: "business", typeColumn: "city" })).error).toMatchObject({
      kind: "validation",
    });
    expect((await e.call("csv_import", { path: file, mapping: "nope" })).error).toMatchObject({ kind: "not_found" });
    expect(CSV_VALUE_IDS_MAX).toBe(200);
  });

  it("csv_import waitMs 0 returns the running handle; operation_get finishes it; operation_cancel is idempotent", async () => {
    const e = await seeded();
    const shell = e.h.handle?.shell;
    if (!shell) throw new Error("no shell");
    const file = writeCsvList(e.h.base, 50);
    const started = await e.call("csv_import", { path: file, dryRun: false, waitMs: 0 });
    const op = started.data.operation as Item;
    expect(op).toMatchObject({ status: "running", kind: "csv_import" });
    // the write slot is held for the running operation
    expect(shell.slot.isOpen).toBe(true);
    const got = await e.call("operation_get", { operationId: op.operationId, waitMs: 20_000 });
    expect(got.isError).toBe(false);
    expect(got.data).toMatchObject({ status: "succeeded", operationId: op.operationId });
    await new Promise((r) => setTimeout(r, 0));
    expect(shell.slot.isOpen).toBe(false);
    // cancelling a finished operation returns its final state (idempotent), an unknown handle is not_found
    const cancel = await e.call("operation_cancel", { operationId: op.operationId });
    expect(cancel.isError).toBe(false);
    expect(cancel.data).toMatchObject({ status: "succeeded" });
    const unknown = await e.call("operation_cancel", { operationId: "op_unknown" });
    expect(unknown.error).toMatchObject({
      kind: "not_found",
      exitCode: 1,
      message: expect.stringMatching(/plan again/),
    });
    // a running import cancelled at once: cancelled (or, if it already won the race, succeeded) — never left running
    const second = writeCsvList(e.h.base, 400, "second.csv");
    const s2 = (await e.call("csv_import", { path: second, dryRun: false, waitMs: 0 })).data.operation as Item;
    const c2 = await e.call("operation_cancel", { operationId: s2.operationId });
    expect(["cancelled", "succeeded"]).toContain((c2.data as Item).status);
    const final = await e.call("operation_get", { operationId: s2.operationId });
    if ((c2.data as Item).status === "cancelled") {
      expect(final.isError).toBe(true);
      expect(final.error).toMatchObject({ kind: "cancelled", exitCode: 130, operationId: s2.operationId });
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(shell.slot.isOpen).toBe(false);
    expect(shell.operations.running).toBe(0);
  });
});
