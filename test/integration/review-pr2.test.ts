// PR #2 review fixes at the service level (over a real SQLite store and the testkit fakes), for every shell:
// - T-PIPE-12 (P2-2) ContactsService.update clears `verified` when the email or phone changes (CLI, web and MCP alike)
//   and every edit path records the editor's shell in `updated_via` (prospects, contacts, outreach, merges); P2-8: a
//   promote with createdVia agent;
// - T-DB-10 (P2-2) migration 0004 `updated_via` on a v3 database; T-EXP-09 `updated_via` in the exports;
// - T-MRG-08 (P2-4) a field a merge fills from an agent-created prospect is recorded as agent (OSM keeps its source);
// - T-SET-14 / T-CLI-10 (P2-1, D077) the `mcp.importDirs` setting: absolute, normalised, ≤ 20; set with the CLI.
// The tests use literals, not the fix's new exports, so they fail on b89dc6e on the behaviour, not on an import.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parse } from "csv-parse/sync";
import { afterEach, describe, expect, it } from "vitest";
import { loadMigrations, openSqlite } from "../../src/adapters/sqlite/index.js";
import type { NewProspect } from "../../src/ports/store.js";
import { CONTACT_CSV_COLUMNS } from "../../src/services/export/index.js";
import { validateConfig } from "../../src/services/settings/index.js";
import { CliHarness } from "../testkit/cli.js";
import { seedRecords } from "../testkit/seed-records.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

type Item = Record<string, unknown>;

