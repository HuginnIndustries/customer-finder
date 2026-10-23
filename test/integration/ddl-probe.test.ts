// T-DB-02 (port-AH12): the 132 spec-ddl probe cases of test/fixtures/probes/probe.py + probe_a01.py, replayed as data
// through the real store (migration runner + better-sqlite3 connection of adapters/sqlite). Python semantics kept:
// `raises` = the statement fails with a database error; selector grammar and classification use the real domain
// module (spec-M37, the reference the probe's Python copy mirrors).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import {
  createSqliteStoreOpener,
  loadMigrations,
  openSqlite,
  type SqliteStore,
} from "../../src/adapters/sqlite/index.js";
import { classifyRecord, osmSelectorKept, validateSelector } from "../../src/domain/catalogue/index.js";
import type { SourceId } from "../../src/domain/model/index.js";

type Db = Database.Database;
type P = unknown[];
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const opened: SqliteStore[] = [];
const tmp: string[] = [];
afterAll(() => {
  for (const s of opened) s.close();
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
});

async function fresh(): Promise<Db> {
  const s = await createSqliteStoreOpener().open(":memory:");
  opened.push(s);
  return s.db;
}
function x(db: Db, sql: string, ...p: P): { changes: number; rows: unknown[][] } {
  const st = db.prepare(sql);
  if (st.reader) return { changes: 0, rows: st.raw().all(...p) as unknown[][] };
  return { changes: st.run(...p).changes, rows: [] };
}
const one = (db: Db, sql: string, ...p: P): unknown =>
  (
    db
      .prepare(sql)
      .raw()
      .get(...p) as unknown[] | undefined
  )?.[0];
const row = (db: Db, sql: string, ...p: P): unknown[] | undefined =>
  db
    .prepare(sql)
    .raw()
    .get(...p) as unknown[] | undefined;
const col = (db: Db, sql: string, ...p: P): unknown[] =>
  (
    db
      .prepare(sql)
      .raw()
      .all(...p) as unknown[][]
  ).map((r) => r[0]);
function raises(db: Db, sql: string, ...p: P): boolean {
  try {
    x(db, sql, ...p);
    return false;
  } catch (e) {
    return (e as Error).name === "SqliteError" || (e as { code?: string }).code?.startsWith("SQLITE") === true;
  }
}
const okStmt = (db: Db, sql: string): boolean => {
  x(db, sql);
  return true;
};
const integrityOk = (db: Db) => db.pragma("integrity_check", { simple: true }) === "ok";
const fkClean = (db: Db) => (db.pragma("foreign_key_check") as unknown[]).length === 0;
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = <T>(a: T[]) => [...a].sort((p, q) => (p < q ? -1 : p > q ? 1 : 0));

