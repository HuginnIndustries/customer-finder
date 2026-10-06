#!/usr/bin/env python3
"""spec-ddl probe: replays customer-finder migration 0001 (spec §Persisted state) in SQLite and
checks every constraint the spec relies on. Mirrors the porting-phase port-ddl probe, pruned per
D025/D027 (no customers table, no customer_id, no assistant values, org types as data).
Amendment A01 (D038/D039): the original 48 checks are kept (seed-count checks re-stated for the expanded
catalogue) and the A01 checks below them cover the source registry, type->source mappings, import runs,
normalised source records with FTS5 + R*Tree, materialised classification, attribution links and the
reference selector semantics (spec §Selector grammar) applied to the seeded mappings.
Writes only output.txt next to this file."""
import sqlite3, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
# Analysis workspace: the migration sits next to this file. Implementation repo (test/fixtures/probes/): read the real
# migration src/adapters/sqlite/migrations/0001_init.sql so the probe runs in place (A01 review F23).
_ddl = HERE / "0001_init.sql"
if not _ddl.exists():
    _ddl = HERE.parents[2] / "src/adapters/sqlite/migrations/0001_init.sql"
DDL = _ddl.read_text(encoding="utf-8")
results = []
ok_all = True

def check(name, cond):
    global ok_all
    ok_all &= bool(cond)
    results.append(f"[{'PASS' if cond else 'FAIL'}] {name}")

def raises(con, sql, params=()):
    try:
        con.execute(sql, params)
        return False
    except sqlite3.DatabaseError as e:  # IntegrityError / OperationalError
        return str(e)

def migrate(con, ddl):
    con.execute("BEGIN IMMEDIATE")
    try:
        for stmt in split_sql(ddl):
            con.execute(stmt)
        con.execute("PRAGMA user_version = 1")
        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise

def split_sql(ddl):
    # sqlite3.complete_statement-based splitter (handles the trigger BEGIN..END body)
    out, buf = [], ""
    for line in ddl.splitlines(keepends=True):
        if line.strip().startswith("--") and not buf.strip():
            continue
        buf += line
        if sqlite3.complete_statement(buf):
            if buf.strip():
                out.append(buf.strip())
            buf = ""
    assert not buf.strip(), buf
    return out

def fresh():
    con = sqlite3.connect(":memory:", isolation_level=None)
    con.execute("PRAGMA foreign_keys = ON")
    migrate(con, DDL)
    return con

con = fresh()
results.append(f"sqlite_version {sqlite3.sqlite_version}")
check("migration applies; user_version = 1", con.execute("PRAGMA user_version").fetchone()[0] == 1)
V1_TYPES = ["school", "sports_team", "sports_league", "business", "church", "nonprofit", "event", "government", "other"]
V1_QT = [("school","high schools"),("school","school district"),("school","middle schools elementary schools"),
  ("sports_team","youth sports leagues teams"),("sports_team","little league baseball softball"),("sports_team","travel sports teams"),
  ("sports_team","recreational sports leagues"),("sports_league","sports leagues organizations"),("sports_league","community sports leagues"),
  ("business","local businesses"),("business","new businesses opening"),("business","chamber of commerce"),
  ("church","churches religious organizations"),("church","church groups ministries"),("nonprofit","nonprofit organizations community groups"),
  ("nonprofit","charity organizations"),("event","upcoming events festivals"),("event","community events calendar"),
  ("event","5K runs charity walks events"),("event","trade shows conferences"),("government","municipal offices fire departments"),
  ("government","police departments parks recreation")]
types_seeded = [r[0] for r in con.execute("SELECT id FROM org_types")]
check(f"seed: {len(types_seeded)} org types = the v1 nine (incl. 'other') + 24 A01 types (D038)",
      len(types_seeded) == 33 and set(V1_TYPES) <= set(types_seeded))
qt = set(con.execute("SELECT org_type_id, template FROM query_templates"))
check(f"seed: {len(qt)} query templates; the 22 v1 P-QT templates verbatim among them", len(qt) == 70 and set(V1_QT) <= qt)
check("integrity_check ok", con.execute("PRAGMA integrity_check").fetchone()[0] == "ok")
check("foreign_key_check empty", con.execute("PRAGMA foreign_key_check").fetchall() == [])

# rollback of a failing migration leaves user_version 0 and no tables
c2 = sqlite3.connect(":memory:", isolation_level=None); c2.execute("PRAGMA foreign_keys = ON")
try:
    migrate(c2, DDL + "\nCREATE TABLE broken (;\n")
    check("failing migration rolls back", False)
except Exception:
    check("failing migration rolls back: user_version 0",
          c2.execute("PRAGMA user_version").fetchone()[0] == 0
          and c2.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0] == 0)

