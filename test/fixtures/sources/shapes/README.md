# Shape fixtures (synthetic, modelled on the 2026-10-06 live smoke test)

These files reproduce the **layouts** that the first live end-to-end run measured (docs/BUILD-LOG.md § Live smoke
(2026-10-06)). They contain **no published records**: every organisation, person, street, phone number, website,
e-mail address and identifier (NCES ids, UNITID, PPIN, EIN, NPI, OSM ids, USGS GUIDs) is invented. Geography is kept
(city, state, ZIP5, county FIPS, CBSA names); coordinates are moved by up to a few hundred metres. Kept from the real
responses: column headers and field order, delimiters, quoting, BOM, line endings, field counts (including the
malformed 27 / 28-field Form 990-N rows), status and category codes, and response envelopes. Two files carry no records
and are kept as served: the CCD file-listing API answers (`nces_ccd/ccd-listing-*.json`, publisher metadata) and the
Overpass error page (`overpass/interpreter-504.html`, server boilerplate). `overpass/query-emporia-food_drink.txt` is
the query this app sends.

Tests never touch the network: `test/integration/live-shapes.test.ts` serves these files through the FakeDownloader;
the Nominatim, Overpass and NPI tests serve theirs through MockAgent. To check the parsers against the **real** files,
use the opt-in capture in `scripts/live-capture/` (local only, git-ignored).

| File | Real source it is modelled on | Shape facts it pins |
|---|---|---|
| `usgs_structures/layer16_ks_example.json` | `https://carto.nationalmap.gov/arcgis/rest/services/structures/MapServer/16/query?where=STATE='KS' AND CITY='Emporia'&outFields=*&outSR=4326&f=json&resultRecordCount=2000&resultOffset=0` | attribute keys are **lower case** (`name`, `permanent_identifier`, `fcode`, `loaddate` …); upper case only in `fieldAliases`; `exceededTransferLimit` is **absent** on a last page |
| `usgs_structures/layer3_ks_offset0_count3.json` | `…/MapServer/3/query?where=STATE='KS'&…&resultRecordCount=3&resultOffset=0` | `exceededTransferLimit: true` when more features remain |
| `usgs_structures/layer3_ks_offset586.json` | `…/MapServer/3/query?where=STATE='KS'&…&resultOffset=586` | last page: no flag |
| `nces_ccd/ccd-listing-40.json`, `ccd-listing-41.json` | `https://nces.ed.gov/ccd/datatables/api/File/0/0/{40,41}/0/0/0` | `{selectionGroupModels, lookupLists}`; `…componentGroups[].files[].fileURL` absolute `https://nces.ed.gov/ccd/data/zip/…`; year 41 answers 200 with no files |
| `nces_ccd/ccd_sch_029_2526_w_0a_050626.csv` | inner CSV of `https://nces.ed.gov/ccd/data/zip/ccd_sch_029_2526_w_0a_050626.zip` | 65 columns, LF, ASCII; 4 KS + 2 AL rows |
| `nces_ccd/ccd_lea_029_2526_w_0a_050626.csv` | inner CSV of `…/ccd_lea_029_2526_w_0a_050626.zip` | national file includes `LSTATE` `PW` / `MH` / `FM` (not US states) |
| `nces_ccd/EDGE_GEOCODE_PUBLICSCH_2425.TXT` | `https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICSCH_2425.zip` | headerless, `\|`, 23 fields, CRLF; a name with a literal `\|` is double-quoted |
| `nces_ccd/EDGE_GEOCODE_PUBLICLEA_2425.TXT` | `…/EDGE_GEOCODE_PUBLICLEA_2425.zip` | **34 fields** (LEAID 0, NAME 1, CNTY 8, NMCNTY 9, LAT 10, LON 11) |
| `nces_pss/pss2324_pu.csv` | inner CSV of `https://nces.ed.gov/surveys/pss/zip/pss2324_pu_csv.zip` | 359 columns (replicate weights), latin-1, CRLF, no website column; 2 KS + 7 AK rows |
| `ipeds_hd/hd2025.csv` | inner CSV of `https://nces.ed.gov/ipeds/complete-data-files/HD2025.zip` | UTF-8 BOM, CRLF; `IALIAS` is `\|`-separated; `CYACTIVE` 1 / 3; FM / PW / MH rows |
| `irs_bmf/eo_ks.csv` | `https://www.irs.gov/pub/irs-soi/eo_ks.csv` | 28 columns; ZIP+4 postcodes; X20 / blank-NTEE churches |
| `irs_990n/data-download-epostcard.txt` | inner TXT of `https://apps.irs.gov/pub/epostcard/data-download-epostcard.zip` | headerless, `\|`, 26 fields (EIN 0 … terminated 4, website 7, officer 8); 2 leading empty lines; rows with 27 / 28 fields (unescaped `\|` in website / DBA); junk website values (`N/A`, `K of C 9999`) |
| `nominatim/emporia-ks.jsonv2.json` | `https://nominatim.openstreetmap.org/search?q=Emporia, KS&format=jsonv2&addressdetails=1&limit=5` | jsonv2 extras: `licence`, `place_rank`, `importance`, `name`, `ISO3166-2-lvl4` |
| `overpass/status.txt`, `interpreter-504.html`, `interpreter-200-emporia-food_drink.json` | `https://overpass-api.de/api/status`, `/api/interpreter` | status text; HTML 504 (dispatcher timeout); JSON 200 with 37 nodes + 9 way centres |
| `npi_registry/api-emporia-ks-dentist.json` | `https://npiregistry.cms.hhs.gov/api/?version=2.1&enumeration_type=NPI-2&taxonomy_description=Dentist&city=Emporia&state=KS` | `result_count`, string `number`, MAILING + LOCATION addresses, taxonomies, authorized official |

`MANIFEST.json` holds the byte count and SHA-256 of each file.
