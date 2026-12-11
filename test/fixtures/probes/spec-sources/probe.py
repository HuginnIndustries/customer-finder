#!/usr/bin/env python3
"""spec-sources probe (amendment A01): builds the synthetic offline fixtures, parses them with the exact pinned
packages (osm-pbf-parser-node 1.1.4, csv-parse 7.0.3, yauzl 3.4.0) under the local Node, checks the results, and
emits the reference Overpass QL text the spec quotes. Writes output.txt, overpass-query-example.txt, fixtures/.

Run: (cd node && npm ci) ; python3 probe.py
"""
import json, pathlib, re, subprocess, sys, datetime

HERE = pathlib.Path(__file__).resolve().parent
res, ok = [], True

def check(name, cond):
    global ok
    ok &= bool(cond)
    res.append(f"[{'PASS' if cond else 'FAIL'}] {name}")

subprocess.run([sys.executable, str(HERE / "build_fixtures.py")], check=True, capture_output=True)
man = json.loads((HERE / "fixtures/MANIFEST.json").read_text())
check(f"fixtures built ({len(man)} files, MANIFEST.json with sha256 + layout status)", len(man) == 21)
pk = {p: json.loads((HERE / "node/node_modules" / p / "package.json").read_text())["version"]
      for p in ["osm-pbf-parser-node", "csv-parse", "yauzl", "pbf"]}
check(f"pinned versions installed {pk}", pk["osm-pbf-parser-node"] == "1.1.4" and pk["csv-parse"] == "7.0.3" and pk["yauzl"] == "3.4.0")
r = subprocess.run(["node", str(HERE / "node/verify.mjs"), str(HERE / "fixtures")], capture_output=True, text=True)
check("node verifier exits 0", r.returncode == 0)
v = json.loads(r.stdout)
res.append(f"node {v['node']}; pbf (transitive) {pk['pbf']}")