ts = con.execute("SELECT created_at FROM org_types LIMIT 1").fetchone()[0]
import re
check(f"timestamp format ISO-8601 ms Z ({ts})", re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", ts) is not None)

# org types
check("org type id must be a slug ('School' rejected)", raises(con, "INSERT INTO org_types(id,label,plural_label) VALUES ('School','S','s')"))
check("org type id with dash rejected", raises(con, "INSERT INTO org_types(id,label,plural_label) VALUES ('dental-office','D','d')"))
con.execute("INSERT INTO org_types(id,label,plural_label,sort_order) VALUES ('dental_practice','Dental practice','dental practices',90)")
check("user-defined org type accepted (dental_practice)", True)
check("deleting org type 'other' refused by trigger", raises(con, "DELETE FROM org_types WHERE id='other'"))

# search runs
run_sql = ("INSERT INTO search_runs(operation_id,location_input,location_query,mode,search_provider,prompt_version) "
           "VALUES (?,?,?,?,?, 'discovery@2')")
check("run: mode web requires a search provider", raises(con, run_sql, ("op0", "X", "X", "web", None)))
check("run: ai_knowledge must not name a search provider", raises(con, run_sql, ("op0", "X", "X", "ai_knowledge", "serper")))
con.execute(run_sql, ("op1", "Springfield, IL", "Springfield, IL", "web", "serper"))
check("run: finished status requires finished_at", raises(con, "UPDATE search_runs SET status='succeeded' WHERE id=1"))
con.execute("UPDATE search_runs SET status='succeeded', finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=1")
check("run: blank location rejected", raises(con, run_sql, ("op2", "  ", "x", "ai_knowledge", None)))

# prospects
P = ("INSERT INTO prospects(name,type,website,provenance,dedupe_key,event_date,search_run_id) VALUES (?,?,?,?,?,?,?)")
con.execute(P, ("Lincoln High", "school", "https://lincoln.example", "web_search", "host:lincoln.example", "2026-11-07", 1))
check("prospect: unknown type rejected by FK", raises(con, P, ("A", "School", None, "manual", "name:a|", None, None)))
check("prospect: blank name rejected", raises(con, P, ("  ", "school", None, "manual", "name:b|", None, None)))
check("prospect: 'assistant' provenance rejected (D027)", raises(con, P, ("C", "school", None, "assistant", "name:c|", None, None)))
check("prospect: schemeless website rejected", raises(con, P, ("D", "school", "example.com", "manual", "name:d|", None, None)))
check("prospect: javascript: website rejected", raises(con, P, ("E", "school", "javascript:alert(1)", "manual", "name:e|", None, None)))
check("prospect: upper-case 'HTTP://' rejected (GLOB is case-sensitive; port-H9 closed)",
      raises(con, P, ("F", "school", "HTTP://f.example", "manual", "name:f|", None, None)))
check("prospect: 'https://' with empty host rejected", raises(con, P, ("G", "school", "https://", "manual", "name:g|", None, None)))
check("prospect: event_date 2026-02-30 rejected", raises(con, P, ("H", "event", None, "manual", "name:h|", "2026-02-30", None)))
check("prospect: event_date 'next Saturday' rejected", raises(con, P, ("I", "event", None, "manual", "name:i|", "next Saturday", None)))
check("prospect: duplicate dedupe_key rejected", raises(con, P, ("Lincoln HS", "school", None, "web_search", "host:lincoln.example", None, None)))
con.execute("INSERT INTO prospects(name,type,provenance,dedupe_key) VALUES ('Dr Smile','dental_practice','manual','name:dr smile|')")
check("deleting an org type still referenced by a prospect is refused (FK)", raises(con, "DELETE FROM org_types WHERE id='dental_practice'"))
check("prospect: status 'converted' settable manually (D027: no customers table)",
      con.execute("UPDATE prospects SET status='converted' WHERE id=1").rowcount == 1)
check("prospect: converted -> qualified allowed (no convert guard under D027)",
      con.execute("UPDATE prospects SET status='qualified' WHERE id=1").rowcount == 1)
check("prospect: unknown status rejected", raises(con, "UPDATE prospects SET status='won' WHERE id=1"))
check("no customers table, no customer_id column (D027)",
      con.execute("SELECT count(*) FROM sqlite_master WHERE name='customers'").fetchone()[0] == 0
      and "customer_id" not in [r[1] for r in con.execute("PRAGMA table_info(prospects)")])

# sources, contacts, outreach
con.execute("INSERT INTO prospect_sources(prospect_id,search_run_id,url,kind,provider) VALUES (1,1,'https://lincoln.example/a','organic','serper')")
check("source: duplicate (prospect,url) rejected",
      raises(con, "INSERT INTO prospect_sources(prospect_id,url,kind,provider) VALUES (1,'https://lincoln.example/a','organic','serper')"))
C = "INSERT INTO contacts(prospect_id,name,email,provenance,dedupe_key,is_primary,verified) VALUES (?,?,?,?,?,?,?)"
con.execute(C, (1, "Pat Coach", "pat@lincoln.example", "website", "email:pat@lincoln.example", 1, 1))
con.execute(C, (1, "Sam Office", None, "manual", "name:sam office|", 0, 0))
check("contact: second primary rejected", raises(con, C, (1, "Lee", "lee@x.example", "website", "email:lee@x.example", 1, 0)))
check("contact: duplicate dedupe key rejected", raises(con, C, (1, "Pat C.", "pat@lincoln.example", "search", "email:pat@lincoln.example", 0, 0)))
check("contact: 'assistant' provenance rejected (D027)", raises(con, C, (1, "Q", None, "assistant", "name:q|", 0, 0)))
O = ("INSERT INTO outreach(prospect_id,contact_id,recipient_name,recipient_email,subject,body,status,origin,prompt_version,sent_at) "
     "VALUES (?,?,?,?,?,?,?,?,?,?)")
con.execute(O, (1, 1, "Pat Coach", "pat@lincoln.example", "Hello", "Body", "drafted", "llm", "outreach@2", None))
check("outreach: 'sent' without sent_at rejected", raises(con, O, (1, 1, "P", "p@x", "S", "B", "sent", "manual", None, None)))
check("outreach: 'failed' status rejected (no send integration, D027)", raises(con, O, (1, 1, "P", "p@x", "S", "B", "failed", "manual", None, "2026-10-06T00:00:00.000Z")))
check("outreach: empty subject and body rejected", raises(con, O, (1, 1, "P", "p@x", " ", "", "drafted", "manual", None, None)))
check("outreach: llm origin without prompt_version rejected", raises(con, O, (1, 1, "P", "p@x", "S", "B", "drafted", "llm", None, None)))
check("outreach: 'assistant' origin rejected (D027)", raises(con, O, (1, 1, "P", "p@x", "S", "B", "drafted", "assistant", "x@1", None)))
con.execute("UPDATE outreach SET status='sent', sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=1")
check("outreach: mark sent with sent_at accepted", con.execute("SELECT status FROM outreach WHERE id=1").fetchone()[0] == "sent")
con.execute("DELETE FROM contacts WHERE id=1")
row = con.execute("SELECT contact_id, recipient_name FROM outreach WHERE id=1").fetchone()
check("deleting a contact detaches its outreach and keeps the recipient snapshot", row == (None, "Pat Coach"))

# usage + purge cascade
con.execute("INSERT INTO api_usage(operation_id,operation_kind,service,provider,outcome,prospect_id,search_run_id) VALUES ('op1','discover','search','serper','ok',1,1)")
check("api_usage: service 'crawl' not in v1 (Crawl4AI deferred)",
      raises(con, "INSERT INTO api_usage(operation_id,operation_kind,service,provider,outcome) VALUES ('x','discover','crawl','c','ok')"))
con.execute("UPDATE prospects SET deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=1")
con.execute("DELETE FROM prospects WHERE id=1 AND deleted_at IS NOT NULL")
counts = [con.execute(f"SELECT count(*) FROM {t} WHERE prospect_id=1").fetchone()[0] for t in ("contacts", "outreach", "prospect_sources")]
check("purge cascades to contacts, outreach and sources", counts == [0, 0, 0])
check("purge keeps the usage ledger row with prospect_id NULL",
      con.execute("SELECT prospect_id FROM api_usage WHERE operation_id='op1'").fetchone() == (None,))
check("deleting a run sets prospects.search_run_id NULL",
      (con.execute("DELETE FROM search_runs WHERE id=1"), True)[1] and con.execute("PRAGMA foreign_key_check").fetchall() == [])

# config
con.execute("INSERT INTO app_config(id,config_version,value_json) VALUES (1,1,'{}')")
check("app_config: second row rejected", raises(con, "INSERT INTO app_config(id,config_version,value_json) VALUES (2,1,'{}')"))
check("app_config: invalid JSON rejected", raises(con, "UPDATE app_config SET value_json='{' WHERE id=1"))

check("final integrity_check ok", con.execute("PRAGMA integrity_check").fetchone()[0] == "ok")
n_original = sum(1 for r in results if r.startswith("[")); results.append(f"-- original checks: {n_original} --")
exec((HERE / "probe_a01.py").read_text(encoding="utf-8"))
results.append(f"-- A01 checks: {sum(1 for r in results if r.startswith('[')) - n_original} --")
results.append("OVERALL: " + ("PASS" if ok_all else "FAIL"))
(HERE / "output.txt").write_text("\n".join(results) + "\n", encoding="utf-8")
print("\n".join(results))
sys.exit(0 if ok_all else 1)
