#!/usr/bin/env python3
"""spec-sources probe, part 1: build the offline fixtures for amendment A01 (key-free sources).

All fixtures are SYNTHETIC. Column names, file layouts and response shapes follow what the research notes
measured (scratch/research/public-datasets.md, scratch/research/osm-overpass.md); values are invented and use
`.example` domains. Where the research marked a layout [unverified] the fixture says so in MANIFEST.json and the
spec routes it to spike spec-SP8 / spec-SP9 for live capture.

Writes only below ./fixtures/.
"""
import csv, io, json, pathlib, struct, zipfile, zlib, hashlib, datetime

HERE = pathlib.Path(__file__).resolve().parent
FX = HERE / "fixtures"
manifest = {}

def put(rel, data, note, verified_layout):
    p = FX / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    p.write_bytes(data)
    manifest[rel] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "note": note,
                     "layout": "as measured by research" if verified_layout else "UNVERIFIED layout - capture in spike"}

# --------------------------------------------------------------------------------------------
# 1. Minimal protobuf encoder + OSM PBF writer (fileformat.proto / osmformat.proto field numbers)
# --------------------------------------------------------------------------------------------
def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F; n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b); return bytes(out)

def zigzag(n):
    return (n << 1) ^ (n >> 63)

def key(field, wt):
    return varint((field << 3) | wt)

def f_varint(field, n):
    return key(field, 0) + varint(n)

def f_sint(field, n):
    return key(field, 0) + varint(zigzag(n))

def f_bytes(field, b):
    if isinstance(b, str):
        b = b.encode("utf-8")
    return key(field, 2) + varint(len(b)) + b

def packed(field, values, enc):
    body = b"".join(enc(v) for v in values)
    return f_bytes(field, body)

def pv(v):
    return varint(v)

def ps(v):
    return varint(zigzag(v))

def delta(xs):
    out, prev = [], 0
    for x in xs:
        out.append(x - prev); prev = x
    return out

def blob_and_header(kind, payload, compress=True):
    if compress:
        blob = f_varint(2, len(payload)) + f_bytes(3, zlib.compress(payload))
    else:
        blob = f_bytes(1, payload) + f_varint(2, len(payload))
    header = f_bytes(1, kind) + f_varint(3, len(blob))
    return struct.pack(">I", len(header)) + header + blob

class Strings:
    def __init__(self):
        self.idx = {"": 0}; self.order = [""]
    def __call__(self, s):
        if s not in self.idx:
            self.idx[s] = len(self.order); self.order.append(s)
        return self.idx[s]
    def table(self):
        return f_bytes(1, b"".join(f_bytes(1, s) for s in self.order))

REPL_TS = int(datetime.datetime(2026, 10, 4, 20, 20, 21, tzinfo=datetime.timezone.utc).timestamp())

def header_block():
    bbox = f_sint(1, -96_300_000_000) + f_sint(2, -96_100_000_000) + f_sint(3, 38_500_000_000) + f_sint(4, 38_300_000_000)
    return (f_bytes(1, bbox) + f_bytes(4, "OsmSchema-V0.6") + f_bytes(4, "DenseNodes")
            + f_bytes(16, "customer-finder-fixture/1") + f_varint(32, REPL_TS) + f_varint(33, 4242)
            + f_bytes(34, "https://download.geofabrik.example/north-america/us/kansas-updates"))