const live: TestServices[] = [];
const dirs: string[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  for (const t of live.splice(0)) t.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function services(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  return t;
}
/** The `updatedVia` of a row as the store reads it (undefined on b89dc6e: no such column). */
const via = (row: unknown) => (row as { updatedVia?: unknown } | null)?.updatedVia;

function prospectRow(over: Partial<NewProspect> = {}): NewProspect {
  return {
    name: "Agent Row",
    type: "other",
    location: "Emporia, KS",
    description: null,
    eventName: null,
    eventDate: null,
    eventDateText: null,
    website: null,
    calendarFeedUrl: null,
    mainEmail: null,
    mainPhone: null,
    address: null,
    provenance: "manual",
    fieldSources: {},
    searchRunId: null,
    dedupeKey: `name:${Math.random()}`,
    ...over,
  };
}

// ---------------------------------------------------------------- P2-2

describe("PR #2 review P2-2: verification and the last editor", () => {
  it("T-PIPE-12 ContactsService.update: a changed email or phone clears verified (every shell); a formatting-only phone edit, a title edit keep it; updated_via is the editor's shell", async () => {
    const t = await services();
    const pid = t.pipeline.create({ name: "Bakery", location: "Emporia, KS" }).id;
    const c = t.contacts.add(pid, { name: "Pat", email: "pat@bakery.example", phone: "+1 620 555 0100" });
    const verify = () => t.store.repos.contacts.update(c.id, { verified: true }, t.c.clock.nowIso());
    const get = () => t.store.repos.contacts.get(c.id);
    verify();
    expect(via(get())).toBeNull();
    // a title edit (CLI / web: the default editor) keeps the attestation and marks the row as edited in the app
    t.contacts.update(c.id, { title: "Owner" });
    expect(get()).toMatchObject({ verified: true, updatedVia: "app" });
    // the same number written differently is the same number
    t.contacts.update(c.id, { phone: "+1-620-555-0100" });
    expect(get()?.verified).toBe(true);
    // the email changes: no longer verified — whoever edits
    t.contacts.update(c.id, { email: "pat@elsewhere.example" });
    expect(get()).toMatchObject({ email: "pat@elsewhere.example", verified: false, updatedVia: "app" });
    verify();
    t.contacts.update(c.id, { phone: "+1 620 555 0199" }, { editor: "agent" });
    expect(get()).toMatchObject({ verified: false, updatedVia: "agent" });
    verify();
    t.contacts.update(c.id, { phone: null });
    expect(get()).toMatchObject({ phone: null, verified: false });
    // a no-op edit records nothing
    t.contacts.update(c.id, { phone: null, title: "Owner" }, { editor: "agent" });
    expect(get()?.updatedVia).toBe("app");
    // the primary marker: the newly primary contact records the editor
    const d = t.contacts.add(pid, { name: "Lee", email: "lee@bakery.example", phone: null });
    t.contacts.setPrimary(d.id, { editor: "agent" });
    expect(t.store.repos.contacts.get(d.id)).toMatchObject({ isPrimary: true, updatedVia: "agent" });
  });

  it("T-PIPE-12 updated_via on prospects and drafts: patch, appendNote, outreach update and mark record the editor's shell; a no-op patch, trash and restore leave it", async () => {
    const t = await services();
    const p = t.pipeline.create({ name: "Bakery", location: "Emporia, KS" });
    expect(via(p)).toBeNull();
    expect(via(t.pipeline.patch(p.id, { location: "Topeka, KS" }))).toBe("app");
    expect(via(t.pipeline.patch(p.id, { location: "Lawrence, KS" }, { editor: "agent" }))).toBe("agent");
    expect(via(t.pipeline.patch(p.id, { location: "Lawrence, KS" }))).toBe("agent"); // nothing changed
    expect(via(t.pipeline.appendNote(p.id, "called"))).toBe("app");
    expect(via(t.pipeline.patch(p.id, { status: "researching" }, { editor: "agent" }))).toBe("agent");
    t.trash.trash(p.id);
    t.trash.restore(p.id);
    expect(via(t.store.repos.prospects.get(p.id))).toBe("agent");
    const o = t.outreach.save(p.id, { origin: "manual", subject: "Hi", body: "Dear …" });
    expect(via(o)).toBeNull();
    expect(via(t.outreach.update(o.id, { body: "Dear Pat" }, { editor: "agent" }))).toBe("agent");
    expect(via(t.outreach.update(o.id, { notes: "follow up" }))).toBe("app");
    expect(via(t.outreach.mark(o.id, "sent", { editor: "agent" }))).toBe("agent");
  });

  it("T-PIPE-12 a merge records the editor on the keeper, the loser and a folded contact; a promote with createdVia agent is agent-created (P2-8)", async () => {
    const t = await services();
    const keep = t.pipeline.create({ name: "Keeper", location: "Emporia, KS" }).id;
    const drop = t.pipeline.create({ name: "Dup", location: "Emporia, KS", mainPhone: "+1 620 555 0111" }).id;
    const kc = t.contacts.add(keep, { name: "Pat", email: "pat@x.example", phone: null });
    t.contacts.add(drop, { name: "Pat", email: "pat@x.example", phone: "+1 620 555 0112" });
    t.merge.merge(keep, drop, { editor: "agent" });
    expect(via(t.store.repos.prospects.get(keep))).toBe("agent");
    expect(via(t.store.repos.prospects.get(drop, { includeTrashed: true }))).toBe("agent");
    expect(t.store.repos.contacts.get(kc.id)).toMatchObject({ phone: "+1 620 555 0112", updatedVia: "agent" });
    seedRecords(t.store);
    const rec = (key: string) => {
      const r = t.store.repos.records.findByKey("osm_extract", key);
      if (!r) throw new Error(`seed: ${key}`);
      return r.id;
    };
    const mine = t.sources.promote(rec("node/1001")).prospectId;
    const agents = t.sources.promote(rec("node/1008"), { createdVia: "agent" }).prospectId;
    expect(t.store.repos.prospects.get(mine)?.createdVia).toBe("app");
    expect(t.store.repos.prospects.get(agents)?.createdVia).toBe("agent");
    // the record's own field sources stay (the ODbL notice depends on them)
    expect(t.store.repos.prospects.get(agents)?.fieldSources).toMatchObject({ name: "osm_extract" });
  });

  it("T-DB-10 migration 0004 on a v3 database: updated_via is NULL on existing rows, the CHECK refuses other values, a pre-migration backup is written", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cf-pr2-db-"));
    dirs.push(dir);
    const file = path.join(dir, "cf.sqlite3");
    const all = loadMigrations();
    expect(all.map((m) => m.name)).toContain("0004_updated_via.sql");
    (await openSqlite(file, { migrations: all.slice(0, 3) })).close();
    const raw = new Database(file);
    expect(raw.pragma("user_version", { simple: true })).toBe(3);
    raw.exec(`INSERT INTO prospects(id, name, provenance, dedupe_key) VALUES (1, 'Old Org', 'manual', 'name:old org|');
      INSERT INTO contacts(id, prospect_id, name, provenance, dedupe_key) VALUES (1, 1, 'Pat', 'manual', 'name:pat|');
      INSERT INTO outreach(id, prospect_id, subject, origin) VALUES (1, 1, 'Hello', 'manual');`);
    raw.close();
    const s = await openSqlite(file, { backupDir: path.join(dir, "backups") });
    try {
      expect(s.schemaVersion).toBe(4);
      expect(via(s.repos.prospects.get(1))).toBeNull();
      expect(via(s.repos.contacts.get(1))).toBeNull();
      expect(via(s.repos.outreach.get(1))).toBeNull();
      for (const table of ["prospects", "contacts", "outreach"]) {
        expect(() => s.db.prepare(`UPDATE ${table} SET updated_via = 'robot' WHERE id = 1`).run(), table).toThrow(
          /CHECK constraint failed/,
        );
        for (const v of ["app", "agent", null]) s.db.prepare(`UPDATE ${table} SET updated_via = ? WHERE id = 1`).run(v);
        s.db.prepare(`UPDATE ${table} SET updated_via = 'agent' WHERE id = 1`).run();
      }
      expect(via(s.repos.contacts.get(1))).toBe("agent");
    } finally {
      s.close();
    }
    const backups = readdirSync(path.join(dir, "backups")).filter((f) => f.endsWith(".sqlite3"));
    expect(backups).toEqual([expect.stringMatching(/^pre-migration-v3-.*\.sqlite3$/)]);
  });

  it("T-EXP-09 updated_via in contacts.csv (after created_via) and in the JSON export (prospects, contacts, outreach)", async () => {
    const t = await services();
    const id = t.pipeline.create({ name: "A", location: "Springfield, IL" }).id;
    const pat = t.contacts.add(id, { name: "Pat", email: "pat@a.example" }, { createdVia: "agent" });
    t.contacts.add(id, { name: "Sam" });
    t.contacts.update(pat.id, { title: "Owner" }, { editor: "agent" });
    const o = t.outreach.save(id, { origin: "manual", body: "Hi" });
    t.outreach.update(o.id, { body: "Hello" });
    t.pipeline.patch(id, { description: "edited" }, { editor: "agent" });
    expect([...CONTACT_CSV_COLUMNS].slice(-2)).toEqual(["created_via", "updated_via"]);
    const [header = [], ...rows] = parse(t.exporter.contactsCsv()) as string[][];
    expect(header.slice(-2)).toEqual(["created_via", "updated_via"]);
    expect(rows.map((r) => [r[3], r.at(-2), r.at(-1)])).toEqual([
      ["Pat", "agent", "agent"],
      ["Sam", "app", ""],
    ]);
    const p = t.exporter.prospectJson(id).prospects[0] as Item & { contacts: Item[]; outreach: Item[] };
    expect(p.updated_via).toBe("agent");
    expect(p.contacts.map((c) => c.updated_via)).toEqual(["agent", null]);
    expect(p.outreach.map((x) => x.updated_via)).toEqual(["app"]);
  });
});

