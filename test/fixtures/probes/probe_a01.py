# spec-ddl probe, A01 section (exec'd by probe.py with its globals: check, raises, fresh, con, results).
# Runs on a fresh migrated database. Reference selector semantics = spec §Selector grammar (implemented in
# src/domain/catalogue, spec-M37); this Python copy exists only to prove that the seeded mappings classify the
# research's example codes the way the spec's catalogue table says.
import json, re

a = fresh()
NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"

# ---- source registry ----------------------------------------------------------------------------
src = {r[0]: r[1:] for r in a.execute("SELECT id, kind, opt_in, enabled, network, licence FROM sources")}
check(f"A01 sources: {len(src)} built-in sources seeded", len(src) == 11)
check("A01 sources: online key-free sources (Overpass, NPI) are opt-in and start disabled",
      src["osm_overpass"][1:3] == (1, 0) and src["npi_registry"][1:3] == (1, 0))
check("A01 sources: offline OSM extract and datasets need no opt-in; csv_import has no network",
      src["osm_extract"][1] == 0 and src["nces_ccd"][1] == 0 and src["csv_import"][3] == "none")
check("A01 sources: OSM sources carry ODbL-1.0", src["osm_extract"][4] == "ODbL-1.0" and src["osm_overpass"][4] == "ODbL-1.0")
check("A01 sources: a dataset marked opt-in is rejected (opt_in <=> online kind)",
      raises(a, "INSERT INTO sources(id,kind,title,publisher,licence,network,opt_in,enabled) VALUES ('x','dataset','x','x','x','fixed_host',1,0)"))
check("A01 sources: deleting a built-in source is refused", raises(a, "DELETE FROM sources WHERE id='nces_pss'"))
check("A01 sources: unknown kind rejected",
      raises(a, "INSERT INTO sources(id,kind,title,publisher,licence,network) VALUES ('y','scraper','y','y','y','none')"))

# ---- org types (A01 columns) ----------------------------------------------------------------------
check("A01 org_types: approved AI suggestion stored with origin 'suggested'",
      a.execute("INSERT INTO org_types(id,label,plural_label,origin) VALUES ('sign_shop_buyer','Sign buyer','sign buyers','suggested')").rowcount == 1)
check("A01 org_types: builtin=1 with origin 'user' rejected",
      raises(a, "INSERT INTO org_types(id,label,plural_label,builtin,origin) VALUES ('zz','Z','z',1,'user')"))
check("A01 org_types: every enabled type except 'other' has >= 2 web templates",
      a.execute("""SELECT count(*) FROM org_types t WHERE t.builtin=1 AND t.id<>'other' AND
                   (SELECT count(*) FROM query_templates q WHERE q.org_type_id=t.id) < 2""").fetchone()[0] == 0)

# ---- mappings -------------------------------------------------------------------------------------
maps = a.execute("SELECT org_type_id, source_id, selector_json FROM type_source_mappings").fetchall()
by_src = {}
for _, s_, _ in maps:
    by_src[s_] = by_src.get(s_, 0) + 1
check(f"A01 mappings seeded per source {dict(sorted(by_src.items()))}",
      by_src.get("osm_extract", 0) > 0 and by_src.get("osm_overpass") == by_src.get("osm_extract")
      and all(k in by_src for k in ["nces_ccd", "nces_pss", "ipeds_hd", "irs_bmf", "usgs_structures", "npi_registry"]))
check("A01 mappings: a selector for web_search is refused (templates live in query_templates)",
      raises(a, "INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','web_search','{}')"))
check("A01 mappings: a selector for csv_import is refused",
      raises(a, "INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','csv_import','{}')"))
mid = a.execute("SELECT id FROM type_source_mappings WHERE source_id='nces_pss'").fetchone()[0]
check("A01 mappings: re-pointing a mapping to ai_knowledge is refused",
      raises(a, "UPDATE type_source_mappings SET source_id='ai_knowledge' WHERE id=?", (mid,)))
check("A01 mappings: a JSON array selector is rejected (object required)",
      raises(a, "INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','osm_extract','[1]')"))
check("A01 mappings: an exact duplicate mapping is rejected",
      raises(a, "INSERT INTO type_source_mappings(org_type_id,source_id,selector_json) VALUES ('school','nces_ccd','{\"file\":\"school\"}')"))