NODES = [
    (1001, 38.4300135, -96.2083300, {"amenity": "school", "name": "Lyndon Valley School", "gnis:feature_id": "477498", "ele": "347"}),
    (1002, 38.4050000, -96.1800000, {"amenity": "place_of_worship", "religion": "christian", "name": "Example Community Church",
                                     "website": "https://firstchurch.example/", "phone": "+1-620-555-0101", "addr:city": "Emporia"}),
    (1003, 38.4010000, -96.1900000, {"amenity": "fast_food", "name": "Burger Chain 123", "brand": "Burger Chain", "brand:wikidata": "Q000001"}),
    (1004, 38.4020000, -96.1910000, {"amenity": "bench"}),
    (1005, 38.4030000, -96.1920000, {"shop": "hairdresser", "name": "Sample Shears Salon", "contact:website": "https://sampleshears.example",
                                     "contact:phone": "+1 620 555 0102"}),
    (1006, 38.4040000, -96.1930000, {"leisure": "fitness_centre", "sport": "yoga", "name": "Example Yoga", "email": "hello@exampleyoga.example"}),
    (1007, 38.4060000, -96.1940000, {"disused:amenity": "school", "name": "Old Rinker School"}),
    (1008, 38.4070000, -96.1950000, {"craft": "plumber", "name": "Example Plumbing", "url": "https://exampleplumbing.example",
                                     "contact:mobile": "+1-620-555-0103"}),
    (1009, 38.4218000, -96.2238000, {"amenity": "school", "name": "Emporia High School", "website": "https://ehs.example/"}),
    (1010, 38.4200000, -96.2250000, {}), (1011, 38.4237000, -96.2250000, {}),
    (1012, 38.4237000, -96.2226000, {}), (1013, 38.4200000, -96.2226000, {}),
    (1014, 38.3500000, -96.2000000, {"place": "farm", "name": "Example Farm"}),
    (1015, 38.4040054, -96.1816230, {"place": "town", "name": "Emporia"}),
    (1016, 38.3900000, -96.1700000, {"man_made": "works", "name": "Example Mill"}),
    (1017, 38.3950000, -96.1750000, {"man_made": "tower", "name": "Water Tower"}),
]
WAYS = [
    (2001, [1010, 1011, 1012, 1013, 1010], {"amenity": "school", "name": "Emporia High School", "addr:housenumber": "3302",
     "addr:street": "West 18th Avenue", "addr:city": "Emporia", "addr:postcode": "66801", "addr:state": "KS",
     "operator": "Emporia Public Schools", "operator:type": "public", "website": "https://ehs.example/"}),
    (2002, [1010, 1011, 1012], {"leisure": "park", "name": "Peter Pan Park"}),
    (2003, [1011, 1012, 1013], {"building": "yes", "name": "Some Building"}),
]
RELATIONS = [(3001, [("way", 2002, "outer")], {"type": "multipolygon", "amenity": "university", "name": "Emporia State University"})]

def data_block_dense():
    st = Strings()
    ids = [n[0] for n in NODES]
    lats = [round(n[1] * 1e7) for n in NODES]
    lons = [round(n[2] * 1e7) for n in NODES]
    kv = []
    for n in NODES:
        for k, v in n[3].items():
            kv += [st(k), st(v)]
        kv.append(0)
    dense = packed(1, delta(ids), ps) + packed(8, delta(lats), ps) + packed(9, delta(lons), ps) + packed(10, kv, pv)
    group = f_bytes(2, dense)
    return st.table() + f_bytes(2, group)

def data_block_ways():
    st = Strings()
    group = b""
    for wid, refs, tags in WAYS:
        keys = [st(k) for k in tags]; vals = [st(v) for v in tags.values()]
        group += f_bytes(3, f_varint(1, wid) + packed(2, keys, pv) + packed(3, vals, pv) + packed(8, delta(refs), ps))
    return st.table() + f_bytes(2, group)

def data_block_relations():
    st = Strings()
    group = b""
    types = {"node": 0, "way": 1, "relation": 2}
    for rid, members, tags in RELATIONS:
        keys = [st(k) for k in tags]; vals = [st(v) for v in tags.values()]
        roles = [st(m[2]) for m in members]
        group += f_bytes(4, f_varint(1, rid) + packed(2, keys, pv) + packed(3, vals, pv) + packed(8, roles, pv)
                         + packed(9, delta([m[1] for m in members]), ps) + packed(10, [types[m[0]] for m in members], pv))
    return st.table() + f_bytes(2, group)