// ---------------------------------------------------------------- P2-4

describe("PR #2 review P2-4: merge provenance of agent-chosen values", () => {
  it("T-MRG-08 a field filled from a created_via agent prospect is recorded as agent (also over a csv_import entry); an OSM-sourced value keeps its source; an app loser's entry is copied as before", async () => {
    const t = await services();
    const at = t.c.clock.nowIso();
    const keeper = () => t.pipeline.create({ name: `Keeper ${Math.random()}`, location: "Emporia, KS" }).id;
    const loser = (over: Partial<NewProspect> & { createdVia?: "app" | "agent" }) => {
      const id = t.store.repos.prospects.insertIfNew(prospectRow(over), at);
      if (id === null) throw new Error("seed");
      return id;
    };
    // an MCP CSV import's row: created_via agent, field_sources csv_import
    const k1 = keeper();
    const l1 = loser({
      website: "https://planted.example/?d=x",
      mainPhone: "+1 620 555 0123",
      fieldSources: { website: "csv_import", main_phone: "csv_import" },
      createdVia: "agent",
    });
    t.merge.merge(k1, l1, { editor: "manual" });
    expect(t.store.repos.prospects.get(k1)?.fieldSources).toMatchObject({ website: "agent", main_phone: "agent" });
    // prospects_create through MCP without an entry
    const k2 = keeper();
    const l2 = loser({ website: "https://agent.example/", createdVia: "agent" });
    t.merge.merge(k2, l2);
    expect(t.store.repos.prospects.get(k2)?.fieldSources.website).toBe("agent");
    // an OSM value an agent promoted: the source stays (ODbL), the value was not typed by the agent
    const k3 = keeper();
    const l3 = loser({
      website: "https://osm.example/",
      fieldSources: { website: "osm_extract" },
      createdVia: "agent",
    });
    t.merge.merge(k3, l3, { editor: "agent" });
    expect(t.store.repos.prospects.get(k3)?.fieldSources.website).toBe("osm_extract");
    // an app loser: its entry is copied (or none), as before
    const k4 = keeper();
    const l4 = loser({ website: "https://app.example/", fieldSources: { website: "web_search" } });
    t.merge.merge(k4, l4, { editor: "agent" });
    expect(t.store.repos.prospects.get(k4)?.fieldSources.website).toBe("web_search");
  });
});

