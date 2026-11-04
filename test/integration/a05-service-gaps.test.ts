// MS21a exit gate (A05 §9, service level): T-PIPE-09..11 (field edit + field_sources, note append, evidence URLs),
// T-LIC-08 (edited OSM values stop counting as OSM), T-DB-08 (migration 0003 `created_via`), T-OUT-10 (service half:
// `created_via` on drafts, contacts and prospects), T-EXP-08 (`created_via` in the exports) — over a real SQLite store
// and the testkit fakes. Merge (T-MRG-*) and plan destinations (T-DISC-24) are in a05-merge-plan.test.ts.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parse } from "csv-parse/sync";
import { afterEach, describe, expect, it } from "vitest";
import { loadMigrations, openSqlite } from "../../src/adapters/sqlite/index.js";
import { lockBusyMessage, takeInstanceLock } from "../../src/app/lock.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import type { NewProspect } from "../../src/ports/store.js";
import { CONTACT_CSV_COLUMNS } from "../../src/services/export/index.js";
import { createTestServices, type TestServices } from "../testkit/services.js";

const live: TestServices[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function services(): Promise<TestServices> {
  const t = await createTestServices();
  live.push(t);
  return t;
}
function errOf(fn: () => unknown): ServiceError {
  try {
    fn();
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}
function addProspect(t: TestServices, name: string, extra: Record<string, unknown> = {}): number {
  return t.pipeline.create({ name, location: "Springfield, IL", ...extra }).id;
}
/** A prospect as discovery stores it: values from OSM with their `field_sources` (spec-R204). */
function osmProspect(t: TestServices, over: Partial<NewProspect> = {}): number {
  return t.store.repos.prospects.insertIfNew(
    {
      name: "Emporia Fire Station 2",
      type: "public_safety",
      location: "Emporia, KS",
      description: null,
      eventName: null,
      eventDate: null,
      eventDateText: null,
      website: "https://fire.example/",
      calendarFeedUrl: null,
      mainEmail: null,
      mainPhone: "+16205550100",
      address: null,
      provenance: "osm",
      fieldSources: { name: "osm_extract", website: "osm_extract", main_phone: "osm_extract", location: "osm_extract" },
      searchRunId: null,
      dedupeKey: "host:fire.example",
      ...over,
    },
    t.c.clock.nowIso(),
  ) as number;
}

describe("A05 §9.1 prospect field edit (MS21a)", () => {
  it("T-PIPE-09 email / phone / address: normalised, validated, field_sources set to the editor, removed on clear", async () => {
    const t = await services();
    const id = addProspect(t, "Springfield High");
    const p = t.pipeline.patch(id, {
      mainEmail: "  Info@Springfield.EXAMPLE ",
      mainPhone: "  (217) 555-0100 ",
      address: " 1 Main St ",
    });
    expect([p.mainEmail, p.mainPhone, p.address]).toEqual(["info@springfield.example", "(217) 555-0100", "1 Main St"]);
    expect(p.fieldSources).toEqual({ main_email: "manual", main_phone: "manual", address: "manual" });
    // validation: an invalid email, an over-long phone or address → 422 naming the field; nothing written
    const e1 = errOf(() => t.pipeline.patch(id, { mainEmail: "not an email" }));
    expect([e1.kind, e1.httpStatus, e1.fields?.[0]?.path]).toEqual(["validation", 422, "mainEmail"]);
    expect(errOf(() => t.pipeline.patch(id, { mainPhone: "1".repeat(101) })).fields?.[0]?.path).toBe("mainPhone");
    expect(errOf(() => t.pipeline.patch(id, { address: "a".repeat(501) })).fields?.[0]?.path).toBe("address");
    expect(t.pipeline.getRow(id).mainEmail).toBe("info@springfield.example");
    // the agent editor; an unchanged value keeps its entry; status is not a sourced field
    const q = t.pipeline.patch(
      id,
      { address: "2 Oak Ave", mainPhone: "(217) 555-0100", status: "researching" },
      { editor: "agent" },
    );
    expect(q.fieldSources).toEqual({ main_email: "manual", main_phone: "manual", address: "agent" });
    expect(q.status).toBe("researching");
    // cleared (null or blank) → the value and its entry are gone
    const r = t.pipeline.patch(id, { mainEmail: null, address: "  " });
    expect([r.mainEmail, r.address]).toEqual([null, null]);
    expect(r.fieldSources).toEqual({ main_phone: "manual" });
    // every editable field gets its snake_case entry (the key convention of spec-R204 / export FIELD_COLUMNS)
    const s = t.pipeline.patch(
      id,
      {
        name: "Springfield High School",
        website: "springfield.example",
        location: "Springfield, MO",
        description: "x",
      },
      { editor: "agent" },
    );
    expect(s.fieldSources).toMatchObject({ name: "agent", website: "agent", location: "agent", description: "agent" });
    // the dedupe key is not recomputed (identity is fixed at insert)
    expect(s.dedupeKey).toBe(t.pipeline.getRow(id).dedupeKey);
    expect(s.dedupeKey).toBe("name:springfield high|springfield il");
    // an unknown editor is refused
    expect(errOf(() => t.pipeline.patch(id, { notes: "x" }, { editor: "robot" as never })).kind).toBe("validation");
  });

  it("T-LIC-08 an edited OSM-derived field no longer counts as OSM in the export licence or excludeOsmValues", async () => {
    const t = await services();
    const id = osmProspect(t);
    expect(t.exporter.notice().containsOsm).toBe(true);
    t.pipeline.patch(id, { website: "https://station2.example/" });
    expect(t.pipeline.getRow(id).fieldSources).toMatchObject({ website: "manual", main_phone: "osm_extract" });
    // excludeOsmValues keeps the user's website and still blanks the OSM phone
    const [header = [], cells = []] = parse(t.exporter.prospectsCsv({ excludeOsmValues: true })) as string[][];
    const cell = (c: string) => cells[header.indexOf(c)];
    expect([cell("website"), cell("main_phone")]).toEqual(["https://station2.example/", ""]);
    const j = t.exporter.prospectJson(id, { excludeOsmValues: true }).prospects[0] as Record<string, unknown>;
    expect([j.website, j.main_phone]).toEqual(["https://station2.example/", null]);
    // still OSM-backed while name, phone and location come from OSM; replacing them all clears the ODbL notice
    expect(t.exporter.notice().containsOsm).toBe(true);
    t.pipeline.patch(id, { name: "Station Two", mainPhone: "620 555 0199", location: null });
    expect(t.pipeline.getRow(id).fieldSources).toEqual({ name: "manual", website: "manual", main_phone: "manual" });
    expect(t.exporter.notice()).toEqual({ containsOsm: false, warning: null, attributionFile: null });
    const env = t.exporter.allJson();
    expect(env.attribution.every((a) => !a.text.includes("ODbL"))).toBe(true);
  });
});

describe("A05 §9.2 note append (MS21a)", () => {
  it("T-PIPE-10 append: one transaction, \\n\\n separator (none when empty), 10 000 refusal without truncation, trashed → 409", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    let transactions = 0;
    const tx = t.store.transaction.bind(t.store);
    t.store.transaction = ((fn, signal) => {
      transactions++;
      return tx(fn, signal);
    }) as typeof t.store.transaction;
    expect(t.pipeline.appendNote(id, "Called the office.").notes).toBe("Called the office.");
    expect(transactions).toBe(1);
    expect(t.pipeline.appendNote(id, "Board meets Tuesdays.", "agent").notes).toBe(
      "Called the office.\n\nBoard meets Tuesdays.",
    );
    expect(t.pipeline.getRow(id).fieldSources).toEqual({ notes: "agent" });
    // the text is 1..5 000 characters
    expect(errOf(() => t.pipeline.appendNote(id, "")).fields?.[0]?.path).toBe("text");
    expect(errOf(() => t.pipeline.appendNote(id, "   ")).httpStatus).toBe(422);
    expect(errOf(() => t.pipeline.appendNote(id, "x".repeat(5_001))).httpStatus).toBe(422);
    // a result over 10 000 characters is refused (422) and nothing is truncated or written
    const before = t.pipeline.getRow(id).notes as string;
    t.pipeline.patch(id, { notes: "n".repeat(9_000) });
    const e = errOf(() => t.pipeline.appendNote(id, "y".repeat(1_000)));
    expect([e.kind, e.httpStatus]).toEqual(["validation", 422]);
    expect(e.message).toMatch(/10[ ,]?000/);
    expect(t.pipeline.getRow(id).notes).toBe("n".repeat(9_000));
    expect(t.pipeline.appendNote(id, "y".repeat(998)).notes).toHaveLength(10_000);
    expect(before).not.toBe("");
    // an empty note (null or blank) takes the text without a separator
    t.pipeline.patch(id, { notes: null });
    expect(t.pipeline.appendNote(id, "fresh").notes).toBe("fresh");
    // unknown → 404; trashed → 409 (frozen, spec-R090)
    expect(errOf(() => t.pipeline.appendNote(9_999, "x")).httpStatus).toBe(404);
    t.trash.trash(id);
    const frozen = errOf(() => t.pipeline.appendNote(id, "x"));
    expect([frozen.kind, frozen.httpStatus]).toEqual(["conflict", 409]);
  });
});

describe("A05 §9.6 evidence URLs (MS21a)", () => {
  it("T-PIPE-11 evidence URL stored as a `page` source with provider `agent`; invalid URL refused; idempotent per URL", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    const r = t.pipeline.addEvidence(id, "HTTPS://Springfield.Example/about?x=1", ["website", "mainPhone"]);
    expect(r.added).toBe(true);
    expect(r.source).toMatchObject({
      prospectId: id,
      url: "https://springfield.example/about?x=1",
      kind: "page",
      provider: "agent",
      title: "website, mainPhone",
      snippet: null,
      searchRunId: null,
      retrievedAt: t.c.clock.nowIso(),
    });
    // idempotent per (prospect, url): the first row stays
    const again = t.pipeline.addEvidence(id, "https://springfield.example/about?x=1", ["address"]);
    expect(again.added).toBe(false);
    expect(again.source.title).toBe("website, mainPhone");
    expect(t.pipeline.get(id).sources).toHaveLength(1);
    // invalid: not http(s), whitespace, longer than 2 000 characters
    for (const bad of [
      "ftp://x.example/",
      "mailto:a@b.example",
      "not a url",
      `https://x.example/${"a".repeat(2_000)}`,
    ]) {
      const e = errOf(() => t.pipeline.addEvidence(id, bad, ["website"]));
      expect([e.kind, e.fields?.[0]?.path], bad).toEqual(["validation", "evidenceUrl"]);
    }
    expect(t.pipeline.get(id).sources).toHaveLength(1);
    // with a patch: the URL is stored in the same call, titled with the changed fields
    t.pipeline.patch(
      id,
      { mainPhone: "217 555 0100", address: "1 Main St" },
      { editor: "agent", evidenceUrl: "https://springfield.example/contact" },
    );
    expect(t.pipeline.get(id).sources.map((s) => [s.url, s.title])).toEqual([
      ["https://springfield.example/about?x=1", "website, mainPhone"],
      ["https://springfield.example/contact", "mainPhone, address"],
    ]);
    // an invalid evidence URL refuses the whole patch
    expect(errOf(() => t.pipeline.patch(id, { address: "2 Oak" }, { evidenceUrl: "javascript:alert(1)" })).kind).toBe(
      "validation",
    );
    expect(t.pipeline.getRow(id).address).toBe("1 Main St");
    // trashed → 409
    t.trash.trash(id);
    expect(errOf(() => t.pipeline.addEvidence(id, "https://springfield.example/x", [])).httpStatus).toBe(409);
  });
});