# ---- PBF -------------------------------------------------------------------------------------
ts = datetime.datetime.fromtimestamp(v["pbf"]["header"]["replication_timestamp"], datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
check(f"PBF header osmosis_replication_timestamp -> vintage {ts}", ts == "2026-10-04T20:20:21Z")
want = ["node/1001", "node/1002", "node/1003", "node/1005", "node/1006", "node/1008", "node/1009", "node/1014", "node/1016",
        "way/2001", "way/2002"]
check("two-pass filter keeps exactly the 9 named POI nodes + 2 named POI ways", v["pbf"]["poi_keys"] == want)
check("unnamed bench, disused:amenity, place=town, man_made=tower and building-only way are excluded",
      not {"node/1004", "node/1007", "node/1015", "node/1017", "way/2003"} & set(v["pbf"]["poi_keys"]))
check("POI relation counted and skipped (v1 imports nodes and ways only)", v["pbf"]["relations_skipped"] == 1)
check("way centre = bbox centre of its resolved node refs (Overpass `out center` semantics)",
      [round(x, 6) for x in v["pbf"]["way2001_center"]] == [38.42185, -96.2238])
check("dense-node coordinates decoded at 1e-7 granularity", abs(v["pbf"]["node1001_lat"] - 38.4300135) < 1e-9)
check("contact:* tags survive for the website/phone fallback chain", v["pbf"]["node1005_tags"].get("contact:website") == "https://sampleshears.example")
rb = v["raw_blob"]
check(f"non-zlib OSMData blob: parser throws ({rb.get('message')!r}); contained only because it ran in a worker thread",
      rb.get("threw") and rb.get("contained_in_worker"))

# ---- tabular -----------------------------------------------------------------------------------
c = v["csv"]
exp = {"ccd": (4, 21), "lea": (1, 13), "edge": (3, 23), "edge_drift": (1, 22), "pss": (2, 19), "ipeds": (2, 22), "bmf": (6, 28),
       "n990": (3, 26), "user_utf8": (5, 8), "user_cp1252": (2, 3), "user_tsv": (1, 3)}
for k, (rows, fields) in exp.items():
    check(f"csv-parse {k}: {rows} rows x {fields} fields", c[k].get("rows") == rows and c[k].get("field_counts") == [fields])
check("EDGE headerless file asserts 23 fields; the 22-field drift file is detectable", c["edge"]["fields"] == 23 and c["edge_drift"]["fields"] != 23)
check("IPEDS UTF-8 BOM stripped (first header is exactly 'UNITID')", c["ipeds"]["first_key"] == "UNITID")
check("user CSV UTF-8 BOM stripped (first header 'Organization')", c["user_utf8"]["first_key"] == "Organization")
check("windows-1252 user list decodes 'Café Olé' via TextDecoder('windows-1252')", c["user_cp1252"]["sample"][0] == "Café Olé")
z = v["zip"]
check("yauzl picks the CSV entry by regex past a SAS decoy", z.get("picked") == "ccd_sch_029_2526_w_0a_sample.csv" and len(z["entries"]) == 2)
check("CCD latin-1 text decoded through the ZIP stream ('Escuela Peñasco Elementary')", z.get("name1") == "Escuela Peñasco Elementary")

# ---- Overpass reference text + status parser -----------------------------------------------------
def overpass_ql(area_relation_id, selectors, timeout=25):
    lines = [f"[out:json][timeout:{timeout}];", f"area(id:{3600000000 + area_relation_id})->.a;", "("]
    for s in selectors:
        vals = s["values"]
        f = f'["{s["key"]}"]' if vals == ["*"] else (f'["{s["key"]}"="{vals[0]}"]' if len(vals) == 1 else f'["{s["key"]}"~"^({"|".join(vals)})$"]')
        f += "".join(f'["{a["key"]}"="{a["values"][0]}"]' for a in s.get("and", []))
        lines.append(f'  nwr{f}["name"](area.a);')
    lines += [");", "out center tags;"]
    return "\n".join(lines)
q = overpass_ql(129669, [{"key": "amenity", "values": ["school"]}, {"key": "amenity", "values": ["childcare", "kindergarten"]},
                         {"key": "leisure", "values": ["fitness_centre"], "and": [{"key": "sport", "values": ["yoga"]}]}])
(HERE / "overpass-query-example.txt").write_text(q + "\n", encoding="utf-8")
check("Overpass QL: one union query, measured header [out:json][timeout:25], area id 3600000000+129669, out center tags",
      q.startswith("[out:json][timeout:25];\narea(id:3600129669)->.a;") and q.endswith("out center tags;") and q.count("nwr") == 3)
def parse_status(t):
    rl = re.search(r"^Rate limit: (\d+)$", t, re.M); free = re.search(r"^(\d+) slots? available now\.$", t, re.M)
    after = re.findall(r"^Slot available after: (\S+), in (\d+) seconds\.$", t, re.M)
    return {"rate_limit": int(rl.group(1)) if rl else None, "free": int(free.group(1)) if free else 0,
            "wait_s": min((int(a[1]) for a in after), default=None)}
s1 = parse_status((HERE / "fixtures/overpass/status-slots.txt").read_text()); s2 = parse_status((HERE / "fixtures/overpass/status-wait.txt").read_text())
check(f"/api/status parser: measured format -> {s1}; wait variant -> {s2}", s1 == {"rate_limit": 2, "free": 2, "wait_s": None}
      and s2 == {"rate_limit": 4, "free": 0, "wait_s": 45})
op = json.loads((HERE / "fixtures/overpass/interpreter-200.json").read_text())
check("Overpass fixture carries osm3s.timestamp_osm_base + ODbL copyright string", op["osm3s"]["timestamp_osm_base"] == "2026-10-06T05:13:20Z"
      and "ODbL" in op["osm3s"]["copyright"])
npi = json.loads((HERE / "fixtures/datasets/npi_registry/api-city-state-clinic.json").read_text())
check("NPI fixture: exactly one NPI-2 organisation survives the type-2 filter", sum(1 for x in npi["results"] if x["enumeration_type"] == "NPI-2") == 1)

res.append("OVERALL: " + ("PASS" if ok else "FAIL"))
(HERE / "output.txt").write_text("\n".join(res) + "\n", encoding="utf-8")
print("\n".join(res))
sys.exit(0 if ok else 1)