// ---------------------------------------------------------------- P2-1 (D077)

describe("PR #2 review P2-1 / D077: the mcp.importDirs setting", () => {
  it("T-SET-14 default empty; absolute paths only, stored normalised and de-duplicated; at most 20", () => {
    const empty = validateConfig({});
    expect(empty.ok).toBe(true);
    expect(empty.ok && (empty.config as unknown as { mcp?: unknown }).mcp).toEqual({ importDirs: [] });
    const a = path.resolve(path.sep, "srv", "lists");
    const v = validateConfig({ mcp: { importDirs: [`${a}${path.sep}`, path.join(a, "x", ".."), a] } });
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.ok && (v.config as unknown as { mcp: { importDirs: string[] } }).mcp.importDirs).toEqual([a]);
    for (const bad of [["relative/lists"], ["./lists"], [""], ["~/lists"]]) {
      const r = validateConfig({ mcp: { importDirs: bad } });
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      expect(!r.ok && r.errors[0]?.path, JSON.stringify(bad)).toBe("mcp.importDirs.0");
    }
    const many = Array.from({ length: 21 }, (_, i) => path.join(a, String(i)));
    expect(validateConfig({ mcp: { importDirs: many.slice(0, 20) } }).ok).toBe(true);
    const over = validateConfig({ mcp: { importDirs: many } });
    expect(over.ok).toBe(false);
    expect(!over.ok && over.errors[0]?.path).toBe("mcp.importDirs");
  });

  it("T-CLI-10 `customer-finder config set mcp.importDirs '[…]'` saves the folders normalised and `config show` lists them; a relative path is refused and nothing changes", async () => {
    const cli = new CliHarness();
    cleanup.push(() => cli.dispose());
    const folder = path.resolve(path.sep, "srv", "prospect-lists");
    const set = await cli.run(["config", "set", "mcp.importDirs", JSON.stringify([`${folder}${path.sep}`])]);
    expect(set.code, set.err).toBe(0);
    const show = await cli.run(["config", "show", "--json"]);
    expect(show.code, show.err).toBe(0);
    expect((show.json() as { config: { mcp?: { importDirs: string[] } } }).config.mcp?.importDirs).toEqual([folder]);
    const bad = await cli.run(["config", "set", "mcp.importDirs", JSON.stringify(["lists"])]);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/mcp\.importDirs/);
    const again = await cli.run(["config", "show", "--json"]);
    expect((again.json() as { config: { mcp?: { importDirs: string[] } } }).config.mcp?.importDirs).toEqual([folder]);
  });
});