pbf = (blob_and_header("OSMHeader", header_block()) + blob_and_header("OSMData", data_block_dense())
       + blob_and_header("OSMData", data_block_ways()) + blob_and_header("OSMData", data_block_relations()))
put("osm/emporia-synthetic.osm.pbf", pbf, "17 nodes, 3 ways, 1 relation; header replication timestamp 2026-10-04T20:20:21Z", True)
raw = blob_and_header("OSMHeader", header_block()) + blob_and_header("OSMData", data_block_dense(), compress=False)
put("osm/raw-blob.osm.pbf", raw, "OSMData blob stored raw (uncompressed) - the pinned parser inflates zlib_data only", True)

# Overpass (shapes measured in osm-overpass.md §1.3, §2.3, §2.4; values synthetic)
overpass = {
    "version": 0.6, "generator": "Overpass API 0.7.62.11 87bfad18",
    "osm3s": {"timestamp_osm_base": "2026-10-06T05:13:20Z", "timestamp_areas_base": "2026-10-04T21:27:58Z",
              "copyright": "The data included in this document is from www.openstreetmap.org. The data is made available under ODbL."},
    "elements": [
        {"type": "node", "id": 1001, "lat": 38.4300135, "lon": -96.2083300,
         "tags": {"amenity": "school", "ele": "347", "gnis:feature_id": "477498", "name": "Lyndon Valley School"}},
        {"type": "way", "id": 2001, "center": {"lat": 38.42185, "lon": -96.2238},
         "tags": {"addr:city": "Emporia", "addr:housenumber": "3302", "addr:postcode": "66801", "addr:state": "KS",
                  "addr:street": "West 18th Avenue", "amenity": "school", "name": "Emporia High School",
                  "operator": "Emporia Public Schools", "operator:type": "public", "website": "https://ehs.example/"}},
    ],
}
put("overpass/interpreter-200.json", json.dumps(overpass, indent=1), "out center tags response", True)
put("overpass/status-slots.txt", "Connected as: 1079486426\nCurrent time: 2026-10-06T05:14:59Z\nAnnounced endpoint: gall.openstreetmap.de/\n"
    "Rate limit: 2\n2 slots available now.\nCurrently running queries (pid, space limit, time limit, start time):\n",
    "/api/status with free slots (measured format)", True)
put("overpass/status-wait.txt", "Connected as: 1079486426\nCurrent time: 2026-10-06T05:16:02Z\nAnnounced endpoint: lambert.openstreetmap.de/\n"
    "Rate limit: 4\nSlot available after: 2026-10-06T05:16:47Z, in 45 seconds.\nCurrently running queries (pid, space limit, time limit, start time):\n",
    "/api/status without a free slot; 'Slot available after' line format from the manual, exact text unverified", False)
put("overpass/interpreter-504.txt", "Dispatcher_Client::request_read_and_idx::timeout. The server is probably too busy to handle your request.",
    "HTTP 504 body (measured)", True)
nominatim = [{"place_id": 1, "osm_type": "relation", "osm_id": 129669, "lat": "38.4040054", "lon": "-96.1816230",
              "category": "boundary", "type": "administrative", "addresstype": "town",
              "display_name": "Emporia, Lyon County, Kansas, 66801, United States",
              "boundingbox": ["38.3179320", "38.4407080", "-96.2420610", "-96.1405250"],
              "address": {"town": "Emporia", "county": "Lyon County", "state": "Kansas", "postcode": "66801",
                          "country": "United States", "country_code": "us"}}]
put("nominatim/emporia-ks.json", json.dumps(nominatim, indent=1), "jsonv2 candidate; relation id and bbox measured, address block assumed", False)