# Selector grammar validator (spec §Selector grammar) — every seeded selector must validate.
OSM_IMPORT_KEYS = {"amenity", "shop", "office", "craft", "healthcare", "club", "tourism", "leisure"}
OSM_SPECIAL = {("man_made", "works"), ("place", "farm")}
SLUG = re.compile(r"^[a-z0-9_:]+$")
def valid(source, sel):
    if source in ("osm_extract", "osm_overpass"):
        if set(sel) - {"key", "values", "and", "exclude_values", "name_regex"}: return False
        if not SLUG.match(sel.get("key", "")) or not sel.get("values"): return False
        if not all(v == "*" or SLUG.match(v) for v in sel["values"]): return False
        in_import = sel["key"] in OSM_IMPORT_KEYS or all((sel["key"], v) in OSM_SPECIAL for v in sel["values"])
        return in_import and all(SLUG.match(x["key"]) and x["values"] for x in sel.get("and", []))
    if source == "nces_ccd": return sel.get("file") in ("school", "lea") and set(sel) <= {"file", "level"}
    if source in ("nces_pss", "ipeds_hd"): return sel.get("all") is True or set(sel) <= {"sector", "level"}
    if source == "irs_bmf":
        allowed = {"ntee_prefix", "exclude_ntee_prefix", "subsection", "foundation", "filing_req", "subsection_classification"}
        return bool(sel) and set(sel) <= allowed and all(re.match(r"^[A-Z][0-9]{0,2}$", p) for p in sel.get("ntee_prefix", []))
    if source == "usgs_structures": return sel.get("layer") in (3, 4, 5, 14, 15, 16, 18) and set(sel) <= {"layer", "fcode"}
    if source == "npi_registry": return isinstance(sel.get("taxonomy_description"), str) and set(sel) == {"taxonomy_description"}
    return False
bad = [(t, s_, j) for t, s_, j in maps if not valid(s_, json.loads(j))]
check(f"A01 mappings: all {len(maps)} seeded selectors validate against the selector grammar (OSM keys within the import key set)", not bad)
# review F15: name_regex is a restricted pattern — '|'-separated literal words/phrases, matched case-insensitively as
# substrings (no regex metacharacters, so matching is linear and needs no time budget)
NAME_PAT = re.compile(r"^[A-Za-z0-9 '&.-]{1,40}(\|[A-Za-z0-9 '&.-]{1,40}){0,19}$")
def name_pattern_ok(p):
    return len(p) <= 200 and NAME_PAT.match(p) is not None
seeded_pats = sorted({json.loads(j)["name_regex"] for _, s_, j in maps if "name_regex" in json.loads(j)})
check(f"review F15: every seeded name_regex {seeded_pats} is a literal alternation (restricted grammar)",
      seeded_pats and all(name_pattern_ok(p_) for p_ in seeded_pats))
check("review F15: pathological / metacharacter patterns are refused by the grammar ('(a+)+$', 'Rot.*', 'a{1,99}')",
      not any(name_pattern_ok(p_) for p_ in ["(a+)+$", "Rot.*", "a{1,99}", "x|" * 30, ""]))

def matches(source, sel, codes, name=""):
    if source.startswith("osm"):
        v = codes.get(sel["key"])
        if v is None or v == "no": return False
        if sel["values"] != ["*"] and v not in sel["values"]: return False
        if v in sel.get("exclude_values", []): return False
        if not all(codes.get(x["key"]) in x["values"] for x in sel.get("and", [])): return False
        return not sel.get("name_regex") or any(alt.lower() in name.lower() for alt in sel["name_regex"].split("|"))
    if source == "nces_ccd": return codes.get("file") == sel["file"]
    if source in ("nces_pss", "ipeds_hd"): return True
    if source == "usgs_structures": return codes.get("layer") == sel["layer"]
    if source == "irs_bmf":
        ntee = codes.get("ntee", "")
        if any(ntee.startswith(p) for p in sel.get("exclude_ntee_prefix", [])): return False
        return (any(ntee.startswith(p) for p in sel.get("ntee_prefix", [])) or codes.get("subsection") in sel.get("subsection", [])
                or codes.get("foundation") in sel.get("foundation", []) or codes.get("filing_req") in sel.get("filing_req", [])
                or [codes.get("subsection"), codes.get("classification")] in sel.get("subsection_classification", []))
    if source == "npi_registry": return codes.get("taxonomy_query") == sel["taxonomy_description"]
    return False
def classify(source, codes, name=""):
    return sorted({t for t, s_, j in maps if s_ == source and matches(source, json.loads(j), codes, name)})
