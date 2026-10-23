// MS10 exit gate: T-EXP-01..07, T-TRASH-06, T-LOC-01 (service part, recheck N3d), T-LOC-05, T-LOC-06 — export,
// backup / restore and the geocode use case over a real store and the testkit fakes.
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { APPLICATION_ID, loadMigrations, type Migration, openSqlite } from "../../src/adapters/sqlite/index.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import { CONTACT_CSV_COLUMNS, ExportEnvelopeSchema, PROSPECT_CSV_COLUMNS } from "../../src/services/export/index.js";
import {
  chooseCandidate,
  editLocation,
  GEOCODER_DOWN_MESSAGE,
  geocodeDisclosure,
} from "../../src/services/geocode/index.js";
import { PURGE_CONFIRMATION_TEXT } from "../../src/services/trash/index.js";
import { FakeGeocoder, nominatimFixture } from "../testkit/fake-geocoder.js";
import { FakeLlm } from "../testkit/fake-llm.js";
import { FakeSearch } from "../testkit/fake-search.js";
import { configureProviders, createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";

const SENTINELS = ["serper-SENTINEL-0002", "serpapi-SENTINEL-0003", "gcse-SENTINEL-0004", "sk-ant-SENTINEL-0001"];
const live: TestServices[] = [];
afterEach(() => {
  for (const t of live.splice(0)) t.dispose();
});
async function services(opts: Parameters<typeof createTestServices>[0] = {}): Promise<TestServices> {
  const t = await createTestServices(opts);
  live.push(t);
  await t.settings.setSecret("search:serper", SENTINELS[0] as string);
  await t.settings.setSecret("search:serpapi", SENTINELS[1] as string);
  await t.settings.setSecret("search:google_cse", SENTINELS[2] as string);
  await t.settings.setSecret("llm:anthropic", SENTINELS[3] as string);
  return t;
}
async function errOf(p: Promise<unknown> | (() => unknown)): Promise<ServiceError> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (isServiceError(e)) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}
function seed(t: TestServices) {
  const a = t.pipeline.create({
    name: '=HYPERLINK("http://evil.example")',
    location: "Springfield, IL",
    website: "https://a.example/",
  });
  const b = t.pipeline.create({
    name: "Booster Club",
    location: "Springfield, IL",
    description: 'Line one\nline two, "quoted"',
  });
  const c = t.pipeline.create({ name: "Library", location: "Springfield, IL" });
  const d = t.pipeline.create({ name: "Trashed Org", location: "Springfield, IL" });
  t.trash.trash(d.id);
  t.contacts.add(a.id, { name: "Pat", title: "Director", email: "pat@a.example" });
  t.contacts.add(b.id, { name: "-Jo", phone: "+1 217 555 0100" });
  t.outreach.save(a.id, { subject: "Hello", body: "Text", origin: "manual" });
  t.store.repos.prospects.addSources(a.id, null, [
    {
      url: "https://a.example/",
      title: "A",
      snippet: "s",
      kind: "organic",
      provider: "serper",
      retrievedAt: t.c.clock.nowIso(),
    },
  ]);
  return { a, b, c, d };
}
const lines = (csv: string) => csv.split("\r\n").filter((l) => l !== "");