# --------------------------------------------------------------------------------------------
# 2. Public datasets (column names as measured; values synthetic)
# --------------------------------------------------------------------------------------------
def csv_bytes(header, rows, delim=",", encoding="utf-8", bom=False, write_header=True, crlf=True):
    s = io.StringIO()
    w = csv.writer(s, delimiter=delim, lineterminator="\r\n" if crlf else "\n")
    if write_header:
        w.writerow(header)
    for r in rows:
        w.writerow(r)
    data = s.getvalue().encode(encoding)
    return (b"\xef\xbb\xbf" + data) if bom else data

CCD_SCH_H = ["SCHOOL_YEAR", "NCESSCH", "SCH_NAME", "LEA_NAME", "LEAID", "LSTREET1", "LSTREET2", "LSTREET3", "LCITY", "LSTATE",
             "LZIP", "LZIP4", "PHONE", "WEBSITE", "SY_STATUS_TEXT", "UPDATED_STATUS_TEXT", "SCH_TYPE_TEXT", "CHARTER_TEXT",
             "GSLO", "GSHI", "LEVEL"]
CCD_SCH = [
    ["2025-2026", "200519000001", "Emporia High School", "Emporia", "2005190", "3302 West 18th Avenue", "", "", "Emporia", "KS",
     "66801", "", "(620)341-2365", "https://ehs.example/", "Open", "Open", "Regular School", "No", "09", "12", "High"],
    ["2025-2026", "200519000002", "Escuela Peñasco Elementary", "Emporia", "2005190", "100 Main Street", "", "", "Emporia", "KS",
     "66801", "", "(620)555-0110", "http://601 South Clinton Street", "Open", "Open", "Regular School", "No", "KG", "05", "Elementary"],
    ["2025-2026", "200519000003", "Lowther North Middle", "Emporia", "2005190", "200 Elm Street", "", "", "Emporia", "KS",
     "66801", "", "(620)555-0111", "lowther.example", "Open", "Open", "Regular School", "No", "06", "08", "Middle"],
    ["2025-2026", "200519000004", "Closed Valley School", "Emporia", "2005190", "9 Old Road", "", "", "Emporia", "KS",
     "66801", "", "(620)555-0112", "", "Closed", "Closed", "Regular School", "No", "KG", "08", "Elementary"],
]
ccd_csv = csv_bytes(CCD_SCH_H, CCD_SCH, encoding="latin-1")
put("datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.csv", ccd_csv, "CCD school directory sample, latin-1", True)
zb = io.BytesIO()
with zipfile.ZipFile(zb, "w", zipfile.ZIP_DEFLATED) as z:
    for name, data in [("ccd_sch_029_2526_w_0a_sample.sas7bdat", b"\x00" * 64), ("ccd_sch_029_2526_w_0a_sample.csv", ccd_csv)]:
        zi = zipfile.ZipInfo(name, date_time=(2026, 7, 1, 0, 0, 0)); zi.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(zi, data)   # fixed timestamp -> byte-reproducible fixture
put("datasets/nces_ccd/ccd_sch_029_2526_w_0a_sample.zip", zb.getvalue(), "ZIP with a SAS decoy + the CSV (entry selection by regex)", True)
CCD_LEA_H = ["SCHOOL_YEAR", "LEAID", "LEA_NAME", "LSTREET1", "LCITY", "LSTATE", "LZIP", "PHONE", "WEBSITE", "SY_STATUS_TEXT",
             "UPDATED_STATUS_TEXT", "LEA_TYPE_TEXT", "OPERATIONAL_SCHOOLS"]
put("datasets/nces_ccd/ccd_lea_029_2526_w_0a_sample.csv",
    csv_bytes(CCD_LEA_H, [["2025-2026", "2005190", "Emporia", "1700 West 7th Avenue", "Emporia", "KS", "66801", "(620)341-2200",
                           "https://usd.example/", "Open", "Open", "Regular public school district that is NOT a component of a supervisory union", "9"]],
              encoding="latin-1"), "CCD LEA directory sample", True)