describe("A05 §9.3 created_via (MS21a)", () => {
  it("T-DB-08 migration 0003 on a v2 database: defaults to app, CHECK refuses other values, pre-migration backup written", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cf-a05-db-"));
    dirs.push(dir);
    const file = path.join(dir, "cf.sqlite3");
    const all = loadMigrations();
    expect(all.map((m) => m.name)[2]).toBe("0003_created_via.sql"); // 0004 (updated_via) follows since PR #2 P2-2
    (await openSqlite(file, { migrations: all.slice(0, 2) })).close();
    // v2 rows written the old way (no created_via column yet)
    const raw = new Database(file);
    expect(raw.pragma("user_version", { simple: true })).toBe(2);
    raw.exec(`INSERT INTO prospects(id, name, provenance, dedupe_key) VALUES (1, 'Old Org', 'manual', 'name:old org|');
      INSERT INTO contacts(id, prospect_id, name, provenance, dedupe_key) VALUES (1, 1, 'Pat', 'manual', 'name:pat|');
      INSERT INTO outreach(id, prospect_id, subject, origin) VALUES (1, 1, 'Hello', 'manual');`);
    raw.close();
    const s = await openSqlite(file, { backupDir: path.join(dir, "backups") });
    try {
      expect(s.schemaVersion).toBe(all.length);
      expect(s.repos.prospects.get(1)?.createdVia).toBe("app");
      expect(s.repos.contacts.get(1)?.createdVia).toBe("app");
      expect(s.repos.outreach.get(1)?.createdVia).toBe("app");
      for (const table of ["prospects", "contacts", "outreach"]) {
        expect(() => s.db.prepare(`UPDATE ${table} SET created_via = 'robot' WHERE id = 1`).run(), table).toThrow(
          /CHECK constraint failed/,
        );
        expect(() => s.db.prepare(`UPDATE ${table} SET created_via = NULL WHERE id = 1`).run(), table).toThrow(
          /NOT NULL constraint failed/,
        );
        s.db.prepare(`UPDATE ${table} SET created_via = 'agent' WHERE id = 1`).run();
      }
      expect(s.repos.contacts.get(1)?.createdVia).toBe("agent");
    } finally {
      s.close();
    }
    const backups = readdirSync(path.join(dir, "backups")).filter((f) => f.endsWith(".sqlite3"));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^pre-migration-v2-.*\.sqlite3$/);
    const b = new Database(path.join(dir, "backups", backups[0] as string), { readonly: true });
    expect(b.pragma("user_version", { simple: true })).toBe(2);
    expect(b.prepare("SELECT name FROM prospects WHERE id = 1").get()).toEqual({ name: "Old Org" });
    b.close();
  });

  it("T-OUT-10 (service) outreach save / contacts add / pipeline create carry created_via; the contact snapshot is kept", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    const agentP = t.pipeline.create({ name: "Agent Org", location: "Topeka, KS" }, { createdVia: "agent" });
    expect([t.pipeline.getRow(id).createdVia, agentP.createdVia, agentP.provenance]).toEqual([
      "app",
      "agent",
      "manual",
    ]);
    const c = t.contacts.add(id, { name: "Pat Lee", email: "pat@a.example" }, { createdVia: "agent" });
    expect(c.createdVia).toBe("agent");
    expect(t.contacts.add(id, { name: "Sam" }).createdVia).toBe("app");
    const o = t.outreach.save(
      id,
      { origin: "manual", subject: "Hello", body: "Hi Pat", contactId: c.id },
      { createdVia: "agent" },
    );
    expect(o).toMatchObject({
      origin: "manual",
      createdVia: "agent",
      status: "drafted",
      contactId: c.id,
      recipientName: "Pat Lee",
      recipientEmail: "pat@a.example",
    });
    expect(t.outreach.save(id, { origin: "manual", body: "x" }).createdVia).toBe("app");
    expect(
      t.pipeline
        .get(id)
        .outreach.map((x) => x.createdVia)
        .sort(),
    ).toEqual(["agent", "app"]);
    expect(
      errOf(() => t.outreach.save(id, { origin: "manual", body: "x" }, { createdVia: "robot" as never })).kind,
    ).toBe("validation");
  });

  it("T-EXP-08 created_via in contacts.csv (appended last column) and the JSON export (prospects, contacts, outreach)", async () => {
    const t = await services();
    const id = addProspect(t, "A");
    t.contacts.add(id, { name: "Pat", email: "pat@a.example" }, { createdVia: "agent" });
    t.contacts.add(id, { name: "Sam" });
    t.outreach.save(id, { origin: "manual", body: "Hi" }, { createdVia: "agent" });
    // PR #2 review P2-2: updated_via is appended after created_via
    expect(CONTACT_CSV_COLUMNS.slice(-2)).toEqual(["created_via", "updated_via"]);
    const [header = [], ...rows] = parse(t.exporter.contactsCsv()) as string[][];
    expect(header).toEqual([...CONTACT_CSV_COLUMNS]);
    expect(header.slice(0, -2).join(",")).toBe(
      "id,prospect_id,prospect_name,name,title,email,phone,provenance,verified,is_primary,source_url,notes,created_at,updated_at",
    );
    expect(rows.map((r) => [r[3], r.at(-2)])).toEqual([
      ["Pat", "agent"],
      ["Sam", "app"],
    ]);
    const p = t.exporter.prospectJson(id).prospects[0] as Record<string, unknown> & {
      contacts: Record<string, unknown>[];
      outreach: Record<string, unknown>[];
    };
    expect(p.created_via).toBe("app");
    expect(p.contacts.map((c) => c.created_via)).toEqual(["agent", "app"]);
    expect(p.outreach.map((o) => o.created_via)).toEqual(["agent"]);
  });
});