describe("export (MS10)", () => {
  it("T-EXP-01 prospects CSV: §Export formats header; 3 rows (4 with includeTrashed); formula guard applied", async () => {
    const t = await services();
    seed(t);
    const csv = t.exporter.prospectsCsv();
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(lines(csv)[0]).toBe(PROSPECT_CSV_COLUMNS.join(","));
    expect(lines(csv)[0]).toBe(
      "id,name,type,status,location,website,calendar_feed_url,main_email,main_phone,address,description,event_name,event_date,event_date_text,provenance,notes,created_at,updated_at,trashed_at,sources,licence",
    );
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.example"")"`);
    expect(csv).toContain('"Line one\nline two, ""quoted"""');
    expect(csv).not.toContain("Trashed Org");
    const all = t.exporter.prospectsCsv({ includeTrashed: true, bom: true });
    expect(all.startsWith("\uFEFF")).toBe(true);
    expect(all).toContain("Trashed Org");
    // 3 / 4 data rows (one description holds an embedded newline inside quotes)
    expect(csv.match(/,new,/g)).toHaveLength(3);
    expect(all.match(/,new,/g)).toHaveLength(4);
  });

  it("T-EXP-02 contacts CSV: prospect_id and prospect_name populated", async () => {
    const t = await services();
    const { a, b } = seed(t);
    const csv = t.exporter.contactsCsv();
    const rows = lines(csv);
    expect(rows[0]).toBe(CONTACT_CSV_COLUMNS.join(","));
    expect(rows).toHaveLength(3);
    const byName = Object.fromEntries(rows.slice(1).map((r) => [r.split(",")[3], r.split(",")]));
    expect(byName.Pat?.slice(1, 3)).toEqual([String(a.id), `"'=HYPERLINK(""http://evil.example"")"`]);
    expect(byName["'-Jo"]?.slice(1, 3)).toEqual([String(b.id), "Booster Club"]);
  });

  it("T-EXP-03 per-prospect JSON: versioned envelope with contacts, outreach, sources; schema-valid; no sentinel", async () => {
    const t = await services();
    const { a } = seed(t);
    const env = t.exporter.prospectJson(a.id);
    expect(ExportEnvelopeSchema.safeParse(env).success).toBe(true);
    expect(env).toMatchObject({
      format: "customer-finder-export",
      version: 1,
      exported_at: t.c.clock.nowIso(),
      attribution: [],
    });
    expect(env.prospects).toHaveLength(1);
    const p = env.prospects[0];
    expect(p?.contacts).toHaveLength(1);
    expect(p?.outreach).toHaveLength(1);
    expect(p?.sources).toEqual([expect.objectContaining({ url: "https://a.example/", provider: "serper" })]);
    const text = JSON.stringify(env);
    for (const s of SENTINELS) expect(text).not.toContain(s);
    const { d } = { d: t.pipeline.list({ trashed: "only" })[0] };
    expect((await errOf(() => t.exporter.prospectJson(d?.id as number))).httpStatus).toBe(404);
  });

  it("T-EXP-04 all JSON: every active prospect present", async () => {
    const t = await services();
    const { a, b, c, d } = seed(t);
    const env = t.exporter.allJson();
    expect(ExportEnvelopeSchema.safeParse(env).success).toBe(true);
    expect(env.prospects.map((p) => p.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(t.exporter.allJson({ includeTrashed: true }).prospects.map((p) => p.id)).toContain(d.id);
  });

  it("T-EXP-05 back up now: a file in backups/, integrity_check ok, same user_version, no sentinel bytes", async () => {
    const t = await services({ file: true });
    seed(t);
    const r = await t.backup.backupNow();
    expect(path.dirname(r.path)).toBe(t.backups.dir);
    expect(readdirSync(t.backups.dir)).toContain(path.basename(r.path));
    const db = new Database(r.path, { readonly: true });
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.pragma("user_version", { simple: true })).toBe(t.store.schemaVersion);
    expect((db.prepare("SELECT count(*) AS n FROM prospects").get() as { n: number }).n).toBe(4);
    db.close();
    const bytes = readFileSync(r.path).toString("latin1");
    for (const s of SENTINELS) expect(bytes).not.toContain(s);
  });

  it("T-EXP-05 retention: the last 10 automatic backups are kept, manual ones never pruned", async () => {
    const t = await services({ file: true });
    await t.backup.backupNow({ kind: "manual" });
    for (let i = 0; i < 12; i++) {
      t.c.clock.advance(1000);
      await t.backup.backupNow({ kind: "auto" });
    }
    const files = readdirSync(t.backups.dir).filter((f) => f.endsWith(".sqlite3"));
    expect(files.filter((f) => f.endsWith("-auto.sqlite3"))).toHaveLength(10);
    expect(files.filter((f) => f.endsWith("-manual.sqlite3"))).toHaveLength(1);
  });

  it("T-EXP-06 restore: corrupt / newer / foreign refused; busy while open; offline restore with a pre-restore backup", async () => {
    const t = await services({ file: true });
    seed(t);
    const good = (await t.backup.backupNow()).path;
    t.pipeline.create({ name: "Added after the backup" });
    const corrupt = path.join(t.backups.dir, "corrupt.bin");
    writeFileSync(corrupt, "this is not a database".repeat(100));
    const newer = path.join(t.backups.dir, "newer.bin");
    copyFileSync(good, newer);
    const n = new Database(newer);
    n.pragma("user_version = 99");
    n.close();
    const foreign = path.join(t.backups.dir, "foreign.bin");
    const f = new Database(foreign);
    f.exec("CREATE TABLE x (id INTEGER)");
    f.pragma(`application_id = ${APPLICATION_ID + 1}`);
    f.close();
    expect((await errOf(t.backup.restore(good))).httpStatus).toBe(422); // confirmation required
    const busy = await errOf(t.backup.restore(good, { confirm: true })); // the server holds the database open
    expect(busy.kind).toBe("operation_busy");
    expect(busy.httpStatus).toBe(409);
    t.store.close();
    const codes: string[] = [];
    for (const bad of [corrupt, newer, foreign]) {
      const e = await errOf(t.backup.restore(bad, { confirm: true }));
      expect(e.kind).toBe("validation");
      codes.push(String(e.details?.code));
    }
    expect(codes).toEqual(["corrupt", "newer_version", "foreign_database"]);
    const r = await t.backup.restore(good, { confirm: true });
    expect(r.preRestoreBackup).not.toBeNull();
    expect(readdirSync(t.backups.dir).some((x) => x === path.basename(r.preRestoreBackup as string))).toBe(true);
    const db = new Database(t.dbFile, { readonly: true });
    const names = (db.prepare("SELECT name FROM prospects").all() as { name: string }[]).map((x) => x.name);
    db.close();
    expect(names).not.toContain("Added after the backup");
    expect(names).toContain("Library");
  });

  it("T-EXP-07 pre-migration backup: a v1 database opened by an app expecting v2 is backed up before migrating", async () => {
    const t = await services({ file: true });
    seed(t);
    t.store.close();
    // the shipped schema is vN (N = number of shipped migrations); an app expecting vN+1 backs it up first
    const shipped = loadMigrations();
    const n = shipped.length;
    const m2: Migration[] = [
      ...shipped,
      {
        version: n + 1,
        name: `${String(n + 1).padStart(4, "0")}_test.sql`,
        sql: "CREATE TABLE test_extra (id INTEGER);",
      },
    ];
    const before = (await t.backups.list()).length;
    const s = await openSqlite(t.dbFile, { migrations: m2, backupDir: t.backups.dir });
    expect(s.schemaVersion).toBe(n + 1);
    s.close();
    const files = await t.backups.list();
    expect(files.length).toBe(before + 1);
    const pre = files.find((x) => x.name.startsWith(`pre-migration-v${n}-`));
    expect(pre).toBeDefined();
    const b = new Database(t.backups.pathOf(pre?.name as string), { readonly: true });
    expect(b.pragma("user_version", { simple: true })).toBe(n);
    b.close();
  });
});