EDGE = [["200519000001", "2005190", "Emporia High School", "20", "3302 West 18th Avenue", "Emporia", "KS", "66801", "20", "20111",
         "Lyon County", "32", "38.42185", "-96.22380", "21380", "Emporia, KS", "2", "", "", "2001", "20076", "20017", "2024-2025"],
        ["200519000002", "2005190", "Escuela Penasco Elementary", "20", "100 Main Street", "Emporia", "KS", "66801", "20", "20111",
         "Lyon County", "32", "38.40500", "-96.18000", "21380", "Emporia, KS", "2", "", "", "2001", "20076", "20017", "2024-2025"],
        ["200519000004", "2005190", "Closed Valley School", "20", "9 Old Road", "Emporia", "KS", "66801", "20", "20111",
         "Lyon County", "42", "38.35000", "-96.25000", "21380", "Emporia, KS", "2", "", "", "2001", "20076", "20017", "2024-2025"]]
put("datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_sample.TXT", csv_bytes([], EDGE, delim="|", write_header=False),
    "EDGE public-school geocodes: pipe-delimited, NO header, 23 fields (school 200519000003 deliberately absent)", True)
put("datasets/nces_ccd/EDGE_GEOCODE_PUBLICSCH_drift.TXT", csv_bytes([], [EDGE[0][:22]], delim="|", write_header=False),
    "EDGE row with 22 fields -> schema_drift", True)
PSS_H = ["PPIN", "PINST", "PADDRS", "PCITY", "PSTABB", "PZIP", "PZIP4", "PPHONE", "PCNTY24", "LATITUDE24", "LONGITUDE24",
         "TYPOLOGY", "RELIG", "ORIENT", "DIOCESE", "LEVEL", "NUMSTUDS", "NUMTEACH", "SIZE"]
put("datasets/nces_pss/pss2324_pu_sample.csv",
    csv_bytes(PSS_H, [["K9990001", "Sacred Heart School", "102 Cottonwood St", "Emporia", "KS", "66801", "", "6205550120", "20111",
                       "38.4101", "-96.1802", "1", "1", "1", "1", "1", "180", "14", "2"],
                      ["K9990002", "Prairie Montessori", "55 Commercial St", "Emporia", "KS", "66801", "", "6205550121", "20111",
                       "38.4011", "-96.1811", "6", "4", "7", "", "1", "40", "4", "1"]]),
    "PSS 2023-24 sample (subset of the 359 columns; lat/lon included)", True)
HD_H = ["UNITID", "INSTNM", "IALIAS", "ADDR", "CITY", "STABBR", "ZIP", "COUNTYCD", "COUNTYNM", "GENTELE", "WEBADDR", "CHFNM",
        "CHFTITLE", "EIN", "SECTOR", "CONTROL", "ICLEVEL", "INSTSIZE", "CLOSEDAT", "CYACTIVE", "LATITUDE", "LONGITUD"]
put("datasets/ipeds_hd/hd2025_sample.csv",
    csv_bytes(HD_H, [["999901", "Emporia State University (fixture)", "ESU", "1 Kellogg Circle", "Emporia", "KS", "66801-5415",
                      "20111", "Lyon County", "6205555000", "www.esu.example/", "Pat Example", "President", "486000000", "1", "1", "1",
                      "3", "-2", "1", "38.4172", "-96.1814"],
                     ["999902", "Closed College (fixture)", "", "5 Gone Rd", "Emporia", "KS", "66801", "20111", "Lyon County",
                      "6205555001", "www.closed.example", "", "", "", "2", "2", "1", "1", "2025-06-30", "0", "38.40", "-96.18"]],
              bom=True), "IPEDS HD2025 sample; UTF-8 BOM on the first header (UNITID)", True)
BMF_H = ["EIN", "NAME", "ICO", "STREET", "CITY", "STATE", "ZIP", "GROUP", "SUBSECTION", "AFFILIATION", "CLASSIFICATION", "RULING",
         "DEDUCTIBILITY", "FOUNDATION", "ACTIVITY", "ORGANIZATION", "STATUS", "TAX_PERIOD", "ASSET_CD", "INCOME_CD",
         "FILING_REQ_CD", "PF_FILING_REQ_CD", "ACCT_PD", "ASSET_AMT", "INCOME_AMT", "REVENUE_AMT", "NTEE_CD", "SORT_NAME"]
