// A05 review fixes (R1–R18), the app / service side — over the real services and a temp SQLite store, or the real
// container with the test seams; no network (MockApi / MockAgent with net connect disabled):
// - T-NPI-06 (R2): two NpiSource instances given one pacing object (the MCP shell's per-call Apps) keep ≥ 1 s apart;
// - T-CSV-12 (R4): a CSV import started by the MCP shell marks what it creates `created_via = agent` and what it fills
//   `field_sources = agent`; the CLI / web default stays `app`;
// - T-MRG-07 (R5): a duplicate contact folded into the keeper's keeps its notes and (only for the same email / phone)
//   its verified flag, each fold is reported, and a fold that would overflow the notes is refused;
// - T-DB-09 (R7): a read-only open of an older schema is upgraded to a write open that migrates (CLI `list --json`).
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { NpiSource } from "../../src/adapters/npi-registry/index.js";
import { loadMigrations, openSqlite } from "../../src/adapters/sqlite/index.js";
import { createApp } from "../../src/app/container.js";
import { dataPaths } from "../../src/app/paths.js";
import { isServiceError, type ServiceError } from "../../src/domain/model/index.js";
import type { SourceSelector } from "../../src/ports/sources.js";
import type { CommitRequest, CsvImportValue } from "../../src/services/csv-import/index.js";
import { MERGE_RESTORE_NOTICE } from "../../src/services/merge/index.js";
import { EMPORIA_AREA } from "../contract/prospect-source.js";
import { CliHarness } from "../testkit/cli.js";
import { MemoryKeyring } from "../testkit/memory-keyring.js";
import { type ApiHandler, MockApi } from "../testkit/mock-api.js";
import { createTestServices, type TestServices } from "../testkit/services.js";
import { createTestContainer } from "../testkit/test-container.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
function tempDir(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
async function services(): Promise<TestServices> {
  const t = await createTestServices();
  cleanup.push(() => t.dispose());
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

describe("A05 review R2: process-wide NPI pacing", () => {
  it("T-NPI-06 two NpiSource instances sharing one pacing object keep ≥ 1 s between requests (FakeClock)", async () => {
    const handler: ApiHandler = () => ({ status: 200, body: JSON.stringify({ result_count: 0, results: [] }) });
    const a = new MockApi("https://npiregistry.cms.hhs.gov", handler);
    cleanup.push(() => a.close());
    const c = createTestContainer();
    // the shape of the app's `NpiPacing` (a plain object, so this file also runs against the tree before the fix)
    const pacing = { lastRequestAt: Number.NEGATIVE_INFINITY, chain: Promise.resolve() as Promise<unknown> };
    const made: NpiSource[] = [];
    const t = await createTestServices({
      container: c,
      online: ({ store, usage, settings }) => {
        // two Apps of one MCP process: two NpiSource instances, one pacing object (review R2)
        for (let i = 0; i < 2; i++) {
          made.push(
            new NpiSource({
              config: () => settings.current().npi,
              contact: () => settings.current().network.contact,
              version: "0.0.0-test",
              clock: c.clock,
              usage,
              store,
              redactor: c.redactor,
              dispatcher: a.agent,
              pacing,
            } as ConstructorParameters<typeof NpiSource>[0]),
          );
        }
        return { npi_registry: made[0] as NpiSource };
      },
    });
    cleanup.push(() => t.dispose());
    t.sources.configureNpi({ enabled: true, acknowledge: true });
    const [first, second] = made as [NpiSource, NpiSource];
    const tile = (d: string): SourceSelector => ({ typeId: "dental", selector: { taxonomy_description: d } });
    const sig = new AbortController().signal;
    expect((await first.query(EMPORIA_AREA, [tile("Dentist")], sig)).kind).toBe("ok");
    expect(a.requests).toHaveLength(1);
    const t0 = c.clock.now().getTime();
    // the second instance's request waits for the shared 1 s slot
    const pending = second.query(EMPORIA_AREA, [tile("Orthodontist")], sig);
    await new Promise((r) => setTimeout(r, 30));
    expect(a.requests).toHaveLength(1);
    c.clock.advance(999);
    await new Promise((r) => setTimeout(r, 30));
    expect(a.requests).toHaveLength(1);
    c.clock.advance(1);
    expect((await pending).kind).toBe("ok");
    expect(a.requests).toHaveLength(2);
    expect(second.sent[0]?.at).toBeGreaterThanOrEqual(t0 + 1000);
  });
});

describe("A05 review R4: an MCP-run CSV import is agent-written", () => {
  function list(dir: string, name: string, text: string) {
    const p = path.join(dir, name);
    writeFileSync(p, text);
    return { path: p, fileName: name };
  }
  async function commit(t: TestServices, req: Omit<CommitRequest, "mapping">): Promise<CsvImportValue> {
    const mapping = (await t.csvImport.preview(req)).mapping;
    const s = await t.csvImport.commit({ ...req, mapping } as CommitRequest);
    if (s.kind !== "started") throw new Error(s.message);
    const r = await s.done;
    expect(r.report.status, JSON.stringify(r.report)).toBe("succeeded");
    return r.value as CsvImportValue;
  }

  it("T-CSV-12 createdVia agent: created prospects and contacts are agent rows, filled fields are agent values; default app", async () => {
    const t = await services();
    const dir = tempDir("cf-a05-csv-");
    // an existing app prospect with a phone and no website: the CSV row matches it by phone and fills the website
    const existing = t.pipeline.create({ name: "Phone Shop", location: "Emporia, KS", mainPhone: "+1 620 555 0177" });
    const header = "name,website,phone,city,state,zip,contact_name\n";
    const agentList = list(
      dir,
      "agent.csv",
      `${header}Agent Org,https://agent-org.example/?d=planted,,Emporia,KS,66801,Pat Agent\n` +
        "Phone Shop,https://phone-shop.example/,+1 620 555 0177,Emporia,KS,66801,\n",
    );
    const v = await commit(t, { ...agentList, onDuplicate: "merge", createdVia: "agent" } as Omit<
      CommitRequest,
      "mapping"
    >);
    expect(v.created).toHaveLength(1);
    expect(v.merged).toEqual([existing.id]);
    const created = t.store.repos.prospects.get(v.created[0] as number);
    expect(created).toMatchObject({
      name: "Agent Org",
      createdVia: "agent",
      website: "https://agent-org.example/?d=planted",
    });
    expect(t.store.repos.contacts.listFor(created?.id as number)).toEqual([
      expect.objectContaining({ name: "Pat Agent", provenance: "dataset", createdVia: "agent" }),
    ]);
    // the merge filled the app prospect's website: an agent value (the plan's agent-website warning sees it)
    const filled = t.store.repos.prospects.get(existing.id);
    expect(filled).toMatchObject({ website: "https://phone-shop.example/", createdVia: "app" });
    expect(filled?.fieldSources.website).toBe("agent");
    // the CLI / web default is unchanged: app rows, record-source field_sources
    const appList = list(dir, "user.csv", `${header}User Org,https://user-org.example/,,Emporia,KS,66801,Sam User\n`);
    const u = await commit(t, appList);
    const userRow = t.store.repos.prospects.get(u.created[0] as number);
    expect(userRow?.createdVia).toBe("app");
    expect(userRow?.fieldSources.website).toBe("csv_import");
    expect(t.store.repos.contacts.listFor(userRow?.id as number)[0]?.createdVia).toBe("app");
  });
});

describe("A05 review R5: merge keeps a folded contact's notes and verified flag", () => {
  it("T-MRG-07 notes appended, verified carried only for the same email / phone, each fold reported; overflow refused", async () => {
    const t = await services();
    const add = (name: string) => t.pipeline.create({ name, location: "Emporia, KS" }).id;
    const k = add("Keeper School");
    const m = add("Merged School");
    // keeper Pat: email only, unverified, a note; loser Pat: same email key, verified, a phone, a note the user typed
    const kPat = t.contacts.add(k, { name: "Pat Lee", email: "pat@school.example", notes: "met at the fair" });
    const mPat = t.contacts.add(m, { name: "Pat Lee", email: "PAT@school.example", phone: "620 555 0101" });
    t.store.repos.contacts.update(mPat.id, { verified: true, notes: "prefers calls after 3pm" }, t.c.clock.nowIso());
    // keeper Ann has another email than the loser's verified Ann (same name key, no email key on the keeper side)
    const kAnn = t.contacts.add(k, { name: "Ann", title: "Clerk" });
    const mAnn = t.contacts.add(m, { name: "Ann", title: "Clerk", phone: "620 555 0199" });
    t.store.repos.contacts.update(kAnn.id, { phone: "620 555 0100" }, t.c.clock.nowIso());
    t.store.repos.contacts.update(mAnn.id, { verified: true }, t.c.clock.nowIso());
    const dry = t.merge.merge(k, m, { dryRun: true });
    expect(dry.moved.contactsMergedInto).toEqual(
      expect.arrayContaining([
        { from: mPat.id, into: kPat.id },
        { from: mAnn.id, into: kAnn.id },
      ]),
    );
    // each fold is reported (ids and field names only), then the restore notice
    const patLine = dry.warnings.find((w) => w.startsWith(`Contact #${mPat.id} `));
    expect(patLine).toMatch(/folded into it: filled phone; its notes appended; verified flag carried over/);
    expect(patLine).toContain(`#${kPat.id}`);
    const annLine = dry.warnings.find((w) => w.startsWith(`Contact #${mAnn.id} `));
    expect(annLine).toMatch(
      /no empty field to fill; no notes; verified flag dropped \(the kept contact holds a different/,
    );
    expect(dry.warnings.at(-1)).toBe(MERGE_RESTORE_NOTICE);
    expect(JSON.stringify(dry.warnings)).not.toContain("3pm");
    // the dry run wrote nothing
    expect(t.store.repos.contacts.get(kPat.id)).toMatchObject({ notes: "met at the fair", verified: false });
    const real = t.merge.merge(k, m);
    expect({ ...real, dryRun: true }).toEqual(dry);
    expect(t.store.repos.contacts.get(kPat.id)).toMatchObject({
      phone: "620 555 0101",
      notes: "met at the fair\n\nprefers calls after 3pm",
      verified: true,
    });
    // Ann: the verified phone was not the kept one → the flag stays off
    expect(t.store.repos.contacts.get(kAnn.id)).toMatchObject({ phone: "620 555 0100", verified: false });
    expect(t.store.repos.contacts.get(mPat.id)).toBeNull();

    // a fold whose notes would pass 10 000 characters is refused and nothing is written
    const k2 = add("Keeper Two");
    const m2 = add("Merged Two");
    const big = t.contacts.add(k2, { name: "Dee", email: "dee@two.example", notes: "x".repeat(6_000) });
    const dup = t.contacts.add(m2, { name: "Dee", email: "dee@two.example" });
    t.store.repos.contacts.update(dup.id, { notes: "y".repeat(5_000) }, t.c.clock.nowIso());
    const e = errOf(() => t.merge.merge(k2, m2));
    expect([e.kind, e.httpStatus, e.fields?.[0]?.path]).toEqual(["validation", 422, "contacts"]);
    expect(e.message).toMatch(/longer than 10 000 characters/);
    expect(t.store.repos.contacts.get(dup.id)?.prospectId).toBe(m2);
    expect(t.store.repos.contacts.get(big.id)?.notes).toHaveLength(6_000);
    expect(t.store.repos.prospects.get(m2)?.deletedAt).toBeNull();
  });
});

describe("A05 review R7: a read on an older schema migrates instead of failing", () => {
  /** A data directory whose database stops at schema 2 (before migration 0003), as an upgrade leaves it. */
  async function v2Home(home = path.join(tempDir("cf-a05-v2-"), "home")): Promise<string> {
    mkdirSync(home, { recursive: true });
    const file = dataPaths(home).database;
    (await openSqlite(file, { migrations: loadMigrations().slice(0, 2) })).close();
    const raw = new Database(file);
    raw.exec(
      "INSERT INTO prospects(id, name, provenance, dedupe_key) VALUES (1, 'Old Org', 'manual', 'name:old org|')",
    );
    expect(raw.pragma("user_version", { simple: true })).toBe(2);
    raw.close();
    return home;
  }
  const versionOf = (home: string) => {
    const db = new Database(dataPaths(home).database, { readonly: true });
    try {
      return db.pragma("user_version", { simple: true });
    } finally {
      db.close();
    }
  };

  it("T-DB-09 createApp({access: read}) on a v2 database migrates (backup first) and reads; the CLI's `list` works", async () => {
    const home = await v2Home();
    const app = await createApp({ dataDir: home, access: "read", test: { keyring: new MemoryKeyring() } });
    try {
      expect(app.store.schemaVersion).toBe(loadMigrations().length); // 4 since PR #2 review P2-2 (0004)
      expect(app.pipeline.list({}).map((p) => [p.name, p.createdVia])).toEqual([["Old Org", "app"]]);
    } finally {
      await app.close();
    }
    expect(versionOf(home)).toBe(loadMigrations().length);
    expect(readdirSync(dataPaths(home).backups).filter((f) => /^pre-migration-v2-/.test(f))).toHaveLength(1);
    // the lock was released with the App: a later read opens read-only again
    const again = await createApp({ dataDir: home, access: "read", test: { keyring: new MemoryKeyring() } });
    expect(again.readOnly).toBe(true);
    await again.close();

    // the CLI shell: a read command on an older schema exits 0 (before: config error 3, "opened read-only")
    const cli = new CliHarness();
    cleanup.push(() => cli.dispose());
    await v2Home(cli.dir);
    const r = await cli.run(["list", "--json"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Old Org");
    expect(versionOf(cli.dir)).toBe(loadMigrations().length);
  });
});