describe("trash notice (MS10)", () => {
  it("T-TRASH-06 the purge confirmation text mentions existing backups", async () => {
    const t = await services();
    const p = t.pipeline.create({ name: "X" });
    t.trash.trash(p.id);
    const e = await errOf(() => t.trash.purge(p.id));
    expect(e.message).toBe(PURGE_CONFIRMATION_TEXT);
    expect(e.message).toMatch(/[Ee]xisting backups still contain/);
  });
});

describe("location (MS10)", () => {
  async function withDiscovery(geocoder = new FakeGeocoder()) {
    const c = createTestContainer({ geocoder, search: new FakeSearch("serper", { outcome: { kind: "empty" } }) });
    const t = await createTestServices({ container: c });
    live.push(t);
    await configureProviders(t);
    return t;
  }

  it("T-LOC-01 no type-ahead (service part): planning and running with typed text make zero geocoder requests", async () => {
    const t = await withDiscovery();
    for (const text of ["S", "Sp", "Springfield", "Springfield, I", "Springfield, IL"]) {
      t.discovery.plan({ location: text, mode: "web" });
    }
    await await t.discovery
      .run({ location: "Springfield, IL", mode: "web", confirm: true })
      .then((s) => (s.kind === "started" ? s.done : null));
    expect(t.c.geocoder.requests).toHaveLength(0);
    expect(
      t.store.repos.usage
        .between("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")
        .filter((u) => u.service === "geocode"),
    ).toHaveLength(0);
    // the disclosure names the endpoint before any resolve
    expect(geocodeDisclosure(t.settings.current().location.nominatimEndpoint)).toContain(
      "https://nominatim.openstreetmap.org",
    );
  });

  it("T-LOC-05 geocoder down (503 / timeout): the message; discovery with free text still works", async () => {
    const geocoder = new FakeGeocoder({
      springfield: { kind: "error", message: "HTTP 503", retryable: true },
      "springfield, il": { kind: "error", message: "timeout", retryable: true },
    });
    const t = await withDiscovery(geocoder);
    for (const q of ["Springfield", "Springfield, IL"]) {
      const r = await t.resolve(q).done;
      expect(r.report.status).toBe("failed");
      expect(r.report.error?.message).toBe(GEOCODER_DOWN_MESSAGE);
    }
    expect(
      t.store.repos.usage
        .between("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z")
        .filter((u) => u.service === "geocode"),
    ).toHaveLength(2);
    t.c.llm.push(FakeLlm.text('{"prospects":[{"name":"Org","type":"school"}]}'));
    const s = await t.discovery.run({ location: "Springfield, IL", mode: "ai_knowledge" });
    expect(s.kind).toBe("started");
    if (s.kind === "started") expect((await s.done).report.status).toBe("succeeded");
  });

  it("T-LOC-06 choose and edit: the short name is used; editing the text drops the resolution", async () => {
    const [emporia] = nominatimFixture();
    const t = await withDiscovery(
      new FakeGeocoder({
        emporia: { kind: "ok", candidates: nominatimFixture(), attribution: "© OpenStreetMap contributors" },
      }),
    );
    const r = await t.resolve("Emporia").done;
    expect(r.value?.candidates[0]?.shortName).toBe("Emporia, Kansas, US");
    expect(r.value?.attribution).toEqual({
      text: "© OpenStreetMap contributors",
      url: "https://www.openstreetmap.org/copyright",
    });
    const sel = chooseCandidate(emporia as NonNullable<typeof emporia>);
    expect(sel.text).toBe("Emporia, Kansas, US");
    expect(sel.resolved).toMatchObject({ osm_type: "relation", osm_id: 129669, state_code: "KS" });
    expect(sel.resolved?.boundingbox).toEqual([38.317932, 38.440708, -96.242061, -96.140525]);
    expect(t.discovery.plan({ location: sel.text, resolved: sel.resolved, mode: "web" }).queries[0]?.text).toBe(
      "high schools in Emporia, Kansas, US",
    );
    expect(editLocation(sel, "Emporia, Kansas, US")).toBe(sel);
    const edited = editLocation(sel, "Emporia, KS");
    expect(edited).toEqual({ text: "Emporia, KS", resolved: null });
    expect(t.discovery.plan({ location: edited.text, resolved: edited.resolved, mode: "web" }).queries[0]?.text).toBe(
      "high schools in Emporia, KS",
    );
  });
});
