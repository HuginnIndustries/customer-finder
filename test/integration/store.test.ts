// MS6 exit gate: T-DB-01, T-DB-03..07 (T-DB-02 in ddl-probe.test.ts) + repository behaviour, backup / restore
// identity checks and seedRecords() through the real store.
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APPLICATION_ID,
  createSqliteStoreOpener,
  loadMigrations,
  type Migration,
  openSqlite,
  type SqliteStore,
  StoreOpenError,
} from "../../src/adapters/sqlite/index.js";
import type { NormalisedRecord } from "../../src/domain/model/index.js";
import { emporiaOsmRecords } from "../testkit/osm-synthetic.js";
import { seedRecords } from "../testkit/seed-records.js";
import { tempDb } from "../testkit/temp-db.js";

/** The shipped schema version (0001 + the A04 migration 0002 + the A05 migration 0003). */
const LATEST = loadMigrations().length;

let dir: string;
const stores: SqliteStore[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "cf-db-"));
});
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  rmSync(dir, { recursive: true, force: true });
});
const track = (s: SqliteStore) => {
  stores.push(s);
  return s;
};
const AT = "2026-10-06T08:00:00.000Z";

async function errorOf(p: Promise<unknown>): Promise<StoreOpenError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof StoreOpenError) return e;
    throw e;
  }
  throw new Error("expected StoreOpenError");
}