cases = [  # (source, codes, name, expected types) — codes from the research mapping tables
    ("osm_extract", {"amenity": "school"}, "Emporia High School", ["school"]),
    ("osm_extract", {"leisure": "fitness_centre", "sport": "yoga"}, "Prairie Yoga", ["fitness", "studio"]),
    ("osm_extract", {"amenity": "fast_food", "brand:wikidata": "Q1"}, "Burger Chain", ["food_drink"]),
    ("osm_extract", {"shop": "vacant"}, "Empty Store", []),
    ("osm_extract", {"shop": "hairdresser"}, "Shear Joy", ["retail", "salon_beauty"]),
    ("osm_extract", {"amenity": "community_centre"}, "Rotary Hall", ["civic_club", "government"]),
    ("osm_extract", {"craft": "plumber"}, "Flint Hills Plumbing", ["trades"]),
    ("osm_extract", {"place": "farm"}, "Cottonwood Farm", ["farm"]),
    ("nces_ccd", {"file": "lea"}, "Emporia USD", ["school_district"]),
    ("irs_bmf", {"ntee": "X21", "subsection": "03", "classification": "7", "foundation": "10"}, "", ["church", "nonprofit"]),
    ("irs_bmf", {"ntee": "", "subsection": "03", "classification": "7", "foundation": "10"}, "", ["church", "nonprofit"]),
    ("irs_bmf", {"ntee": "X82", "subsection": "03", "classification": "1", "foundation": "15"}, "", ["nonprofit"]),
    ("irs_bmf", {"ntee": "S80", "subsection": "04", "classification": "1"}, "", ["civic_club"]),
    ("irs_bmf", {"ntee": "N63", "subsection": "03", "classification": "1"}, "", ["nonprofit", "sports_league", "sports_team"]),
    ("irs_bmf", {"ntee": "S41", "subsection": "06", "classification": "3"}, "", ["business_association"]),
    ("irs_bmf", {"ntee": "P33", "subsection": "03", "classification": "1"}, "", ["childcare", "nonprofit"]),
    ("usgs_structures", {"layer": 16, "fcode": 74026}, "Emporia Fire Department", ["public_safety"]),
    ("usgs_structures", {"layer": 4}, "City Hall", ["government"]),
    ("npi_registry", {"taxonomy_query": "Clinic*"}, "Family Clinic", ["healthcare"]),
]
wrong = [(c[0], c[2] or c[1], classify(c[0], c[1], c[2]), c[3]) for c in cases if classify(c[0], c[1], c[2]) != c[3]]
check(f"A01 reference classification: {len(cases)} research-derived code cases map to the expected types", not wrong)
if wrong:
    results.append(f"    mismatches: {wrong}")
no_struct = sorted(t for (t,) in a.execute("SELECT id FROM org_types WHERE builtin = 1 AND id NOT IN (SELECT org_type_id FROM type_source_mappings)"))
check(f"A01 built-in types without a structured source are exactly {no_struct} (web/CSV only; coverage note required)",
      no_struct == ["event", "hoa", "other"] and a.execute("SELECT coverage_note FROM org_types WHERE id='hoa'").fetchone()[0])

# ---- import runs ----------------------------------------------------------------------------------
IR = ("INSERT INTO import_runs(source_id,kind,url,file_name,sha256,mapping_json,vintage,request_hash,expires_at,status,finished_at) "
      "VALUES (?,?,?,?,?,?,?,?,?,?,?)")
fin = "2026-10-06T00:00:00.000Z"
sha = "a" * 64
check("A01 import_runs: succeeded download without vintage rejected (vintage shown per record)",
      raises(a, IR, ("nces_ccd", "download", "https://nces.ed.gov/x.zip", None, sha, None, None, None, None, "succeeded", fin)))
check("A01 import_runs: running row with finished_at rejected",
      raises(a, IR, ("nces_ccd", "download", "https://nces.ed.gov/x.zip", None, None, None, None, None, None, "running", fin)))
check("A01 import_runs: csv import without sha256/mapping rejected",
      raises(a, IR, ("csv_import", "csv", None, "list.csv", None, None, None, None, None, "running", None)))
check("A01 import_runs: csv import with a url rejected",
      raises(a, IR, ("csv_import", "csv", "https://x.example/a.csv", "a.csv", sha, "{}", None, None, None, "running", None)))
check("A01 import_runs: online query without cache key/expiry rejected",
      raises(a, IR, ("osm_overpass", "online_query", "https://overpass-api.de/api/interpreter", None, None, None, None, None, None, "running", None)))
check("A01 import_runs: malformed sha256 rejected",
      raises(a, IR, ("nces_ccd", "download", "https://nces.ed.gov/x.zip", None, "XYZ", None, "2025-26", None, None, "succeeded", fin)))
a.execute(IR, ("nces_ccd", "download", "https://nces.ed.gov/ccd/data/zip/ccd_sch_029_2526_w_0a_050626.zip", None, sha, None,
               "2025-26 preliminary", None, None, "succeeded", fin))