describe("A05 §4 busy message (MS21a)", () => {
  it("lockBusyMessage names the holder's mode and pid; operation_busy carries pid + mode", () => {
    const at = "2026-10-31T10:00:00.000Z";
    expect(lockBusyMessage({ pid: 4711, startedAt: at, mode: "serve" })).toBe(
      "customer-finder serve (pid 4711) holds the data directory — stop it or use the web app",
    );
    expect(lockBusyMessage({ pid: 12, startedAt: at, mode: "cli" })).toBe(
      "another customer-finder command (pid 12) holds the data directory — wait for it to finish or stop it",
    );
    expect(lockBusyMessage({ pid: 13, startedAt: at, mode: "mcp" })).toMatch(
      /^the customer-finder MCP server \(pid 13\) holds the data directory/,
    );
    expect(lockBusyMessage({ pid: 14, startedAt: at, mode: "" })).toBe(
      "customer-finder (pid 14) holds the data directory — stop it or use the web app",
    );
    const dir = mkdtempSync(path.join(tmpdir(), "cf-a05-lock-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "instance.lock"), JSON.stringify({ pid: 999_999, startedAt: at, mode: "serve" }));
    const e = errOf(() => takeInstanceLock(dir, { mode: "cli", nowIso: at, isAlive: () => true }));
    expect([e.kind, e.httpStatus, e.details]).toEqual(["operation_busy", 409, { pid: 999_999, mode: "serve" }]);
    expect(e.message).toBe("customer-finder serve (pid 999999) holds the data directory — stop it or use the web app");
  });
});