describe("store (MS6)", () => {
  it("T-DB-01 engine version and per-connection PRAGMAs", async () => {
    const s = track(await createSqliteStoreOpener().open(path.join(dir, "cf.sqlite3")));
    const v = (s.db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v.split(".").map(Number);
    expect(v[0] === 3 && ((v[1] ?? 0) > 45 || ((v[1] ?? 0) === 45 && (v[2] ?? 0) >= 0))).toBe(true);
    expect(s.db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(s.db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(s.db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(s.db.pragma("synchronous", { simple: true })).toBe(1); // NORMAL
    expect(s.db.pragma("application_id", { simple: true })).toBe(APPLICATION_ID);
    expect([s.schemaVersion, s.db.pragma("user_version", { simple: true })]).toEqual([LATEST, LATEST]);
  });

  it("T-DB-03 migration atomicity: a failing migration leaves the previous user_version and a pre-migration backup", async () => {
    const file = path.join(dir, "cf.sqlite3");
    const m1 = loadMigrations().slice(0, 1); // a v1 database (0002 is the A04 migration)
    (await openSqlite(file, { migrations: m1 })).close();
    const broken: Migration[] = [
      ...m1,
      { version: 2, name: "0002_broken.sql", sql: "CREATE TABLE extra (id INTEGER);\nCREATE TABLE broken (;" },
    ];
    const e = await errorOf(openSqlite(file, { migrations: broken, backupDir: path.join(dir, "backups") }));
    expect(e.code).toBe("migration_failed");
    const raw = new Database(file);
    expect(raw.pragma("user_version", { simple: true })).toBe(1);
    expect(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'extra'").get()).toEqual({ n: 0 });
    raw.close();
    const backups = readdirSync(path.join(dir, "backups")).filter((f) => f.endsWith(".sqlite3"));
    expect(backups.length).toBe(1);
    expect(backups[0]).toMatch(/^pre-migration-v1-.*\.sqlite3$/);
    // the backup is a valid v1 database (T-EXP-07 shape)
    const b = new Database(path.join(dir, "backups", backups[0] as string), { readonly: true });
    expect([b.pragma("user_version", { simple: true }), b.pragma("integrity_check", { simple: true })]).toEqual([
      1,
      "ok",
    ]);
    b.close();
    // a successful migration to v2 also leaves a backup and moves to 2
    const good: Migration[] = [...m1, { version: 2, name: "0002_extra.sql", sql: "CREATE TABLE extra (id INTEGER);" }];
    const s = track(await openSqlite(file, { migrations: good, backupDir: path.join(dir, "backups") }));
    expect(s.schemaVersion).toBe(2);
    expect(readdirSync(path.join(dir, "backups")).filter((f) => f.endsWith(".sqlite3")).length).toBe(2);
  });

  it("T-DB-04 newer or foreign database refused with a clear message", async () => {
    const newer = path.join(dir, "newer.sqlite3");
    (await openSqlite(newer)).close();
    const raw = new Database(newer);
    raw.pragma("user_version = 99");
    raw.close();
    const e1 = await errorOf(createSqliteStoreOpener().open(newer));
    expect([e1.code, e1.message]).toEqual([
      "newer_version",
      expect.stringMatching(new RegExp(`newer Customer Finder \\(schema 99; this version supports ${LATEST}\\)`)),
    ]);
    const foreign = path.join(dir, "foreign.sqlite3");
    const f = new Database(foreign);
    f.exec("CREATE TABLE notes (id INTEGER)");
    f.pragma("application_id = 42");
    f.close();
    const e2 = await errorOf(createSqliteStoreOpener().open(foreign));
    expect([e2.code, e2.message]).toEqual([
      "foreign_database",
      "This file is not a Customer Finder database (foreign application_id)",
    ]);
    // an unmarked database that already has tables is foreign too (never migrated over)
    const other = path.join(dir, "other.sqlite3");
    const o = new Database(other);
    o.exec("CREATE TABLE t (x)");
    o.close();
    expect((await errorOf(createSqliteStoreOpener().open(other))).code).toBe("foreign_database");
  });

  it("T-DB-05 single-flight open: 20 concurrent open() calls → one connection, one migration run", async () => {
    const opener = createSqliteStoreOpener();
    const file = path.join(dir, "cf.sqlite3");
    const all = await Promise.all(Array.from({ length: 20 }, () => opener.open(file)));
    expect(new Set(all).size).toBe(1);
    expect(opener.migrationRuns).toBe(LATEST); // one run: each shipped migration applied once
    track(all[0] as SqliteStore);
    // after close a new open creates a new connection without migrating again
    (all[0] as SqliteStore).close();
    stores.splice(0);
    const again = track(await opener.open(file));
    expect(again).not.toBe(all[0]);
    expect(opener.migrationRuns).toBe(LATEST);
  });

  it("T-DB-06 ids from RETURNING in the same statement (batch insert)", async () => {
    const s = track(await createSqliteStoreOpener().open(":memory:"));
    const recs = emporiaOsmRecords();
    const { importRunId, recordIds } = seedRecords(s, recs, { at: AT });
    expect(recordIds.length).toBe(recs.length);
    recordIds.forEach((id, i) => {
      expect(s.repos.records.get(id)?.sourceKey).toBe(recs[i]?.sourceKey);
    });
    // upsert of the same keys returns the same ids, in input order, and moves the records to the new run
    const reversed = [...recs].reverse();
    const run2 = s.transaction((tx) => {
      const id = tx.importRuns.start({
        operationId: null,
        sourceId: "osm_extract",
        kind: "download",
        scope: { region: "north-america/us/kansas" },
        requestHash: null,
        url: "https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf",
        fileName: null,
        bytes: null,
        sha256: null,
        etag: null,
        lastModified: null,
        vintage: "2026-10-05T20:20:21Z",
        dataTimestamp: null,
        mapping: null,
        expiresAt: null,
      });
      return { id, ids: tx.records.upsertBatch(id, reversed, "2026-10-07T08:00:00.000Z") };
    });
    expect(run2.ids).toEqual([...recordIds].reverse());
    expect(s.repos.records.get(recordIds[0] as number)?.importRunId).toBe(run2.id);
    expect(run2.id).not.toBe(importRunId);
    // prospects: insert-if-new returns the id or null for an existing dedupe key
    const p = {
      name: "Emporia High School",
      type: "school",
      location: "Emporia, KS",
      description: null,
      eventName: null,
      eventDate: null,
      eventDateText: null,
      website: "https://ehs.example/",
      calendarFeedUrl: null,
      mainEmail: null,
      mainPhone: null,
      address: null,
      provenance: "osm" as const,
      fieldSources: { website: "osm_extract" },
      searchRunId: null,
      dedupeKey: "host:ehs.example",
    };
    const pid = s.repos.prospects.insertIfNew(p, AT);
    expect(typeof pid).toBe("number");
    expect(s.repos.prospects.insertIfNew({ ...p, name: "EHS" }, AT)).toBeNull();
  });

  it("T-DB-07 FTS5 and R*Tree available; migration 1 applies", async () => {
    const s = track(await createSqliteStoreOpener().open(":memory:"));
    expect(() =>
      s.db.exec("CREATE VIRTUAL TABLE t_fts USING fts5(a); CREATE VIRTUAL TABLE t_geo USING rtree(id, a, b);"),
    ).not.toThrow();
    expect(s.schemaVersion).toBe(LATEST);
    const names = (
      s.db
        .prepare("SELECT name FROM sqlite_master WHERE name IN ('source_records_fts','source_records_geo')")
        .all() as { name: string }[]
    )
      .map((r) => r.name)
      .sort();
    expect(names).toEqual(["source_records_fts", "source_records_geo"]);
  });
});

describe("repositories (MS6)", () => {
  it("seedRecords + records repo: classification, FTS query, area (bbox / state+city), types, stale and scope removal", async () => {
    const s = track(await createSqliteStoreOpener().open(":memory:"));
    const { importRunId, recordIds } = seedRecords(s, emporiaOsmRecords(), { at: AT });
    expect(s.repos.importRuns.get(importRunId)).toMatchObject({
      status: "succeeded",
      rowsIn: 11,
      sourceId: "osm_extract",
    });
    const school = s.repos.records.query({ typeIds: ["school"] }).map((r) => r.sourceKey);
    expect(school).toEqual(["node/1001", "node/1009", "way/2001"]);
    expect(s.repos.records.typesOf(recordIds[4] as number).map((t) => t.orgTypeId)).toEqual(["fitness", "studio"]);
    expect(s.repos.records.query({ q: "yoga" }).map((r) => r.name)).toEqual(["Prairie Yoga"]);
    const emporia = {
      label: "Emporia, KS",
      state: "KS",
      city: "Emporia",
      bbox: { s: 38.317932, w: -96.242061, n: 38.440708, e: -96.140525 },
    };
    expect(s.repos.records.query({ area: emporia }).length).toBe(11);
    const tiny = { label: "x", bbox: { s: 38.42, w: -96.225, n: 38.4237, e: -96.2226 } };
    expect(s.repos.records.query({ area: tiny }).map((r) => r.sourceKey)).toEqual([
      "node/1009",
      "way/2001",
      "way/2002",
    ]);
    // a record without coordinates matches by state + city (spec-R203)
    const csvRun = s.transaction((tx) =>
      tx.importRuns.start({
        operationId: null,
        sourceId: "csv_import",
        kind: "csv",
        scope: {},
        requestHash: null,
        url: null,
        fileName: "list.csv",
        bytes: 10,
        sha256: "a".repeat(64),
        etag: null,
        lastModified: null,
        vintage: null,
        dataTimestamp: null,
        mapping: { name: "Organization" },
        expiresAt: null,
      }),
    );
    const csvRec: NormalisedRecord = {
      sourceId: "csv_import",
      sourceKey: `csv:${csvRun}:row:1`,
      name: "Cafe Ole",
      city: "Emporia",
      state: "KS",
      status: "unknown",
      verifyFlag: false,
      chainFlag: false,
      codes: {},
      codesText: "",
      altNames: ["Café Olé", "Ole"],
    };
    const [csvId] = s.repos.records.insertBatch(csvRun, [csvRec]);
    s.repos.records.setImportTypes([{ recordId: csvId as number, orgTypeId: "food_drink" }]);
    expect(s.repos.records.query({ area: emporia, sourceIds: ["csv_import"] }).map((r) => r.name)).toEqual([
      "Cafe Ole",
    ]);
    expect(
      s.repos.records.query({ area: { label: "Wichita", state: "KS", city: "Wichita" }, sourceIds: ["csv_import"] }),
    ).toEqual([]);
    expect(s.repos.records.get(csvId as number)?.altNames).toEqual(["Café Olé", "Ole"]);
    expect(s.repos.records.query({ q: "cafe" }).map((r) => r.id)).toEqual([csvId]);
    // re-classification replaces only via='mapping' rows
    s.repos.records.replaceClassification("csv_import", []);
    expect(s.repos.records.typesOf(csvId as number)).toEqual([{ orgTypeId: "food_drink", via: "import" }]);
    // stale marking and removal (review F21) for the OSM region
    const linked = recordIds[0] as number;
    const pid = s.repos.prospects.insertIfNew(
      {
        name: "Lyndon Valley School",
        type: "school",
        location: null,
        description: null,
        eventName: null,
        eventDate: null,
        eventDateText: null,
        website: null,
        calendarFeedUrl: null,
        mainEmail: null,
        mainPhone: null,
        address: null,
        provenance: "osm",
        fieldSources: {},
        searchRunId: null,
        dedupeKey: "name:lyndon valley school|",
      },
      AT,
    ) as number;
    s.repos.prospects.linkRecords(pid, [{ recordId: linked, role: "primary" }], AT);
    expect(
      s.repos.records.markStale(
        "osm_extract",
        { region: "north-america/us/kansas" },
        "2026-10-06T09:00:00.000Z",
        "2026-10-06T10:00:00.000Z",
      ),
    ).toBe(11);
    expect(s.repos.records.query({ sourceIds: ["osm_extract"] })).toEqual([]);
    expect(s.repos.records.query({ sourceIds: ["osm_extract"], includeStale: true }).length).toBe(11);
    expect(s.repos.records.removeScope("osm_extract", { region: "north-america/us/kansas" }, AT)).toEqual({
      removed: 10,
      keptLinked: 1,
    });
    expect(s.repos.records.get(linked)?.staleSince).not.toBeNull();
    expect(
      s.db.prepare("INSERT INTO source_records_fts(source_records_fts) VALUES('integrity-check')").run().changes,
    ).toBeGreaterThanOrEqual(0);
  });

  it("online-query cache: link set + hit guard + expiry (review F08)", async () => {
    const s = track(await createSqliteStoreOpener().open(":memory:"));
    const recs = emporiaOsmRecords("osm_overpass").slice(0, 3);
    const run = s.transaction((tx) => {
      const id = tx.importRuns.start({
        operationId: "op1",
        sourceId: "osm_overpass",
        kind: "online_query",
        scope: { area: "Emporia, KS" },
        requestHash: "f".repeat(64),
        url: "https://overpass-api.de/api/interpreter",
        fileName: null,
        bytes: 1000,
        sha256: null,
        etag: null,
        lastModified: null,
        vintage: null,
        dataTimestamp: "2026-10-06T07:00:00Z",
        mapping: null,
        expiresAt: "2026-10-13T08:00:00.000Z",
      });
      const ids = tx.records.upsertBatch(id, recs, AT);
      tx.records.linkRunRecords(id, ids);
      tx.importRuns.finish(id, { status: "succeeded", rowsIn: 3, rowsUpserted: 3 }, AT);
      return id;
    });
    expect(s.repos.importRuns.cacheHit("osm_overpass", "f".repeat(64), AT)?.id).toBe(run);
    expect(s.repos.importRuns.cacheHit("osm_overpass", "f".repeat(64), "2026-10-14T00:00:00.000Z")).toBeNull();
    expect(s.repos.records.runRecords(run).map((r) => r.sourceKey)).toEqual(recs.map((r) => r.sourceKey));
    s.db.prepare("DELETE FROM source_records WHERE source_key = 'node/1001'").run();
    expect(s.repos.importRuns.cacheHit("osm_overpass", "f".repeat(64), AT)).toBeNull();
  });

  it("prospects, contacts, outreach, runs, usage, config, catalogue round-trips", async () => {
    const s = track(await createSqliteStoreOpener().open(":memory:"));
    const r = s.repos;
    const runId = r.runs.start({
      operationId: "op-1",
      locationInput: "Springfield, IL",
      locationQuery: "Springfield, IL",
      locationResolved: null,
      types: ["school"],
      mode: "web",
      sources: [],
      searchProvider: "serper",
      llmProvider: "anthropic",
      llmModel: "m",
      promptVersion: "discovery@2",
      planned: 6,
    });
    r.runs.finish(runId, "succeeded", { inserted: 2, duplicate: 1 }, AT);
    expect(r.runs.get(runId)).toMatchObject({
      status: "succeeded",
      finishedAt: AT,
      counts: { planned: 6, inserted: 2, duplicate: 1 },
    });
    const pid = r.prospects.insertIfNew(
      {
        name: "Lincoln High",
        type: "school",
        location: "Springfield, IL",
        description: null,
        eventName: null,
        eventDate: "2026-11-07",
        eventDateText: null,
        website: "https://lincoln.example/",
        calendarFeedUrl: null,
        mainEmail: null,
        mainPhone: null,
        address: null,
        provenance: "web_search",
        fieldSources: {},
        searchRunId: runId,
        dedupeKey: "host:lincoln.example",
      },
      AT,
    ) as number;
    r.prospects.addSources(pid, runId, [
      {
        url: "https://lincoln.example/",
        title: "Lincoln",
        snippet: null,
        kind: "organic",
        provider: "serper",
        retrievedAt: AT,
      },
      {
        url: "https://lincoln.example/",
        title: "dup",
        snippet: null,
        kind: "organic",
        provider: "serper",
        retrievedAt: AT,
      },
    ]);
    expect(r.prospects.update(pid, { status: "researching", notes: "call" }, AT)).toBe(true);
    expect(r.prospects.stats()).toMatchObject({ researching: 1, new: 0 });
    expect(r.prospects.list({ limit: 10, q: "linc" }).map((p) => p.id)).toEqual([pid]);
    expect(r.prospects.list({ limit: 10, q: "100%" })).toEqual([]);
    const c1 = r.contacts.insert(
      {
        prospectId: pid,
        name: "Pat Coach",
        title: null,
        email: "pat@lincoln.example",
        phone: null,
        provenance: "website",
        sourceUrl: null,
        verified: true,
        isPrimary: true,
        notes: null,
        dedupeKey: "email:pat@lincoln.example",
      },
      AT,
    );
    expect(r.contacts.fillNulls(c1, { title: "AD", email: "other@x.example" }, AT)).toBe(true);
    expect(r.contacts.get(c1)).toMatchObject({ title: "AD", email: "pat@lincoln.example" });
    expect(r.contacts.fillNulls(c1, { title: "Coach" }, AT)).toBe(false);
    const c2 = r.contacts.insert(
      {
        prospectId: pid,
        name: "Sam",
        title: null,
        email: null,
        phone: null,
        provenance: "manual",
        sourceUrl: null,
        verified: false,
        isPrimary: false,
        notes: null,
        dedupeKey: "name:sam|",
      },
      AT,
    );
    r.contacts.setPrimary(pid, c2, AT);
    expect(r.contacts.listFor(pid).map((c) => [c.id, c.isPrimary])).toEqual([
      [c2, true],
      [c1, false],
    ]);
    const oid = r.outreach.insert(
      {
        prospectId: pid,
        contactId: c1,
        recipientName: "Pat Coach",
        recipientEmail: "pat@lincoln.example",
        subject: "Hi",
        body: "Hello",
        origin: "llm",
        promptVersion: "outreach@2",
        notes: null,
      },
      AT,
    );
    expect(r.outreach.update(oid, { status: "sent", sentAt: AT }, AT)).toBe(true);
    expect(() => r.outreach.update(oid, { status: "sent", sentAt: null }, AT)).toThrow();
    r.usage.insert(
      {
        operationId: "op-1",
        operationKind: "discover",
        service: "search",
        provider: "serper",
        outcome: "ok",
        searchRunId: runId,
      },
      AT,
    );
    expect(r.usage.forOperation("op-1")).toMatchObject([{ service: "search", searchRunId: runId, at: AT }]);
    expect(r.usage.meter("search", "serper", "2026-10-06T00:00:00.000Z")).toEqual({ requests: 1, bytes: 0 });
    expect(r.config.load()).toBeNull();
    r.config.save(1, { llm: { provider: "anthropic" } });
    r.config.save(1, { llm: { provider: "openai" } });
    expect(r.config.load()).toEqual({ configVersion: 1, value: { llm: { provider: "openai" } } });
    // trash / restore / purge cascade (SM2)
    expect(r.prospects.purge(pid)).toBe(false);
    expect(r.prospects.trash(pid, AT)).toBe(true);
    expect(r.prospects.get(pid)).toBeNull();
    expect(r.prospects.get(pid, { includeTrashed: true })?.deletedAt).toBe(AT);
    expect(r.prospects.findByDedupeKey("host:lincoln.example")).toMatchObject({ id: pid, deletedAt: AT });
    expect(r.prospects.restore(pid, AT)).toBe(true);
    r.prospects.trash(pid, AT);
    expect(r.prospects.purgeTrashedBefore("2026-10-07T00:00:00.000Z")).toBe(1);
    expect(r.contacts.listFor(pid)).toEqual([]);
    // catalogue
    r.catalogue.insertType({
      id: "dental_practice",
      label: "Dental practice",
      pluralLabel: "dental practices",
      description: null,
      coverageNote: null,
      sortOrder: 15,
      enabled: true,
      origin: "user",
    });
    const tid = r.catalogue.insertTemplate({
      orgTypeId: "dental_practice",
      template: "dentists",
      sortOrder: 0,
      enabled: true,
    });
    expect(r.catalogue.listTemplates("dental_practice").map((t) => t.id)).toEqual([tid]);
    const mid = r.catalogue.insertMapping({
      orgTypeId: "dental_practice",
      sourceId: "osm_overpass",
      selector: { key: "amenity", values: ["dentist"] },
      enabled: true,
      sortOrder: 0,
    });
    expect(r.catalogue.updateMapping(mid, { enabled: false })).toBe(true);
    expect(r.catalogue.listMappings({ orgTypeId: "dental_practice" })).toMatchObject([
      { id: mid, enabled: false, builtin: false },
    ]);
    expect(r.catalogue.updateType("sports_team", { enabled: false })).toBe(true);
    expect(r.catalogue.listTypes().find((t) => t.id === "sports_team")?.enabled).toBe(false);
    expect(r.catalogue.typeInUse("school")).toBe(false);
    expect(() => r.catalogue.deleteType("other")).toThrow();
    expect(r.sources.setEnabled("osm_overpass", true)).toBe(true);
    expect(r.sources.get("osm_overpass")).toMatchObject({ enabled: true, optIn: true, licence: "ODbL-1.0" });
    // startup recovery
    r.runs.start({
      operationId: "op-2",
      locationInput: "X",
      locationQuery: "X",
      locationResolved: null,
      types: [],
      mode: "ai_knowledge",
      sources: [],
      searchProvider: null,
      llmProvider: null,
      llmModel: null,
      promptVersion: "discovery_ai_knowledge@2",
      planned: 0,
    });
    expect(r.runs.failRunning(AT)).toBe(1);
  });

  it("transaction: a throw or an aborted signal rolls back (spec-R141)", async () => {
    const s = track(await createSqliteStoreOpener().open(":memory:"));
    const ac = new AbortController();
    expect(() =>
      s.transaction((tx) => {
        tx.config.save(1, { a: 1 });
        ac.abort();
      }, ac.signal),
    ).toThrow("Cancelled");
    expect(s.repos.config.load()).toBeNull();
    expect(() =>
      s.transaction((tx) => {
        tx.config.save(1, { a: 1 });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(s.repos.config.load()).toBeNull();
    // nested call joins the outer transaction (savepoint)
    s.transaction(() => s.transaction((tx) => tx.config.save(2, { b: 2 })));
    expect(s.repos.config.load()).toEqual({ configVersion: 2, value: { b: 2 } });
  });

  it("backup (online, integrity-checked) and offline restore with identity checks (spec-R099, R101)", async () => {
    const opener = createSqliteStoreOpener();
    const file = path.join(dir, "cf.sqlite3");
    const s = await opener.open(file);
    s.repos.config.save(1, { v: "original" });
    const bk = await s.backup(path.join(dir, "backups", "manual.sqlite3"));
    expect(bk.bytes).toBeGreaterThan(0);
    s.repos.config.save(1, { v: "changed" });
    // restore refused while open
    expect((await errorOf(opener.restore(file, bk.path, { backupDir: path.join(dir, "backups") }))).message).toMatch(
      /^busy/,
    );
    s.close();
    // corrupt / foreign / newer candidates refused
    const junk = path.join(dir, "junk.sqlite3");
    writeFileSync(junk, "not a database at all, just text".repeat(100));
    expect((await errorOf(opener.restore(file, junk, { backupDir: path.join(dir, "backups") }))).code).toBe("corrupt");
    const foreign = path.join(dir, "foreign.sqlite3");
    const f = new Database(foreign);
    f.exec("CREATE TABLE t (x)");
    f.close();
    expect((await errorOf(opener.restore(file, foreign, { backupDir: path.join(dir, "backups") }))).code).toBe(
      "foreign_database",
    );
    const newer = path.join(dir, "newer.sqlite3");
    (await openSqlite(newer)).close();
    const n = new Database(newer);
    n.pragma("user_version = 7");
    n.close();
    expect((await errorOf(opener.restore(file, newer, { backupDir: path.join(dir, "backups") }))).code).toBe(
      "newer_version",
    );
    // valid candidate restored with a pre-restore backup
    const res = await opener.restore(file, bk.path, { backupDir: path.join(dir, "backups") });
    expect(res.preRestoreBackup && existsSync(res.preRestoreBackup)).toBe(true);
    const back = track(await opener.open(file));
    expect(back.repos.config.load()?.value).toEqual({ v: "original" });
  });

  it("restore is atomic (A02 F6): a WAL-mode candidate keeps its -wal data; a failure before the rename leaves the live file untouched", async () => {
    const opener = createSqliteStoreOpener();
    const file = path.join(dir, "cf.sqlite3");
    const s = await opener.open(file);
    s.repos.config.save(1, { v: "live" });
    s.close();
    // a hand-made WAL-mode candidate whose latest write is only in its -wal sidecar
    const src = path.join(dir, "src.sqlite3");
    const w = await openSqlite(src);
    w.close();
    const raw = new Database(src);
    raw.pragma("journal_mode = WAL");
    raw.pragma("wal_autocheckpoint = 0");
    raw
      .prepare("INSERT INTO app_config(id, config_version, value_json) VALUES (1, 1, ?)")
      .run(JSON.stringify({ v: "in-wal" }));
    expect(existsSync(`${src}-wal`)).toBe(true);
    const cand = path.join(dir, "cand.sqlite3");
    copyFileSync(src, cand);
    copyFileSync(`${src}-wal`, `${cand}-wal`);
    raw.close();
    // a failure before the rename (the pre-restore backup cannot be written): the live file is unchanged, no temp left
    const blocker = path.join(dir, "not-a-dir");
    writeFileSync(blocker, "x");
    await expect(opener.restore(file, cand, { backupDir: blocker })).rejects.toThrow();
    expect(existsSync(`${file}.restore-tmp`)).toBe(false);
    const still = await opener.open(file);
    expect(still.repos.config.load()?.value).toEqual({ v: "live" });
    still.close();
    // the real restore takes the candidate's WAL content and leaves a single rollback-journal file
    await opener.restore(file, cand, { backupDir: path.join(dir, "backups") });
    expect(existsSync(`${file}.restore-tmp`)).toBe(false);
    const probe = new Database(file, { readonly: true });
    expect(probe.pragma("journal_mode", { simple: true })).toBe("delete");
    probe.close();
    const back = track(await opener.open(file));
    expect(back.repos.config.load()?.value).toEqual({ v: "in-wal" });
  });

  it("testkit temp-db: migrated file store, disposed cleanly", async () => {
    const t = await tempDb();
    expect([t.store.schemaVersion, t.store.repos.sources.list().length]).toEqual([LATEST, 11]);
    seedRecords(t.store);
    expect(t.store.repos.records.query({ sourceIds: ["osm_extract"] }).length).toBe(11);
    t.dispose();
    expect(existsSync(t.dir)).toBe(false);
  });

  it("read-only open refuses a pending migration and never writes", async () => {
    const file = path.join(dir, "ro.sqlite3");
    const raw = new Database(file);
    raw.close();
    expect((await errorOf(openSqlite(file, { readOnly: true }))).code).toBe("read_only_pending");
    (await openSqlite(file)).close();
    const ro = track(await openSqlite(file, { readOnly: true }));
    expect(ro.readOnly).toBe(true);
    expect(() => ro.repos.config.save(1, {})).toThrow();
  });
});