describe("T-DB-02 spec-ddl probe cases through the real store", () => {
  it("T-DB-02 all 132 probe checks pass (48 original + 84 A01)", async () => {
    const results: { name: string; pass: boolean }[] = [];
    const check = (name: string, cond: unknown) => results.push({ name, pass: Boolean(cond) });

    // ======================================================== probe.py (48)
    const con = await fresh();
    check(
      "migrations apply; user_version = the shipped version (2 since A04)",
      con.pragma("user_version", { simple: true }) === loadMigrations().length,
    );
    const V1_TYPES = [
      "school",
      "sports_team",
      "sports_league",
      "business",
      "church",
      "nonprofit",
      "event",
      "government",
      "other",
    ];
    const V1_QT: [string, string][] = [
      ["school", "high schools"],
      ["school", "school district"],
      ["school", "middle schools elementary schools"],
      ["sports_team", "youth sports leagues teams"],
      ["sports_team", "little league baseball softball"],
      ["sports_team", "travel sports teams"],
      ["sports_team", "recreational sports leagues"],
      ["sports_league", "sports leagues organizations"],
      ["sports_league", "community sports leagues"],
      ["business", "local businesses"],
      ["business", "new businesses opening"],
      ["business", "chamber of commerce"],
      ["church", "churches religious organizations"],
      ["church", "church groups ministries"],
      ["nonprofit", "nonprofit organizations community groups"],
      ["nonprofit", "charity organizations"],
      ["event", "upcoming events festivals"],
      ["event", "community events calendar"],
      ["event", "5K runs charity walks events"],
      ["event", "trade shows conferences"],
      ["government", "municipal offices fire departments"],
      ["government", "police departments parks recreation"],
    ];
    const typesSeeded = col(con, "SELECT id FROM org_types") as string[];
    check("seed: 33 org types", typesSeeded.length === 33 && V1_TYPES.every((t) => typesSeeded.includes(t)));
    const qt = new Set(
      (x(con, "SELECT org_type_id, template FROM query_templates").rows as string[][]).map(
        ([a, b]) => `${a}\u0000${b}`,
      ),
    );
    check("seed: 70 query templates incl. 22 v1", qt.size === 70 && V1_QT.every(([a, b]) => qt.has(`${a}\u0000${b}`)));
    check("integrity_check ok", integrityOk(con));
    check("foreign_key_check empty", fkClean(con));

    // failing migration rolls back (temp file so the state can be inspected after the runner closes it)
    const dir = mkdtempSync(path.join(tmpdir(), "cf-probe-"));
    tmp.push(dir);
    const bad = path.join(dir, "bad.sqlite3");
    const ddl = (loadMigrations()[0] as { sql: string }).sql;
    let failed = false;
    try {
      await openSqlite(bad, {
        migrations: [{ version: 1, name: "0001_init.sql", sql: `${ddl}\nCREATE TABLE broken (;\n` }],
      });
    } catch {
      failed = true;
    }
    const c2 = new Database(bad);
    check(
      "failing migration rolls back: user_version 0",
      failed &&
        c2.pragma("user_version", { simple: true }) === 0 &&
        one(c2, "SELECT count(*) FROM sqlite_master WHERE type='table'") === 0,
    );
    c2.close();

    const ts = one(con, "SELECT created_at FROM org_types LIMIT 1") as string;
    check("timestamp format ISO-8601 ms Z", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ts));

    check(
      "org type id must be a slug",
      raises(con, "INSERT INTO org_types(id,label,plural_label) VALUES ('School','S','s')"),
    );
    check(
      "org type id with dash rejected",
      raises(con, "INSERT INTO org_types(id,label,plural_label) VALUES ('dental-office','D','d')"),
    );
    x(
      con,
      "INSERT INTO org_types(id,label,plural_label,sort_order) VALUES ('dental_practice','Dental practice','dental practices',90)",
    );
    check("user-defined org type accepted (dental_practice)", true);
    check("deleting org type 'other' refused by trigger", raises(con, "DELETE FROM org_types WHERE id='other'"));

    const RUN =
      "INSERT INTO search_runs(operation_id,location_input,location_query,mode,search_provider,prompt_version) VALUES (?,?,?,?,?, 'discovery@2')";
    check("run: mode web requires a search provider", raises(con, RUN, "op0", "X", "X", "web", null));
    check(
      "run: ai_knowledge must not name a search provider",
      raises(con, RUN, "op0", "X", "X", "ai_knowledge", "serper"),
    );
    x(con, RUN, "op1", "Springfield, IL", "Springfield, IL", "web", "serper");
    check(
      "run: finished status requires finished_at",
      raises(con, "UPDATE search_runs SET status='succeeded' WHERE id=1"),
    );
    x(con, `UPDATE search_runs SET status='succeeded', finished_at=${NOW} WHERE id=1`);
    check("run: blank location rejected", raises(con, RUN, "op2", "  ", "x", "ai_knowledge", null));

    const PR =
      "INSERT INTO prospects(name,type,website,provenance,dedupe_key,event_date,search_run_id) VALUES (?,?,?,?,?,?,?)";
    x(
      con,
      PR,
      "Lincoln High",
      "school",
      "https://lincoln.example",
      "web_search",
      "host:lincoln.example",
      "2026-11-07",
      1,
    );
    check(
      "prospect: unknown type rejected by FK",
      raises(con, PR, "A", "School", null, "manual", "name:a|", null, null),
    );
    check("prospect: blank name rejected", raises(con, PR, "  ", "school", null, "manual", "name:b|", null, null));
    check(
      "prospect: 'assistant' provenance rejected",
      raises(con, PR, "C", "school", null, "assistant", "name:c|", null, null),
    );
    check(
      "prospect: schemeless website rejected",
      raises(con, PR, "D", "school", "example.com", "manual", "name:d|", null, null),
    );
    check(
      "prospect: javascript: website rejected",
      raises(con, PR, "E", "school", "javascript:alert(1)", "manual", "name:e|", null, null),
    );
    check(
      "prospect: upper-case HTTP:// rejected",
      raises(con, PR, "F", "school", "HTTP://f.example", "manual", "name:f|", null, null),
    );
    check(
      "prospect: https:// with empty host rejected",
      raises(con, PR, "G", "school", "https://", "manual", "name:g|", null, null),
    );
    check(
      "prospect: event_date 2026-02-30 rejected",
      raises(con, PR, "H", "event", null, "manual", "name:h|", "2026-02-30", null),
    );
    check(
      "prospect: event_date 'next Saturday' rejected",
      raises(con, PR, "I", "event", null, "manual", "name:i|", "next Saturday", null),
    );
    check(
      "prospect: duplicate dedupe_key rejected",
      raises(con, PR, "Lincoln HS", "school", null, "web_search", "host:lincoln.example", null, null),
    );
    x(
      con,
      "INSERT INTO prospects(name,type,provenance,dedupe_key) VALUES ('Dr Smile','dental_practice','manual','name:dr smile|')",
    );
    check(
      "deleting a referenced org type is refused (FK)",
      raises(con, "DELETE FROM org_types WHERE id='dental_practice'"),
    );
    check(
      "prospect: status 'converted' settable",
      x(con, "UPDATE prospects SET status='converted' WHERE id=1").changes === 1,
    );
    check(
      "prospect: converted -> qualified allowed",
      x(con, "UPDATE prospects SET status='qualified' WHERE id=1").changes === 1,
    );
    check("prospect: unknown status rejected", raises(con, "UPDATE prospects SET status='won' WHERE id=1"));
    check(
      "no customers table, no customer_id column",
      one(con, "SELECT count(*) FROM sqlite_master WHERE name='customers'") === 0 &&
        !(con.pragma("table_info(prospects)") as { name: string }[]).some((c) => c.name === "customer_id"),
    );

    x(
      con,
      "INSERT INTO prospect_sources(prospect_id,search_run_id,url,kind,provider) VALUES (1,1,'https://lincoln.example/a','organic','serper')",
    );
    check(
      "source: duplicate (prospect,url) rejected",
      raises(
        con,
        "INSERT INTO prospect_sources(prospect_id,url,kind,provider) VALUES (1,'https://lincoln.example/a','organic','serper')",
      ),
    );
    const C =
      "INSERT INTO contacts(prospect_id,name,email,provenance,dedupe_key,is_primary,verified) VALUES (?,?,?,?,?,?,?)";
    x(con, C, 1, "Pat Coach", "pat@lincoln.example", "website", "email:pat@lincoln.example", 1, 1);
    x(con, C, 1, "Sam Office", null, "manual", "name:sam office|", 0, 0);
    check(
      "contact: second primary rejected",
      raises(con, C, 1, "Lee", "lee@x.example", "website", "email:lee@x.example", 1, 0),
    );
    check(
      "contact: duplicate dedupe key rejected",
      raises(con, C, 1, "Pat C.", "pat@lincoln.example", "search", "email:pat@lincoln.example", 0, 0),
    );
    check("contact: 'assistant' provenance rejected", raises(con, C, 1, "Q", null, "assistant", "name:q|", 0, 0));
    const O =
      "INSERT INTO outreach(prospect_id,contact_id,recipient_name,recipient_email,subject,body,status,origin,prompt_version,sent_at) VALUES (?,?,?,?,?,?,?,?,?,?)";
    x(con, O, 1, 1, "Pat Coach", "pat@lincoln.example", "Hello", "Body", "drafted", "llm", "outreach@2", null);
    check(
      "outreach: 'sent' without sent_at rejected",
      raises(con, O, 1, 1, "P", "p@x", "S", "B", "sent", "manual", null, null),
    );
    check(
      "outreach: 'failed' status rejected",
      raises(con, O, 1, 1, "P", "p@x", "S", "B", "failed", "manual", null, "2026-10-06T00:00:00.000Z"),
    );
    check(
      "outreach: empty subject and body rejected",
      raises(con, O, 1, 1, "P", "p@x", " ", "", "drafted", "manual", null, null),
    );
    check(
      "outreach: llm origin without prompt_version rejected",
      raises(con, O, 1, 1, "P", "p@x", "S", "B", "drafted", "llm", null, null),
    );
    check(
      "outreach: 'assistant' origin rejected",
      raises(con, O, 1, 1, "P", "p@x", "S", "B", "drafted", "assistant", "x@1", null),
    );
    x(con, `UPDATE outreach SET status='sent', sent_at=${NOW} WHERE id=1`);
    check("outreach: mark sent with sent_at accepted", one(con, "SELECT status FROM outreach WHERE id=1") === "sent");
    x(con, "DELETE FROM contacts WHERE id=1");
    check(
      "deleting a contact detaches its outreach, keeps snapshot",
      eq(row(con, "SELECT contact_id, recipient_name FROM outreach WHERE id=1"), [null, "Pat Coach"]),
    );

    x(
      con,
      "INSERT INTO api_usage(operation_id,operation_kind,service,provider,outcome,prospect_id,search_run_id) VALUES ('op1','discover','search','serper','ok',1,1)",
    );
    check(
      "api_usage: service 'crawl' not in v1",
      raises(
        con,
        "INSERT INTO api_usage(operation_id,operation_kind,service,provider,outcome) VALUES ('x','discover','crawl','c','ok')",
      ),
    );
    x(con, `UPDATE prospects SET deleted_at=${NOW} WHERE id=1`);
    x(con, "DELETE FROM prospects WHERE id=1 AND deleted_at IS NOT NULL");
    const counts = ["contacts", "outreach", "prospect_sources"].map((t) =>
      one(con, `SELECT count(*) FROM ${t} WHERE prospect_id=1`),
    );
    check("purge cascades to contacts, outreach and sources", eq(counts, [0, 0, 0]));
    check(
      "purge keeps the usage ledger row with prospect_id NULL",
      eq(row(con, "SELECT prospect_id FROM api_usage WHERE operation_id='op1'"), [null]),
    );
    x(con, "DELETE FROM search_runs WHERE id=1");
    check("deleting a run sets prospects.search_run_id NULL", fkClean(con));
    x(con, "INSERT INTO app_config(id,config_version,value_json) VALUES (1,1,'{}')");
    check(
      "app_config: second row rejected",
      raises(con, "INSERT INTO app_config(id,config_version,value_json) VALUES (2,1,'{}')"),
    );
    check("app_config: invalid JSON rejected", raises(con, "UPDATE app_config SET value_json='{' WHERE id=1"));
    check("final integrity_check ok", integrityOk(con));
    const nOriginal = results.length;

    // ======================================================== probe_a01.py (84)
    const a = await fresh();
    const src = new Map(
      (x(a, "SELECT id, kind, opt_in, enabled, network, licence FROM sources").rows as unknown[][]).map((r) => [
        r[0],
        r.slice(1),
      ]),
    );
    const sv = (id: string) => src.get(id) as unknown[];
    check("A01 sources: 11 built-in sources seeded", src.size === 11);
    check(
      "A01 sources: Overpass, NPI opt-in and disabled",
      eq(sv("osm_overpass").slice(1, 3), [1, 0]) && eq(sv("npi_registry").slice(1, 3), [1, 0]),
    );
    check(
      "A01 sources: offline need no opt-in; csv_import no network",
      sv("osm_extract")[1] === 0 && sv("nces_ccd")[1] === 0 && sv("csv_import")[3] === "none",
    );
    check(
      "A01 sources: OSM sources carry ODbL-1.0",
      sv("osm_extract")[4] === "ODbL-1.0" && sv("osm_overpass")[4] === "ODbL-1.0",
    );
    check(
      "A01 sources: a dataset marked opt-in is rejected",
      raises(
        a,
        "INSERT INTO sources(id,kind,title,publisher,licence,network,opt_in,enabled) VALUES ('x','dataset','x','x','x','fixed_host',1,0)",
      ),
    );
    check("A01 sources: deleting a built-in source is refused", raises(a, "DELETE FROM sources WHERE id='nces_pss'"));
    check(
      "A01 sources: unknown kind rejected",
      raises(
        a,
        "INSERT INTO sources(id,kind,title,publisher,licence,network) VALUES ('y','scraper','y','y','y','none')",
      ),
    );
    check(
      "A01 org_types: approved AI suggestion stored with origin 'suggested'",
      x(
        a,
        "INSERT INTO org_types(id,label,plural_label,origin) VALUES ('sign_shop_buyer','Sign buyer','sign buyers','suggested')",
      ).changes === 1,
    );
    check(
      "A01 org_types: builtin=1 with origin 'user' rejected",
      raises(a, "INSERT INTO org_types(id,label,plural_label,builtin,origin) VALUES ('zz','Z','z',1,'user')"),
    );
    check(
      "A01 org_types: every built-in type except other has >= 2 templates",
      one(
        a,
        "SELECT count(*) FROM org_types t WHERE t.builtin=1 AND t.id<>'other' AND (SELECT count(*) FROM query_templates q WHERE q.org_type_id=t.id) < 2",
      ) === 0,
    );

    const maps = x(a, "SELECT org_type_id, source_id, selector_json FROM type_source_mappings").rows as [
      string,
      string,
      string,
    ][];
    const bySrc: Record<string, number> = {};
    for (const [, s] of maps) bySrc[s] = (bySrc[s] ?? 0) + 1;
    check(
      "A01 mappings seeded per source",
      (bySrc.osm_extract ?? 0) > 0 &&
        bySrc.osm_overpass === bySrc.osm_extract &&
        ["nces_ccd", "nces_pss", "ipeds_hd", "irs_bmf", "usgs_structures", "npi_registry"].every((k) => k in bySrc),
    );
    check(
      "A01 mappings: a selector for web_search is refused",
      raises(
        a,
        "INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','web_search','{}')",
      ),
    );
    check(
      "A01 mappings: a selector for csv_import is refused",
      raises(
        a,
        "INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','csv_import','{}')",
      ),
    );
    const mid = one(a, "SELECT id FROM type_source_mappings WHERE source_id='nces_pss'");
    check(
      "A01 mappings: re-pointing to ai_knowledge refused",
      raises(a, "UPDATE type_source_mappings SET source_id='ai_knowledge' WHERE id=?", mid),
    );
    check(
      "A01 mappings: JSON array selector rejected",
      raises(
        a,
        "INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','osm_extract','[1]')",
      ),
    );
    check(
      "A01 mappings: exact duplicate mapping rejected",
      raises(
        a,
        `INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','nces_ccd','{"file":"school"}')`,
      ),
    );
    const invalid = maps.filter(([, s, j]) => {
      const sel = JSON.parse(j) as Record<string, unknown>;
      const v = validateSelector(s, sel);
      const osmKept = !s.startsWith("osm_") || osmSelectorKept(sel as { key: string; values: string[] });
      return !v.ok || !osmKept;
    });
    check(
      `A01 mappings: all ${maps.length} seeded selectors validate (grammar + OSM import keys)`,
      invalid.length === 0,
    );
    const patOk = (p: string) => validateSelector("osm_extract", { key: "amenity", values: ["*"], name_regex: p }).ok;
    const seededPats = sorted([
      ...new Set(
        maps
          .map(([, , j]) => (JSON.parse(j) as { name_regex?: string }).name_regex)
          .filter((p): p is string => p !== undefined),
      ),
    ]);
    check(
      "review F15: every seeded name_regex is a literal alternation",
      seededPats.length > 0 && seededPats.every(patOk),
    );
    check(
      "review F15: metacharacter patterns refused",
      !["(a+)+$", "Rot.*", "a{1,99}", "x|".repeat(30), ""].some(patOk),
    );

    const mappingRows = maps.map(([orgTypeId, sourceId, j]) => ({
      orgTypeId,
      sourceId,
      selector: JSON.parse(j) as Record<string, unknown>,
      enabled: true,
    }));
    const classify = (s: SourceId, codes: Record<string, string | number>, name: string) =>
      classifyRecord(s, codes, name, mappingRows);
    const cases: [SourceId, Record<string, string | number>, string, string[]][] = [
      ["osm_extract", { amenity: "school" }, "Emporia High School", ["school"]],
      ["osm_extract", { leisure: "fitness_centre", sport: "yoga" }, "Prairie Yoga", ["fitness", "studio"]],
      ["osm_extract", { amenity: "fast_food", "brand:wikidata": "Q1" }, "Burger Chain", ["food_drink"]],
      ["osm_extract", { shop: "vacant" }, "Empty Store", []],
      ["osm_extract", { shop: "hairdresser" }, "Shear Joy", ["retail", "salon_beauty"]],
      ["osm_extract", { amenity: "community_centre" }, "Rotary Hall", ["civic_club", "government"]],
      ["osm_extract", { craft: "plumber" }, "Flint Hills Plumbing", ["trades"]],
      ["osm_extract", { place: "farm" }, "Cottonwood Farm", ["farm"]],
      ["nces_ccd", { file: "lea" }, "Emporia USD", ["school_district"]],
      [
        "irs_bmf",
        { ntee: "X21", subsection: "03", classification: "7", foundation: "10" },
        "",
        ["church", "nonprofit"],
      ],
      ["irs_bmf", { ntee: "", subsection: "03", classification: "7", foundation: "10" }, "", ["church", "nonprofit"]],
      ["irs_bmf", { ntee: "X82", subsection: "03", classification: "1", foundation: "15" }, "", ["nonprofit"]],
      ["irs_bmf", { ntee: "S80", subsection: "04", classification: "1" }, "", ["civic_club"]],
      [
        "irs_bmf",
        { ntee: "N63", subsection: "03", classification: "1" },
        "",
        ["nonprofit", "sports_league", "sports_team"],
      ],
      ["irs_bmf", { ntee: "S41", subsection: "06", classification: "3" }, "", ["business_association"]],
      ["irs_bmf", { ntee: "P33", subsection: "03", classification: "1" }, "", ["childcare", "nonprofit"]],
      ["usgs_structures", { layer: 16, fcode: 74026 }, "Emporia Fire Department", ["public_safety"]],
      ["usgs_structures", { layer: 4 }, "City Hall", ["government"]],
      ["npi_registry", { taxonomy_query: "Clinic*" }, "Family Clinic", ["healthcare"]],
    ];
    const wrong = cases
      .filter(([s, c, n, want]) => !eq(classify(s, c, n), want))
      .map(([s, c, n, want]) => ({ s, n: n || c, got: classify(s, c, n), want }));
    check(`A01 reference classification: ${cases.length} code cases ${JSON.stringify(wrong)}`, wrong.length === 0);
    const noStruct = sorted(
      col(
        a,
        "SELECT id FROM org_types WHERE builtin = 1 AND id NOT IN (SELECT org_type_id FROM type_source_mappings)",
      ) as string[],
    );
    check(
      "A01 built-in types without a structured source",
      eq(noStruct, ["event", "hoa", "other"]) && Boolean(one(a, "SELECT coverage_note FROM org_types WHERE id='hoa'")),
    );

    const IR =
      "INSERT INTO import_runs(source_id,kind,url,file_name,sha256,mapping_json,vintage,request_hash,expires_at,status,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)";
    const fin = "2026-10-06T00:00:00.000Z";
    const sha = "a".repeat(64);
    check(
      "A01 import_runs: succeeded download without vintage rejected",
      raises(
        a,
        IR,
        "nces_ccd",
        "download",
        "https://nces.ed.gov/x.zip",
        null,
        sha,
        null,
        null,
        null,
        null,
        "succeeded",
        fin,
      ),
    );
    check(
      "A01 import_runs: running row with finished_at rejected",
      raises(
        a,
        IR,
        "nces_ccd",
        "download",
        "https://nces.ed.gov/x.zip",
        null,
        null,
        null,
        null,
        null,
        null,
        "running",
        fin,
      ),
    );
    check(
      "A01 import_runs: csv without sha256/mapping rejected",
      raises(a, IR, "csv_import", "csv", null, "list.csv", null, null, null, null, null, "running", null),
    );
    check(
      "A01 import_runs: csv with a url rejected",
      raises(
        a,
        IR,
        "csv_import",
        "csv",
        "https://x.example/a.csv",
        "a.csv",
        sha,
        "{}",
        null,
        null,
        null,
        "running",
        null,
      ),
    );
    check(
      "A01 import_runs: online query without cache key/expiry rejected",
      raises(
        a,
        IR,
        "osm_overpass",
        "online_query",
        "https://overpass-api.de/api/interpreter",
        null,
        null,
        null,
        null,
        null,
        null,
        "running",
        null,
      ),
    );
    check(
      "A01 import_runs: malformed sha256 rejected",
      raises(
        a,
        IR,
        "nces_ccd",
        "download",
        "https://nces.ed.gov/x.zip",
        null,
        "XYZ",
        null,
        "2025-26",
        null,
        null,
        "succeeded",
        fin,
      ),
    );
    x(
      a,
      IR,
      "nces_ccd",
      "download",
      "https://nces.ed.gov/ccd/data/zip/ccd_sch_029_2526_w_0a_050626.zip",
      null,
      sha,
      null,
      "2025-26 preliminary",
      null,
      null,
      "succeeded",
      fin,
    );
    const runCcd = one(a, "SELECT max(id) FROM import_runs");
    x(
      a,
      IR,
      "osm_extract",
      "download",
      "https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf",
      null,
      sha,
      null,
      "2026-10-04T20:20:21Z",
      null,
      null,
      "succeeded",
      fin,
    );
    const runOsm = one(a, "SELECT max(id) FROM import_runs");
    x(
      a,
      IR,
      "csv_import",
      "csv",
      null,
      "Q3 leads.csv",
      sha,
      '{"name":"Organization"}',
      null,
      null,
      null,
      "succeeded",
      fin,
    );
    const runCsv = one(a, "SELECT max(id) FROM import_runs");
    check("A01 import_runs: valid download, extract and csv runs accepted", runCsv === 3);

    const SR =
      "INSERT INTO source_records(source_id,source_key,import_run_id,name,city,state,postcode,lat,lon,geo_precision,website,status,verify_flag,codes_json,codes_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    x(
      a,
      SR,
      "nces_ccd",
      "200519000001",
      runCcd,
      "Emporia High School",
      "Emporia",
      "KS",
      "66801",
      38.42185,
      -96.2238,
      "source",
      "https://ehs.example/",
      "open",
      0,
      '{"file":"school","LEVEL":"High"}',
      "level High",
    );
    x(
      a,
      SR,
      "nces_ccd",
      "200519000002",
      runCcd,
      "Escuela Peñasco Elementary",
      "Emporia",
      "KS",
      "66801",
      null,
      null,
      "none",
      null,
      "open",
      0,
      '{"file":"school","LEVEL":"Elementary"}',
      "level Elementary",
    );
    x(
      a,
      SR,
      "osm_extract",
      "node/1001",
      runOsm,
      "Lyndon Valley School",
      null,
      null,
      null,
      38.4300135,
      -96.20833,
      "source",
      null,
      "unknown",
      1,
      '{"amenity":"school","gnis:feature_id":"477498"}',
      "amenity school",
    );
    x(
      a,
      SR,
      "osm_extract",
      "way/2001",
      runOsm,
      "Emporia High School",
      "Emporia",
      "KS",
      "66801",
      38.42185,
      -96.2238,
      "source",
      "https://ehs.example/",
      "unknown",
      0,
      '{"amenity":"school"}',
      "amenity school",
    );
    x(
      a,
      SR,
      "csv_import",
      `csv:${runCsv}:row:1`,
      runCsv,
      "Cafe Ole",
      "Emporia",
      "KS",
      "66801",
      null,
      null,
      "none",
      null,
      "unknown",
      0,
      "{}",
      "",
    );
    check(
      "A01 source_records: records from three sources inserted",
      one(a, "SELECT count(*) FROM source_records") === 5,
    );
    check(
      "A01 source_records: duplicate key rejected",
      raises(
        a,
        SR,
        "nces_ccd",
        "200519000001",
        runCcd,
        "Dup",
        null,
        null,
        null,
        null,
        null,
        "none",
        null,
        "open",
        0,
        "{}",
        "",
      ),
    );
    check(
      "A01 source_records: state must be 2 letters",
      raises(a, SR, "nces_ccd", "x1", runCcd, "X", null, "Kansas", null, null, null, "none", null, "open", 0, "{}", ""),
    );
    check(
      "A01 source_records: lat without lon rejected",
      raises(
        a,
        "INSERT INTO source_records(source_id,source_key,import_run_id,name,lat,geo_precision) VALUES ('nces_ccd','x2',?,'X',38.0,'source')",
        runCcd,
      ),
    );
    check(
      "A01 source_records: precision 'source' without coordinates rejected",
      raises(a, SR, "nces_ccd", "x3", runCcd, "X", null, null, null, null, null, "source", null, "open", 0, "{}", ""),
    );
    check(
      "A01 source_records: out-of-range latitude rejected",
      raises(a, SR, "nces_ccd", "x4", runCcd, "X", null, null, null, 91.0, 0.0, "source", null, "open", 0, "{}", ""),
    );
    check(
      "A01 source_records: address-in-website rejected",
      raises(
        a,
        SR,
        "nces_ccd",
        "x5",
        runCcd,
        "X",
        null,
        null,
        null,
        null,
        null,
        "none",
        "601 South Clinton Street",
        "open",
        0,
        "{}",
        "",
      ),
    );
    check(
      "A01 source_records: codes_json must be an object",
      raises(a, SR, "nces_ccd", "x6", runCcd, "X", null, null, null, null, null, "none", null, "open", 0, "[]", ""),
    );
    check(
      "A01 source_records: unknown status rejected",
      raises(a, SR, "nces_ccd", "x7", runCcd, "X", null, null, null, null, null, "none", null, "gone", 0, "{}", ""),
    );
    const fts = (q: string) =>
      sorted(col(a, "SELECT rowid FROM source_records_fts WHERE source_records_fts MATCH ?", q) as number[]);
    check("A01 FTS5: 'valley' finds the OSM record", eq(fts("valley"), [3]));
    check("A01 FTS5: diacritics folded", eq(fts("penasco"), [2]));
    check("A01 FTS5: code labels searchable", eq(fts("level AND high"), [1]));
    x(
      a,
      `INSERT INTO source_records(source_id,source_key,import_run_id,name,codes_json) VALUES ('nces_ccd','200519000002',?, 'Escuela Penasco Elementary School', '{}') ON CONFLICT(source_id, source_key) DO UPDATE SET name=excluded.name, last_seen_at=${NOW}`,
      runCcd,
    );
    check("A01 FTS5: upsert keeps the index in sync", eq(fts("school AND penasco"), [2]) && eq(fts("elementary"), [2]));
    check(
      "A01 FTS5: integrity-check passes",
      okStmt(a, "INSERT INTO source_records_fts(source_records_fts) VALUES('integrity-check')"),
    );
    const bbox = (s: number, w: number, n: number, e: number) =>
      sorted(
        col(
          a,
          "SELECT id FROM source_records_geo WHERE min_lat>=? AND max_lat<=? AND min_lon>=? AND max_lon<=?",
          s,
          n,
          w,
          e,
        ) as number[],
      );
    check(
      "A01 R*Tree: Emporia bbox contains the 3 geocoded records",
      eq(bbox(38.317932, -96.242061, 38.440708, -96.140525), [1, 3, 4]),
    );
    x(a, "UPDATE source_records SET lat=39.0, lon=-95.0 WHERE id=3");
    check(
      "A01 R*Tree: moving a record updates the index",
      eq(bbox(38.317932, -96.242061, 38.440708, -96.140525), [1, 4]),
    );
    x(a, `UPDATE source_records SET stale_since=${NOW} WHERE id=2`);
    check("A01 stale rows flagged", one(a, "SELECT count(*) FROM source_records WHERE stale_since IS NULL") === 4);

    x(
      a,
      "INSERT INTO source_record_types VALUES (1,'school','mapping'),(3,'school','mapping'),(4,'school','mapping'),(5,'food_drink','import')",
    );
    check(
      "A01 source_record_types: duplicate rejected",
      raises(a, "INSERT INTO source_record_types VALUES (1,'school','mapping')"),
    );
    check(
      "A01 source_record_types: unknown via rejected",
      raises(a, "INSERT INTO source_record_types VALUES (1,'college','llm')"),
    );
    const P2 = "INSERT INTO prospects(name,type,website,provenance,dedupe_key,field_sources_json) VALUES (?,?,?,?,?,?)";
    x(
      a,
      P2,
      "Emporia High School",
      "school",
      "https://ehs.example/",
      "dataset",
      "host:ehs.example",
      '{"website":"nces_ccd","main_phone":"nces_ccd","address":"osm_extract"}',
    );
    const pid = one(a, "SELECT max(id) FROM prospects");
    check(
      "A01 prospects: provenance osm / user_list accepted",
      ["osm", "user_list"].every((k) => x(a, P2, `P${k}`, "other", null, k, `name:p${k}|`, "{}").changes === 1),
    );
    check(
      "A01 prospects: field_sources_json must be an object",
      raises(a, P2, "Q", "other", null, "osm", "name:q|", "[]"),
    );
    x(a, "INSERT INTO prospect_records(prospect_id,record_id,role) VALUES (?,1,'primary'),(?,4,'merged')", pid, pid);
    check(
      "A01 prospect_records: second primary rejected",
      raises(a, "INSERT INTO prospect_records(prospect_id,record_id,role) VALUES (?,3,'primary')", pid),
    );
    check(
      "A01 contacts: provenance 'dataset' accepted",
      x(
        a,
        "INSERT INTO contacts(prospect_id,name,title,provenance,dedupe_key) VALUES (?,'Pat Example','Principal','dataset','name:pat example|principal')",
        pid,
      ).changes === 1,
    );
    x(a, "DELETE FROM import_runs WHERE id=?", runOsm);
    check(
      "A01 cascade: deleting an import run removes its records",
      one(a, "SELECT count(*) FROM source_records WHERE source_id='osm_extract'") === 0,
    );
    check(
      "A01 cascade: FK-cascade delete fires the FTS5 trigger",
      eq(fts("valley"), []) &&
        okStmt(a, "INSERT INTO source_records_fts(source_records_fts) VALUES('integrity-check')"),
    );
    check(
      "A01 cascade: FK-cascade delete fires the R*Tree trigger",
      one(a, "SELECT count(*) FROM source_records_geo WHERE id IN (3,4)") === 0,
    );
    check(
      "A01 cascade: classification rows gone",
      one(a, "SELECT count(*) FROM source_record_types WHERE record_id IN (3,4)") === 0,
    );
    check(
      "A01 cascade: the prospect survives; only the merged link dropped",
      one(a, "SELECT count(*) FROM prospects WHERE id=?", pid) === 1 &&
        eq(col(a, "SELECT record_id FROM prospect_records WHERE prospect_id=?", pid), [1]),
    );
    x(a, `UPDATE prospects SET deleted_at=${NOW} WHERE id=?`, pid);
    x(a, "DELETE FROM prospects WHERE id=?", pid);
    check(
      "A01 purge: removes record links, keeps the source record",
      one(a, "SELECT count(*) FROM prospect_records") === 0 &&
        one(a, "SELECT count(*) FROM source_records WHERE id=1") === 1,
    );
    x(a, "DELETE FROM org_types WHERE id='veterinary'");
    check(
      "A01 type delete cascades templates and mappings",
      one(a, "SELECT count(*) FROM type_source_mappings WHERE org_type_id='veterinary'") === 0 &&
        one(a, "SELECT count(*) FROM query_templates WHERE org_type_id='veterinary'") === 0,
    );

    const RS =
      "INSERT INTO search_runs(operation_id,location_input,location_query,mode,sources_json,search_provider,prompt_version) VALUES (?,?,?,?,?,?,?)";
    check(
      "A01 search_runs: sources mode without provider or prompt accepted",
      x(a, RS, "s1", "Emporia, KS", "Emporia, KS", "sources", '["nces_ccd","osm_extract"]', null, null).changes === 1,
    );
    check(
      "A01 search_runs: sources mode with enrichment provider accepted",
      x(a, RS, "s2", "Emporia, KS", "Emporia, KS", "sources", '["nces_ccd"]', "serper", null).changes === 1,
    );
    check(
      "A01 search_runs: sources mode with empty source list rejected",
      raises(a, RS, "s3", "Emporia, KS", "Emporia, KS", "sources", "[]", null, null),
    );
    check(
      "A01 search_runs: ai_knowledge without prompt_version rejected",
      raises(a, RS, "s4", "X", "X", "ai_knowledge", "[]", null, null),
    );
    check(
      "A01 search_runs: web without provider rejected",
      raises(a, RS, "s5", "X", "X", "web", "[]", null, "discovery@2"),
    );
    const U =
      "INSERT INTO api_usage(operation_id,operation_kind,service,provider,outcome,bytes,at) VALUES (?,?,?,?,?,?,?)";
    for (let i = 0; i < 3; i++)
      x(a, U, `o${i}`, "source_query", "overpass", "overpass-api.de", "ok", 120000, `2026-10-06T0${i}:00:00.000Z`);
    x(a, U, "old", "source_query", "overpass", "overpass-api.de", "ok", 5, "2026-10-04T00:00:00.000Z");
    const meter = row(
      a,
      "SELECT count(*), sum(bytes) FROM api_usage WHERE service='overpass' AND provider='overpass-api.de' AND at > ?",
      "2026-10-05T03:00:00.000Z",
    );
    check("A01 api_usage: rolling-24h Overpass meter", eq(meter, [3, 360000]));
    check(
      "A01 api_usage: new kinds/services accepted",
      [
        ["dataset_import", "download"],
        ["suggest_types", "llm"],
        ["source_query", "registry"],
      ].every(([k, s]) => x(a, U, "n", k, s, "x", "ok", 1, "2026-10-06T00:00:00.000Z").changes === 1),
    );
    check(
      "A01 api_usage: negative bytes rejected",
      raises(a, U, "n", "source_query", "overpass", "x", "ok", -1, "2026-10-06T00:00:00.000Z"),
    );
    check(
      "A01 api_usage: service 'crawl' still rejected",
      raises(a, U, "n", "discover", "crawl", "x", "ok", 1, "2026-10-06T00:00:00.000Z"),
    );
    const CM = "INSERT INTO csv_mappings(name,header_fingerprint,mapping_json) VALUES (?,?,?)";
    x(a, CM, "CRM export", "b".repeat(64), '{"name":"Organization","website":"Web"}');
    check("A01 csv_mappings: duplicate fingerprint rejected", raises(a, CM, "again", "b".repeat(64), "{}"));
    check("A01 csv_mappings: non-hex fingerprint rejected", raises(a, CM, "x", "B".repeat(64), "{}"));

    // review F03
    const bdb = await fresh();
    x(
      bdb,
      IR,
      "csv_import",
      "csv",
      null,
      "list-A.csv",
      "a".repeat(64),
      '{"name":"Organization"}',
      null,
      null,
      null,
      "succeeded",
      fin,
    );
    const ra = one(bdb, "SELECT max(id) FROM import_runs");
    x(
      bdb,
      IR,
      "csv_import",
      "csv",
      null,
      "list-B.csv",
      "c".repeat(64),
      '{"name":"Company"}',
      null,
      null,
      null,
      "succeeded",
      fin,
    );
    const rb = one(bdb, "SELECT max(id) FROM import_runs");
    const CSVR = "INSERT INTO source_records(source_id,source_key,import_run_id,name) VALUES ('csv_import',?,?,?)";
    check("review F03: bare 'row:<n>' key rejected", raises(bdb, CSVR, "row:1", rb, "X"));
    check("review F03: key in another run's namespace rejected", raises(bdb, CSVR, `csv:${ra}:row:2`, rb, "X"));
    for (const n of [1, 2]) {
      x(bdb, CSVR, `csv:${ra}:row:${n}`, ra, `A${n}`);
      x(bdb, CSVR, `csv:${rb}:row:${n}`, rb, `B${n}`);
    }
    check(
      "review F03: two lists with same row numbers coexist",
      one(bdb, "SELECT count(*) FROM source_records WHERE source_id='csv_import'") === 4,
    );
    check(
      "review F03: re-pointing a CSV record by upsert rejected",
      raises(
        bdb,
        "INSERT INTO source_records(source_id,source_key,import_run_id,name) VALUES ('csv_import',?,?,'A1') ON CONFLICT(source_id, source_key) DO UPDATE SET import_run_id=excluded.import_run_id",
        `csv:${ra}:row:1`,
        rb,
      ),
    );
    x(bdb, "DELETE FROM import_runs WHERE id=?", rb);
    check(
      "review F03: undo of list B leaves list A",
      eq(sorted(col(bdb, "SELECT name FROM source_records WHERE source_id='csv_import'") as string[]), ["A1", "A2"]),
    );

    // review F08
    const OQ =
      "INSERT INTO import_runs(source_id,kind,url,request_hash,expires_at,status,finished_at,rows_upserted,truncated) VALUES (?,?,?,?,?,?,?,?,?)";
    const EXP = "2026-10-13T00:00:00.000Z";
    x(
      bdb,
      OQ,
      "osm_overpass",
      "online_query",
      "https://overpass.example/api/interpreter",
      "1".repeat(64),
      EXP,
      "succeeded",
      fin,
      2,
      0,
    );
    const q1 = one(bdb, "SELECT max(id) FROM import_runs");
    const ORr =
      "INSERT INTO source_records(source_id,source_key,import_run_id,name,codes_json) VALUES ('osm_overpass',?,?,?,?) ON CONFLICT(source_id, source_key) DO UPDATE SET import_run_id=excluded.import_run_id, name=excluded.name RETURNING id";
    const n1 = one(bdb, ORr, "node/1", q1, "North School", '{"amenity":"school"}');
    const n2 = one(bdb, ORr, "node/2", q1, "Mid School", '{"amenity":"school"}');
    for (const id of [n1, n2]) x(bdb, "INSERT INTO import_run_records VALUES (?,?)", q1, id);
    x(
      bdb,
      OQ,
      "osm_overpass",
      "online_query",
      "https://overpass.example/api/interpreter",
      "2".repeat(64),
      EXP,
      "succeeded",
      fin,
      2,
      0,
    );
    const q2 = one(bdb, "SELECT max(id) FROM import_runs");
    const m2 = one(bdb, ORr, "node/2", q2, "Mid School", '{"amenity":"school"}');
    const n3 = one(bdb, ORr, "node/3", q2, "First Church", '{"amenity":"place_of_worship"}');
    for (const id of [m2, n3]) x(bdb, "INSERT INTO import_run_records VALUES (?,?)", q2, id);
    const naive = one(bdb, "SELECT count(*) FROM source_records WHERE import_run_id=?", q1);
    const served = (run: unknown) =>
      sorted(
        col(
          bdb,
          "SELECT r.source_key FROM import_run_records m JOIN source_records r ON r.id = m.record_id WHERE m.import_run_id=?",
          run,
        ) as string[],
      );
    check("review F08: import_run_id membership under-reports run 1", naive === 1);
    check(
      "review F08: link sets serve exactly each run's records",
      eq(served(q1), ["node/1", "node/2"]) && eq(served(q2), ["node/2", "node/3"]),
    );
    const hitOk = (run: unknown) =>
      one(
        bdb,
        "SELECT (SELECT count(*) FROM import_run_records WHERE import_run_id=?) = rows_upserted FROM import_runs WHERE id=?",
        run,
        run,
      ) === 1;
    check("review F08: cache-hit guard holds for both runs", hitOk(q1) && hitOk(q2));
    x(bdb, "DELETE FROM source_records WHERE id=?", n1);
    check("review F08: a vanished record fails the guard", !hitOk(q1) && hitOk(q2));
    x(
      bdb,
      IR,
      "csv_import",
      "csv",
      null,
      "list-C.csv",
      "d".repeat(64),
      '{"name":"Org"}',
      null,
      null,
      null,
      "succeeded",
      fin,
    );
    const rc = one(bdb, "SELECT max(id) FROM import_runs");
    x(bdb, CSVR, `csv:${rc}:row:1`, rc, "C1");
    const c1 = one(bdb, "SELECT id FROM source_records WHERE source_key=?", `csv:${rc}:row:1`);
    check(
      "review F08: membership for a non-online run rejected",
      raises(bdb, "INSERT INTO import_run_records VALUES (?,?)", rc, c1),
    );
    x(
      bdb,
      OQ,
      "npi_registry",
      "online_query",
      "https://npiregistry.cms.hhs.gov/api/",
      "3".repeat(64),
      EXP,
      "succeeded",
      fin,
      0,
      1,
    );
    const qn = one(bdb, "SELECT max(id) FROM import_runs");
    check(
      "review F08: a record of another source cannot join",
      raises(bdb, "INSERT INTO import_run_records VALUES (?,?)", qn, n3),
    );
    check(
      "review F08: truncated flag stored",
      one(bdb, "SELECT truncated FROM import_runs WHERE id=?", qn) === 1 &&
        raises(
          bdb,
          OQ,
          "npi_registry",
          "online_query",
          "https://npiregistry.cms.hhs.gov/api/",
          "4".repeat(64),
          EXP,
          "succeeded",
          fin,
          0,
          2,
        ),
    );

    // review F21
    x(
      bdb,
      IR,
      "nces_ccd",
      "download",
      "https://nces.ed.gov/x.zip",
      null,
      "e".repeat(64),
      null,
      "2025-26 preliminary",
      null,
      null,
      "succeeded",
      fin,
    );
    const rk = one(bdb, "SELECT max(id) FROM import_runs");
    const D1 =
      "INSERT INTO source_records(source_id,source_key,import_run_id,name,state) VALUES ('nces_ccd',?,?,?,'KS') RETURNING id";
    const linked = one(bdb, D1, "200519000001", rk, "Emporia High School");
    x(bdb, D1, "200519000003", rk, "Walnut School");
    x(
      bdb,
      "INSERT INTO prospects(name,type,provenance,dedupe_key) VALUES ('Emporia High School','school','dataset','host:ehs.example')",
    );
    const pk = one(bdb, "SELECT max(id) FROM prospects");
    x(bdb, "INSERT INTO prospect_records(prospect_id,record_id,role) VALUES (?,?,'primary')", pk, linked);
    x(
      bdb,
      "DELETE FROM source_records WHERE source_id='nces_ccd' AND state='KS' AND NOT EXISTS (SELECT 1 FROM prospect_records pr WHERE pr.record_id = source_records.id)",
    );
    x(
      bdb,
      `UPDATE source_records SET stale_since=${NOW} WHERE source_id='nces_ccd' AND state='KS' AND stale_since IS NULL`,
    );
    check(
      "review F21: removal keeps linked (stale), deletes unlinked, keeps run",
      eq(
        row(bdb, "SELECT count(*), sum(stale_since IS NOT NULL) FROM source_records WHERE source_id='nces_ccd'"),
        [1, 1],
      ) &&
        eq(row(bdb, "SELECT record_id FROM prospect_records WHERE prospect_id=?", pk), [linked]) &&
        one(bdb, "SELECT count(*) FROM import_runs WHERE id=?", rk) === 1 &&
        okStmt(bdb, "INSERT INTO source_records_fts(source_records_fts) VALUES('integrity-check')"),
    );
    check("review F03/F08/F21: integrity + FK check on the second database", integrityOk(bdb) && fkClean(bdb));
    check("A01 final integrity_check + foreign_key_check", integrityOk(a) && fkClean(a));

    const failures = results.filter((r) => !r.pass).map((r) => r.name);
    expect(failures).toEqual([]);
    expect(nOriginal).toBe(48);
    expect(results.length - nOriginal).toBe(84);
    expect(results.length).toBe(132);
  });
});