def bmf(ein, name, sub, cls, fnd, freq, ntee, street="1 Main St"):
    return [ein, name, "", street, "EMPORIA", "KS", "66801-0000", "0000", sub, "3", cls, "199001", "1", fnd, "000000000", "1",
            "01", "202312", "1", "1", freq, "0", "12", "1000", "1000", "1000", ntee, ""]
BMF = [bmf("480000001", "EXAMPLE COMMUNITY CHURCH", "03", "7", "10", "06", "X21"),
       bmf("480000002", "GRACE FELLOWSHIP", "03", "7", "10", "06", ""),
       bmf("480000003", "EMPORIA LIONS CLUB", "04", "1", "00", "02", "S80"),
       bmf("480000004", "EMPORIA YOUTH BASEBALL", "03", "1", "15", "02", "N63"),
       bmf("480000005", "EMPORIA AREA CHAMBER OF COMMERCE", "06", "3", "00", "01", "S41"),
       bmf("480000006", "LITTLE SPROUTS DAYCARE", "03", "1", "15", "01", "P33")]
put("datasets/irs_bmf/eo_ks_sample.csv", csv_bytes(BMF_H, BMF), "IRS EO BMF per-state CSV sample (28 measured columns)", True)
N990 = [["480000003", "2024", "EMPORIA LIONS CLUB", "T", "F", "01-01-2024", "12-31-2024", "lionsclub@emporialions.example",
         "Jordan Officer", "1 Main St", "", "EMPORIA", "", "KS", "66801", "US", "1 Main St", "", "EMPORIA", "", "KS", "66801", "US",
         "", "", ""],
        ["480000004", "2024", "EMPORIA YOUTH BASEBALL", "T", "F", "01-01-2024", "12-31-2024", "www.eyb.example", "Casey Coach",
         "2 Ball Park Rd", "", "EMPORIA", "", "KS", "66801", "US", "2 Ball Park Rd", "", "EMPORIA", "", "KS", "66801", "US",
         "EYB", "", ""],
        ["480000099", "2023", "DISBANDED CLUB", "T", "T", "01-01-2023", "12-31-2023", "", "", "", "", "", "", "KS", "", "US",
         "", "", "EMPORIA", "", "KS", "66801", "US", "", "", ""]]
put("datasets/irs_990n/data-download-epostcard_sample.txt", csv_bytes([], N990, delim="|", write_header=False),
    "Form 990-N e-Postcard sample: pipe-delimited, no header, 26 fields; FIELD ORDER is assumed from the data dictionary field list (research gives fields, not order)", False)
usgs = {"displayFieldName": "NAME", "geometryType": "esriGeometryPoint", "spatialReference": {"wkid": 4326, "latestWkid": 4326},
        "features": [
            {"attributes": {"NAME": "Emporia Fire Department Station 1", "ADDRESS": "119 East 6th Avenue", "CITY": "Emporia",
                            "STATE": "KS", "ZIPCODE": "66801", "FCODE": 74026, "FTYPE": 740, "GNIS_ID": "0", "LOADDATE": 1700000000000,
                            "PERMANENT_IDENTIFIER": "00000000-0000-4000-8000-000000000001"},
             "geometry": {"x": -96.1810, "y": 38.4045}},
            {"attributes": {"NAME": "Lyon County Fire District 2", "ADDRESS": "1 Rural Route", "CITY": "Americus", "STATE": "KS",
                            "ZIPCODE": "66835", "FCODE": 74026, "FTYPE": 740, "GNIS_ID": "0", "LOADDATE": 1700000000000,
                            "PERMANENT_IDENTIFIER": "00000000-0000-4000-8000-000000000002"},
             "geometry": {"x": -96.2600, "y": 38.5100}}],
        "exceededTransferLimit": False}