run_ccd = a.execute("SELECT max(id) FROM import_runs").fetchone()[0]
a.execute(IR, ("osm_extract", "download", "https://download.geofabrik.de/north-america/us/kansas-latest.osm.pbf", None, sha, None,
               "2026-10-04T20:20:21Z", None, None, "succeeded", fin))
run_osm = a.execute("SELECT max(id) FROM import_runs").fetchone()[0]
a.execute(IR, ("csv_import", "csv", None, "Q3 leads.csv", sha, '{"name":"Organization"}', None, None, None, "succeeded", fin))
run_csv = a.execute("SELECT max(id) FROM import_runs").fetchone()[0]
check("A01 import_runs: valid download, extract and csv runs accepted", run_csv == 3)

# ---- source records -------------------------------------------------------------------------------
SR = ("INSERT INTO source_records(source_id,source_key,import_run_id,name,city,state,postcode,lat,lon,geo_precision,website,status,"
      "verify_flag,codes_json,codes_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
a.execute(SR, ("nces_ccd", "200519000001", run_ccd, "Emporia High School", "Emporia", "KS", "66801", 38.42185, -96.2238, "source",
               "https://ehs.example/", "open", 0, '{"file":"school","LEVEL":"High"}', "level High"))
a.execute(SR, ("nces_ccd", "200519000002", run_ccd, "Escuela Peñasco Elementary", "Emporia", "KS", "66801", None, None, "none",
               None, "open", 0, '{"file":"school","LEVEL":"Elementary"}', "level Elementary"))
a.execute(SR, ("osm_extract", "node/1001", run_osm, "Lyndon Valley School", None, None, None, 38.4300135, -96.20833, "source",
               None, "unknown", 1, '{"amenity":"school","gnis:feature_id":"477498"}', "amenity school"))
a.execute(SR, ("osm_extract", "way/2001", run_osm, "Emporia High School", "Emporia", "KS", "66801", 38.42185, -96.2238, "source",
               "https://ehs.example/", "unknown", 0, '{"amenity":"school"}', "amenity school"))
a.execute(SR, ("csv_import", f"csv:{run_csv}:row:1", run_csv, "Cafe Ole", "Emporia", "KS", "66801", None, None, "none", None, "unknown", 0, "{}", ""))
check("A01 source_records: records from three sources inserted", a.execute("SELECT count(*) FROM source_records").fetchone()[0] == 5)
check("A01 source_records: duplicate (source_id, source_key) rejected",
      raises(a, SR, ("nces_ccd", "200519000001", run_ccd, "Dup", None, None, None, None, None, "none", None, "open", 0, "{}", "")))
check("A01 source_records: state must be a 2-letter code ('Kansas' rejected)",
      raises(a, SR, ("nces_ccd", "x1", run_ccd, "X", None, "Kansas", None, None, None, "none", None, "open", 0, "{}", "")))
check("A01 source_records: lat without lon rejected",
      raises(a, "INSERT INTO source_records(source_id,source_key,import_run_id,name,lat,geo_precision) VALUES ('nces_ccd','x2',?,'X',38.0,'source')", (run_ccd,)))
check("A01 source_records: geo_precision 'source' without coordinates rejected",
      raises(a, SR, ("nces_ccd", "x3", run_ccd, "X", None, None, None, None, None, "source", None, "open", 0, "{}", "")))
check("A01 source_records: out-of-range latitude rejected",
      raises(a, SR, ("nces_ccd", "x4", run_ccd, "X", None, None, None, 91.0, 0.0, "source", None, "open", 0, "{}", "")))
check("A01 source_records: address-in-website value (CCD case) rejected at the DB as well",
      raises(a, SR, ("nces_ccd", "x5", run_ccd, "X", None, None, None, None, None, "none", "601 South Clinton Street", "open", 0, "{}", "")))
check("A01 source_records: codes_json must be an object",
      raises(a, SR, ("nces_ccd", "x6", run_ccd, "X", None, None, None, None, None, "none", None, "open", 0, "[]", "")))
check("A01 source_records: unknown status rejected",
      raises(a, SR, ("nces_ccd", "x7", run_ccd, "X", None, None, None, None, None, "none", None, "gone", 0, "{}", "")))
fts = lambda q: sorted(r[0] for r in a.execute("SELECT rowid FROM source_records_fts WHERE source_records_fts MATCH ?", (q,)))
check("A01 FTS5: 'valley' finds the OSM record", fts("valley") == [3])
check("A01 FTS5: diacritics folded ('penasco' finds 'Peñasco')", fts("penasco") == [2])
check("A01 FTS5: code labels searchable ('level' + 'high')", fts("level AND high") == [1])
a.execute("INSERT INTO source_records(source_id,source_key,import_run_id,name,codes_json) VALUES ('nces_ccd','200519000002',?, 'Escuela Penasco Elementary School', '{}') "
          "ON CONFLICT(source_id, source_key) DO UPDATE SET name=excluded.name, last_seen_at=" + NOW, (run_ccd,))
check("A01 FTS5: upsert (ON CONFLICT DO UPDATE) keeps the index in sync", fts("school AND penasco") == [2] and fts("elementary") == [2])
check("A01 FTS5: integrity-check passes", a.execute("INSERT INTO source_records_fts(source_records_fts) VALUES('integrity-check')") is not None)
bbox = lambda s, w, n, e: sorted(r[0] for r in a.execute(
    "SELECT id FROM source_records_geo WHERE min_lat>=? AND max_lat<=? AND min_lon>=? AND max_lon<=?", (s, n, w, e)))
check("A01 R*Tree: Emporia bbox (measured Nominatim bbox) contains the 3 geocoded records, not the uncoded ones",
      bbox(38.3179320, -96.2420610, 38.4407080, -96.1405250) == [1, 3, 4])
a.execute("UPDATE source_records SET lat=39.0, lon=-95.0 WHERE id=3")
check("A01 R*Tree: moving a record updates the index", bbox(38.3179320, -96.2420610, 38.4407080, -96.1405250) == [1, 4])
a.execute("UPDATE source_records SET stale_since=" + NOW + " WHERE id=2")
check("A01 stale rows stay queryable for links but are flagged", a.execute("SELECT count(*) FROM source_records WHERE stale_since IS NULL").fetchone()[0] == 4)

# ---- classification + attribution links ------------------------------------------------------------
a.execute("INSERT INTO source_record_types VALUES (1,'school','mapping'),(3,'school','mapping'),(4,'school','mapping'),(5,'food_drink','import')")
check("A01 source_record_types: duplicate (record,type) rejected", raises(a, "INSERT INTO source_record_types VALUES (1,'school','mapping')"))
check("A01 source_record_types: unknown 'via' rejected", raises(a, "INSERT INTO source_record_types VALUES (1,'college','llm')"))
P2 = ("INSERT INTO prospects(name,type,website,provenance,dedupe_key,field_sources_json) VALUES (?,?,?,?,?,?)")
a.execute(P2, ("Emporia High School", "school", "https://ehs.example/", "dataset", "host:ehs.example",
               '{"website":"nces_ccd","main_phone":"nces_ccd","address":"osm_extract"}'))
pid = a.execute("SELECT max(id) FROM prospects").fetchone()[0]
check("A01 prospects: provenance 'osm', 'dataset', 'user_list' accepted",
      all(a.execute(P2, (f"P{k}", "other", None, k, f"name:p{k}|", "{}")).rowcount == 1 for k in ("osm", "user_list")))
check("A01 prospects: field_sources_json must be a JSON object", raises(a, P2, ("Q", "other", None, "osm", "name:q|", "[]")))
a.execute("INSERT INTO prospect_records(prospect_id,record_id,role) VALUES (?,1,'primary'),(?,4,'merged')", (pid, pid))
check("A01 prospect_records: a second primary record for one prospect rejected",
      raises(a, "INSERT INTO prospect_records(prospect_id,record_id,role) VALUES (?,3,'primary')", (pid,)))
check("A01 contacts: provenance 'dataset' accepted (IPEDS CHFNM / NPI official / 990-N officer)",
      a.execute("INSERT INTO contacts(prospect_id,name,title,provenance,dedupe_key) VALUES (?,'Pat Example','Principal','dataset','name:pat example|principal')", (pid,)).rowcount == 1)
# deleting an import run cascades to its records (DB mechanics; the app deletes import runs only for CSV undo, spec-R250);
# FK-cascade deletes must also fire the FTS/R*Tree triggers
a.execute("DELETE FROM import_runs WHERE id=?", (run_osm,))
check("A01 cascade: deleting an import run removes its records", a.execute("SELECT count(*) FROM source_records WHERE source_id='osm_extract'").fetchone()[0] == 0)
check("A01 cascade: FK-cascade delete fires the FTS5 trigger (no orphan index rows; 'valley' gone)", fts("valley") == [] and
      a.execute("INSERT INTO source_records_fts(source_records_fts) VALUES('integrity-check')") is not None)
check("A01 cascade: FK-cascade delete fires the R*Tree trigger", a.execute("SELECT count(*) FROM source_records_geo WHERE id IN (3,4)").fetchone()[0] == 0)
check("A01 cascade: classification rows of removed records are gone", a.execute("SELECT count(*) FROM source_record_types WHERE record_id IN (3,4)").fetchone()[0] == 0)
check("A01 cascade: the prospect survives record removal; only the merged link is dropped",
      a.execute("SELECT count(*) FROM prospects WHERE id=?", (pid,)).fetchone()[0] == 1
      and a.execute("SELECT record_id FROM prospect_records WHERE prospect_id=?", (pid,)).fetchall() == [(1,)])
a.execute("UPDATE prospects SET deleted_at=" + NOW + " WHERE id=?", (pid,)); a.execute("DELETE FROM prospects WHERE id=?", (pid,))
check("A01 purge: prospect purge removes its record links but keeps the source record",
      a.execute("SELECT count(*) FROM prospect_records").fetchone()[0] == 0 and a.execute("SELECT count(*) FROM source_records WHERE id=1").fetchone()[0] == 1)
a.execute("DELETE FROM org_types WHERE id='veterinary'")
check("A01 type delete (unreferenced) cascades its templates and mappings",
      a.execute("SELECT count(*) FROM type_source_mappings WHERE org_type_id='veterinary'").fetchone()[0] == 0
      and a.execute("SELECT count(*) FROM query_templates WHERE org_type_id='veterinary'").fetchone()[0] == 0)

# ---- runs, ledger, csv mappings --------------------------------------------------------------------
RS = "INSERT INTO search_runs(operation_id,location_input,location_query,mode,sources_json,search_provider,prompt_version) VALUES (?,?,?,?,?,?,?)"
check("A01 search_runs: sources mode without search provider or prompt accepted (no LLM call)",
      a.execute(RS, ("s1", "Emporia, KS", "Emporia, KS", "sources", '["nces_ccd","osm_extract"]', None, None)).rowcount == 1)
check("A01 search_runs: sources mode with enrichment search provider accepted",
      a.execute(RS, ("s2", "Emporia, KS", "Emporia, KS", "sources", '["nces_ccd"]', "serper", None)).rowcount == 1)
check("A01 search_runs: sources mode with an empty source list rejected",
      raises(a, RS, ("s3", "Emporia, KS", "Emporia, KS", "sources", "[]", None, None)))
check("A01 search_runs: ai_knowledge without prompt_version rejected", raises(a, RS, ("s4", "X", "X", "ai_knowledge", "[]", None, None)))
check("A01 search_runs: web without provider still rejected", raises(a, RS, ("s5", "X", "X", "web", "[]", None, "discovery@2")))
U = "INSERT INTO api_usage(operation_id,operation_kind,service,provider,outcome,bytes,at) VALUES (?,?,?,?,?,?,?)"
for i in range(3):
    a.execute(U, (f"o{i}", "source_query", "overpass", "overpass-api.de", "ok", 120000, f"2026-10-06T0{i}:00:00.000Z"))
a.execute(U, ("old", "source_query", "overpass", "overpass-api.de", "ok", 5, "2026-10-04T00:00:00.000Z"))
meter = a.execute("SELECT count(*), sum(bytes) FROM api_usage WHERE service='overpass' AND provider='overpass-api.de' AND at > ?",
                  ("2026-10-05T03:00:00.000Z",)).fetchone()
check(f"A01 api_usage: rolling-24h Overpass meter (requests, bytes) = {meter}", meter == (3, 360000))
check("A01 api_usage: new kinds/services accepted (dataset_import/download, suggest_types/llm, source_query/registry)",
      all(a.execute(U, ("n", k, s_, "x", "ok", 1, "2026-10-06T00:00:00.000Z")).rowcount == 1
          for k, s_ in [("dataset_import", "download"), ("suggest_types", "llm"), ("source_query", "registry")]))
check("A01 api_usage: negative bytes rejected", raises(a, U, ("n", "source_query", "overpass", "x", "ok", -1, "2026-10-06T00:00:00.000Z")))
check("A01 api_usage: service 'crawl' still rejected", raises(a, U, ("n", "discover", "crawl", "x", "ok", 1, "2026-10-06T00:00:00.000Z")))
CM = "INSERT INTO csv_mappings(name,header_fingerprint,mapping_json) VALUES (?,?,?)"
a.execute(CM, ("CRM export", "b" * 64, '{"name":"Organization","website":"Web"}'))
check("A01 csv_mappings: duplicate header fingerprint rejected", raises(a, CM, ("again", "b" * 64, "{}")))
check("A01 csv_mappings: non-hex fingerprint rejected", raises(a, CM, ("x", "B" * 64, "{}")))
# ---- review F03: CSV source keys are namespaced per import; undo of one import never touches another ------------
b = fresh()
IRb = IR
b.execute(IRb, ("csv_import", "csv", None, "list-A.csv", "a" * 64, '{"name":"Organization"}', None, None, None, "succeeded", fin))
ra = b.execute("SELECT max(id) FROM import_runs").fetchone()[0]
b.execute(IRb, ("csv_import", "csv", None, "list-B.csv", "c" * 64, '{"name":"Company"}', None, None, None, "succeeded", fin))
rb = b.execute("SELECT max(id) FROM import_runs").fetchone()[0]
CSVR = "INSERT INTO source_records(source_id,source_key,import_run_id,name) VALUES ('csv_import',?,?,?)"
check("review F03: a bare 'row:<n>' CSV key is rejected (keys carry their import run)", raises(b, CSVR, ("row:1", rb, "X")))
check("review F03: a CSV key in another run's namespace is rejected", raises(b, CSVR, (f"csv:{ra}:row:2", rb, "X")))
for n in (1, 2):
    b.execute(CSVR, (f"csv:{ra}:row:{n}", ra, f"A{n}"))
    b.execute(CSVR, (f"csv:{rb}:row:{n}", rb, f"B{n}"))
check("review F03: two unrelated lists with the same row numbers coexist (4 records)",
      b.execute("SELECT count(*) FROM source_records WHERE source_id='csv_import'").fetchone()[0] == 4)
check("review F03: re-pointing a CSV record to another import by upsert is rejected by the key CHECK",
      raises(b, "INSERT INTO source_records(source_id,source_key,import_run_id,name) VALUES ('csv_import',?,?,'A1') "
                "ON CONFLICT(source_id, source_key) DO UPDATE SET import_run_id=excluded.import_run_id", (f"csv:{ra}:row:1", rb)))
b.execute("DELETE FROM import_runs WHERE id=?", (rb,))   # Undo import B (spec-R250)
check("review F03: undo of list B removes only B's records; list A's records survive",
      sorted(r[0] for r in b.execute("SELECT name FROM source_records WHERE source_id='csv_import'")) == ["A1", "A2"])

# ---- review F08: online-query cache membership is recorded per run, not via import_run_id --------------------------
OQ = ("INSERT INTO import_runs(source_id,kind,url,request_hash,expires_at,status,finished_at,rows_upserted,truncated) "
      "VALUES (?,?,?,?,?,?,?,?,?)")
EXP = "2026-10-13T00:00:00.000Z"
b.execute(OQ, ("osm_overpass", "online_query", "https://overpass.example/api/interpreter", "1" * 64, EXP, "succeeded", fin, 2, 0))
q1 = b.execute("SELECT max(id) FROM import_runs").fetchone()[0]
ORr = ("INSERT INTO source_records(source_id,source_key,import_run_id,name,codes_json) VALUES ('osm_overpass',?,?,?,?) "
       "ON CONFLICT(source_id, source_key) DO UPDATE SET import_run_id=excluded.import_run_id, name=excluded.name RETURNING id")
n1 = b.execute(ORr, ("node/1", q1, "North School", '{"amenity":"school"}')).fetchone()[0]
n2 = b.execute(ORr, ("node/2", q1, "Mid School", '{"amenity":"school"}')).fetchone()[0]
b.executemany("INSERT INTO import_run_records VALUES (?,?)", [(q1, n1), (q1, n2)])
# a second, overlapping query (school + church) re-sees node/2 and adds node/3
b.execute(OQ, ("osm_overpass", "online_query", "https://overpass.example/api/interpreter", "2" * 64, EXP, "succeeded", fin, 2, 0))
q2 = b.execute("SELECT max(id) FROM import_runs").fetchone()[0]
m2 = b.execute(ORr, ("node/2", q2, "Mid School", '{"amenity":"school"}')).fetchone()[0]
n3 = b.execute(ORr, ("node/3", q2, "First Church", '{"amenity":"place_of_worship"}')).fetchone()[0]
b.executemany("INSERT INTO import_run_records VALUES (?,?)", [(q2, m2), (q2, n3)])
naive = b.execute("SELECT count(*) FROM source_records WHERE import_run_id=?", (q1,)).fetchone()[0]
served = lambda run: sorted(r[0] for r in b.execute(
    "SELECT r.source_key FROM import_run_records m JOIN source_records r ON r.id = m.record_id WHERE m.import_run_id=?", (run,)))
check(f"review F08: after an overlapping query, import_run_id membership under-reports run 1 ({naive} of 2 — the defect)", naive == 1)
check(f"review F08: the run's link set still serves exactly run 1's records {served(q1)}; run 2 serves {served(q2)}",
      served(q1) == ["node/1", "node/2"] and served(q2) == ["node/2", "node/3"])
hit_ok = lambda run: b.execute("SELECT (SELECT count(*) FROM import_run_records WHERE import_run_id=?) = rows_upserted "
                               "FROM import_runs WHERE id=?", (run, run)).fetchone()[0] == 1
check("review F08: cache-hit guard (link count = rows_upserted) holds for both runs", hit_ok(q1) and hit_ok(q2))
b.execute("DELETE FROM source_records WHERE id=?", (n1,))      # a record vanishes (defensive case)
check("review F08: a vanished record makes the guard fail, so the hit is treated as a miss (never fewer records)",
      not hit_ok(q1) and hit_ok(q2))
b.execute(IRb, ("csv_import", "csv", None, "list-C.csv", "d" * 64, '{"name":"Org"}', None, None, None, "succeeded", fin))
rc_ = b.execute("SELECT max(id) FROM import_runs").fetchone()[0]
b.execute(CSVR, (f"csv:{rc_}:row:1", rc_, "C1"))
c1 = b.execute("SELECT id FROM source_records WHERE source_key=?", (f"csv:{rc_}:row:1",)).fetchone()[0]
check("review F08: run membership for a non-online run is rejected", raises(b, "INSERT INTO import_run_records VALUES (?,?)", (rc_, c1)))
b.execute(OQ, ("npi_registry", "online_query", "https://npiregistry.cms.hhs.gov/api/", "3" * 64, EXP, "succeeded", fin, 0, 1))
qn = b.execute("SELECT max(id) FROM import_runs").fetchone()[0]
check("review F08: a record of another source cannot join an online run", raises(b, "INSERT INTO import_run_records VALUES (?,?)", (qn, n3)))
check("review F08: the truncated flag is stored on the cache run (repeated on hits)",
      b.execute("SELECT truncated FROM import_runs WHERE id=?", (qn,)).fetchone()[0] == 1
      and raises(b, OQ, ("npi_registry", "online_query", "https://npiregistry.cms.hhs.gov/api/", "4" * 64, EXP, "succeeded", fin, 0, 2)))

# ---- review F21: dataset / region removal deletes unlinked records and marks linked ones stale ----------------------
b.execute(IR, ("nces_ccd", "download", "https://nces.ed.gov/x.zip", None, "e" * 64, None, "2025-26 preliminary", None, None, "succeeded", fin))
rk = b.execute("SELECT max(id) FROM import_runs").fetchone()[0]
D1 = "INSERT INTO source_records(source_id,source_key,import_run_id,name,state) VALUES ('nces_ccd',?,?,?,'KS') RETURNING id"
linked = b.execute(D1, ("200519000001", rk, "Emporia High School")).fetchone()[0]
b.execute(D1, ("200519000003", rk, "Walnut School"))
b.execute("INSERT INTO prospects(name,type,provenance,dedupe_key) VALUES ('Emporia High School','school','dataset','host:ehs.example')")
pk = b.execute("SELECT max(id) FROM prospects").fetchone()[0]
b.execute("INSERT INTO prospect_records(prospect_id,record_id,role) VALUES (?,?,'primary')", (pk, linked))
b.execute("DELETE FROM source_records WHERE source_id='nces_ccd' AND state='KS' AND NOT EXISTS "
          "(SELECT 1 FROM prospect_records pr WHERE pr.record_id = source_records.id)")
b.execute("UPDATE source_records SET stale_since=" + NOW + " WHERE source_id='nces_ccd' AND state='KS' AND stale_since IS NULL")
check("review F21: removal keeps the linked record (stale, link intact), deletes the unlinked one, keeps the import run",
      b.execute("SELECT count(*), sum(stale_since IS NOT NULL) FROM source_records WHERE source_id='nces_ccd'").fetchone() == (1, 1)
      and b.execute("SELECT record_id FROM prospect_records WHERE prospect_id=?", (pk,)).fetchone() == (linked,)
      and b.execute("SELECT count(*) FROM import_runs WHERE id=?", (rk,)).fetchone()[0] == 1
      and b.execute("INSERT INTO source_records_fts(source_records_fts) VALUES('integrity-check')") is not None)
check("review F03/F08/F21: integrity_check + foreign_key_check on the second database",
      b.execute("PRAGMA integrity_check").fetchone()[0] == "ok" and b.execute("PRAGMA foreign_key_check").fetchall() == [])

check("A01 final integrity_check + foreign_key_check", a.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
      and a.execute("PRAGMA foreign_key_check").fetchall() == [])