put("datasets/usgs_structures/layer16_ks_page0.json", json.dumps(usgs, indent=1),
    "ArcGIS REST query (f=json, outSR=4326); fields measured on layer 16, envelope keys standard ArcGIS (exceededTransferLimit unverified on this server)", False)
npi = {"result_count": 2, "results": [
    {"number": "1999999901", "enumeration_type": "NPI-2",
     "basic": {"organization_name": "FLINT HILLS FAMILY CLINIC (FIXTURE)", "authorized_official_first_name": "ROBIN",
               "authorized_official_last_name": "EXAMPLE", "authorized_official_title_or_position": "ADMINISTRATOR",
               "authorized_official_telephone_number": "620-555-0130", "status": "A"},
     "addresses": [{"address_purpose": "MAILING", "address_1": "PO BOX 1", "city": "EMPORIA", "state": "KS", "postal_code": "668010001",
                    "telephone_number": "620-555-0131"},
                   {"address_purpose": "LOCATION", "address_1": "10 HEALTH WAY", "city": "EMPORIA", "state": "KS",
                    "postal_code": "668010002", "telephone_number": "620-555-0132"}],
     "taxonomies": [{"code": "261QP2300X", "desc": "Clinic/Center, Primary Care", "primary": True}],
     "other_names": [{"organization_name": "FH FAMILY CLINIC", "type": "Doing Business As"}]},
    {"number": "1999999902", "enumeration_type": "NPI-1",
     "basic": {"first_name": "SAM", "last_name": "INDIVIDUAL"},
     "addresses": [{"address_purpose": "LOCATION", "address_1": "1 HOME ST", "city": "EMPORIA", "state": "KS", "postal_code": "66801",
                    "telephone_number": "620-555-0199"}],
     "taxonomies": [{"code": "207Q00000X", "desc": "Family Medicine", "primary": True}]}]}
put("datasets/npi_registry/api-city-state-clinic.json", json.dumps(npi, indent=1),
    "NPI Registry API v2.1 sample; addresses/basic/taxonomies/other_names measured, result_count/number/enumeration_type names assumed; contains one NPI-1 row that MUST be dropped", False)

# --------------------------------------------------------------------------------------------
# 3. User CSV lists
# --------------------------------------------------------------------------------------------
UL_H = ["Organization", "Web", "Phone", "City", "State", "Postal", "Contact", "Notes"]
put("csv/user-list-utf8-bom.csv",
    csv_bytes(UL_H, [["Emporia High School", "ehs.example", "620-341-2365", "Emporia", "Kansas", "66801", "Pat Coach", "met at expo"],
                     ["Café Olé", "https://cafeole.example", "620 555 0140", "Emporia", "KS", "66801-1234", "", ""],
                     ["=HYPERLINK(\"https://evil.example\",\"click\")", "javascript:alert(1)", "", "Emporia", "KS", "66801", "", ""],
                     ["", "https://noname.example", "", "Emporia", "KS", "66801", "", "missing name"],
                     ["Emporia High School", "", "", "Emporia", "KS", "66801", "", "duplicate within file"]], bom=True),
    "UTF-8 with BOM, comma, CRLF; includes duplicate, formula, javascript: and missing-name rows", True)
put("csv/user-list-cp1252.csv",
    csv_bytes(["Company", "Homepage", "Postcode"], [["Café Olé", "cafeole.example", "66801"], ["Bäckerei Prairie", "", "66801"]],
              delim=";", encoding="cp1252"), "windows-1252, semicolon", True)
put("csv/user-list.tsv", csv_bytes(["name", "url", "zip"], [["Example Yoga", "exampleyoga.example", "66801"]], delim="\t"),
    "tab-separated", True)

(FX / "MANIFEST.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n", encoding="utf-8")
print(f"built {len(manifest)} fixtures under {FX}")
