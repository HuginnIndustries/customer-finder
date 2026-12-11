# Key-free public datasets for customer-finder (US-first)

Research note for `customer-finder` (local-first prospecting; TypeScript / Node >= 22.19 / better-sqlite3 / local web app).
Scope: downloadable, key-free public datasets that can be imported into local SQLite and searched offline, plus user CSV import.

- **Access date for every source below: 2026-10-06** (all HEAD requests, sample downloads and live API calls were run on that date).
- Numbers marked *(measured)* come from files actually downloaded and parsed in this session (small files only; nothing multi-GB was downloaded).
- `[unverified]` marks claims that could not be checked against a live official source during this session.
- Download sizes are HTTP `Content-Length` values from HEAD requests unless noted.
- §2 (design) and §3 (recommendations) are proposals by the author, not sourced claims. Factual inputs to them carry citations or *(measured)* tags.

---

## 0. TL;DR

| Rank | Dataset | Org types | Phone | Website | Lat/lon | Size (download) | Verdict |
|---|---|---|---|---|---|---|---|
| 1 | NCES CCD school + LEA directory | public schools, districts | yes | ~69% schools / ~88% LEAs | via EDGE | 12.7 MB + 2.8 MB ZIP | **v1** |
| 2 | NCES EDGE public-school geocodes | lat/lon for CCD | – | – | yes | 30.4 MB ZIP | **v1** (join to CCD) |
| 3 | NCES PSS 2023-24 | private schools | yes | no | yes (in file) | 4.0 MB ZIP | **v1** |
| 4 | IPEDS HD2025 | colleges | yes | ~99% | yes | 1.0 MB ZIP | **v1** |
| 5 | IRS EO BMF (per-state CSV) | all registered nonprofits incl. many churches, civic clubs | no | no | no | 1.9 MB (DE) … 165 MB (region 3) | **v1** (needs geocoding for radius) |
| 6 | IRS Form 990-N bulk | small nonprofits (≤ $50k receipts) | no | yes (free-text) | no | 93.3 MB ZIP | **v1 enrichment** joined on EIN |
| 7 | USGS National Map Structures (REST) | fire/EMS, police, city halls, courthouses, post offices, hospitals, schools | no | no | yes | REST, paged 2,000/req | **v1** (replaces HIFLD Open) |
| 8 | CMS NPPES NPI (API + monthly file) | healthcare orgs (entity type 2) | yes | no | no | API keyless; full file 1.16 GB ZIP | API in v1, file later |
| 9 | CMS Hospital General Information | Medicare-certified hospitals | yes | no | no | 1.45 MB CSV | v1 (tiny) |
| 10 | State open-data (TX sales-tax permits w/ NAICS, CO/NY entity registries, TX/NY child-care) | businesses, child care | varies | varies | some | Socrata exports | per-state adapters later |
| – | HIFLD Open | – | – | – | – | – | **Drop** (decommissioned) |
| – | Census CBP / ZBP | counts only | – | – | – | 12.9 MB / 15.7 MB ZIP | market sizing only |

---

## 1. Dataset evaluations

### 1.1 NCES Common Core of Data (CCD) — public school and LEA (district) directories

- **Publisher:** U.S. Dept. of Education, National Center for Education Statistics (NCES).
- **What it contains:** the CCD "provide[s] basic information on public elementary and secondary schools, local education agencies (LEAs), and state education agencies (SEAs)" for every state, DC and the outlying territories.[1] The nonfiscal component includes directory data for schools, LEAs and SEAs.[1]
- **How files are listed:** `files.asp` is an Angular page; the actual file list comes from a JSON endpoint, `https://nces.ed.gov/ccd/datatables/api/File/0/0/{schoolYearId}/0/0/0` (schoolYearId 40 = 2025-26, 39 = 2024-25).[2] An adapter should read this endpoint to find the newest directory ZIP instead of hard-coding the file name.
- **Latest vintage:** SY 2025-26 *preliminary* directory (version "0a"); NCES's calendar lists "SY 2025-26 Preliminary Directory Data" for August 2026.[1] The SY 2024-25 v1a release, which adds membership, staff and lunch data, is dated December 2025.[1]
- **Download URLs (verified by HEAD):**
  - School directory 2025-26: `https://nces.ed.gov/ccd/data/zip/ccd_sch_029_2526_w_0a_050626.zip` — 12,718,258 bytes, Last-Modified 2026-07-01; contains a 41.1 MB CSV and a SAS file.[3]
  - LEA directory 2025-26: `https://nces.ed.gov/ccd/data/zip/ccd_lea_029_2526_w_0a_050626.zip` — 2,754,502 bytes, Last-Modified 2026-07-01; contains an 8.2 MB CSV.[4] (The JSON listing labels this file "26 MB", but the real Content-Length is 2.75 MB.[2][4])
  - Enrollment (membership, long format) 2024-25: `https://nces.ed.gov/ccd/Data/zip/ccd_sch_052_2425_l_1a_073025.zip` — 212,696,691 bytes.[5] NCES itself notes that some data files, "especially for student membership data, may be over 1GB".[1]
- **Format:** ZIP containing CSV (and SAS). Text is Latin-1-safe *(measured: parsed cleanly as latin-1)*.
- **Record counts (measured):** 102,102 school rows and 19,711 LEA rows in the 2025-26 preliminary files.[3][4]
- **Key fields (measured header of `ccd_sch_029_2526`):** `NCESSCH` (12-digit ID), `SCH_NAME`, `LEA_NAME`, `LEAID`, location address `LSTREET1..3, LCITY, LSTATE, LZIP, LZIP4`, mailing address `M*`, `PHONE`, `WEBSITE`, `SY_STATUS_TEXT` / `UPDATED_STATUS_TEXT` (Open, Closed, New, Inactive, Future, Added, Changed Boundary/Agency, Reopened), `SCH_TYPE_TEXT` (Regular, Alternative, Special Education, Career and Technical), `CHARTER_TEXT`, grade flags `G_PK_OFFERED … G_AE_OFFERED`, `GSLO`, `GSHI`, `LEVEL` (Elementary, Middle, High, Prekindergarten, Secondary, Other…).[3]
- **LEA fields (measured):** same address/phone/website/status block plus `LEA_TYPE_TEXT` (e.g. "Regular public school district…", "Independent charter district", "Service agency") and `OPERATIONAL_SCHOOLS`.[4]
- **Contact coverage (measured):** `PHONE` present on all 102,102 school rows; `WEBSITE` non-empty on 70,857 schools (~69%) and 17,346 of 19,711 LEAs (~88%).[3][4] Website values need validation: one sampled row had `WEBSITE = "http://601 South Clinton Street"` (an address, not a URL).[3] No email field.
- **Status (measured):** 99,108 of 102,102 schools are `Open`; 1,192 `Closed`, 454 `Inactive`, 304 `Future`.[3]
- **Size/enrollment:** not in the directory file; it comes from the membership file (213 MB ZIP for 2024-25).[5] For v1, use grade span (`GSLO`/`GSHI`) and `LEVEL` as the size hint. Add enrollment later via a streaming join on `NCESSCH`.
- **Lat/lon:** not in the CCD directory; join the EDGE geocode file (§1.3).
- **Licence:** NCES/EDGE school-location data on Data.gov say "All information contained in this file is in the public domain."[10] (A US federal work, so no attribution is required. Citing NCES is good practice.)
- **Area filtering:** `LSTATE`, `LZIP`; county FIPS (`CNTY`) and lat/lon come from EDGE. Districts can be filtered by `LEAID`.
- **Cadence:** annual. A preliminary directory comes first, followed by v1a/v2a revisions.[1][2]

### 1.2 NCES Private School Universe Survey (PSS)

- **Publisher:** NCES (collected by the U.S. Census Bureau).
- **Cadence / vintage:** biennial; the 2023-24 files are the latest. NCES says "Data from the 2025–26 PSS collection are being finalized and will be available in spring 2027."[6]
- **Format:** NCES says text files are "comma separated values (CSV) format (2013–14 and on)"; the downloads are ZIPs.[6]
- **Download URL:** `https://nces.ed.gov/surveys/pss/zip/pss2324_pu_csv.zip` — 3,970,317 bytes, Last-Modified 2026-09-04; contains `pss2324_pu.csv` (39.5 MB).[7]
- **Record count (measured):** 22,510 schools, 359 columns.[7]
- **Key fields (measured):** `PPIN` (permanent ID; NCES says "*PIN" should be the merge variable across years[6]), `PINST` (name), `PADDRS`, `PCITY`, `PSTABB`, `PZIP`, `PZIP4`, `PPHONE`, `PCNTY24` (county FIPS), `PL_ADD/PL_CIT/PL_STABB/PL_ZIP` (physical location if different), `LATITUDE24`, `LONGITUDE24`, `TYPOLOGY`, `RELIG`, `ORIENT`, `DIOCESE`, `LEVEL`, `NUMSTUDS` (enrollment), `NUMTEACH`, `SIZE`. Most other columns are survey items `P135…P660` plus replicate weights `REPW1..88`, which can be ignored.[7]
- **Contact coverage:** phone yes; **no website or email**.[7]
- **Lat/lon:** included in the CSV (`LATITUDE24/LONGITUDE24`), so the EDGE private-school file is not needed.[7] (The EDGE 2024-25 private-school link on the EDGE page currently returns HTTP 404; the latest working one is `EDGE_GEOCODE_PRIVATESCH_2324.zip`, 6,454,097 bytes.[8])
- **Code labels:** values for `RELIG`, `ORIENT`, `TYPOLOGY` and `LEVEL` are in the codebook/file layout linked from the PSS page.[6] Exact code→label tables were not transcribed here `[unverified]`.
- **Licence:** NCES public-use file; public domain as a federal work `[unverified — no explicit licence statement on the PSS page]`.
- **Area filtering:** `PSTABB`, `PZIP`, `PCNTY24`, lat/lon.

### 1.3 NCES EDGE geocodes (lat/lon for public schools, LEAs, postsecondary)

- **What:** EDGE "creates and assigns address geocodes (estimated latitude/latitude values) and other geographic indicators to public schools, public local education agencies, private schools, and postsecondary schools."[8]
- **Latest:** 2024-25 files: Public School File (29.0 MB), Public School District File (7.8 MB), Postsecondary School File (2.64 MB). They are based on TIGER 2024 and the 119th Congress.[8]
- **Download URLs (HEAD):** `https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICSCH_2425.zip` (30,448,565 bytes, Last-Modified 2025-12-19); `…/EDGE_GEOCODE_PUBLICLEA_2425.zip` (8,220,921 bytes); `…/EDGE_GEOCODE_POSTSECSCH_2425.zip` (2,702,056 bytes).[8][9]
- **Format (measured):** the public-school ZIP contains a shapefile ZIP, an XLSX, a SAS file and a **pipe-delimited `.TXT` with no header row** (102,178 lines, 23 fields).[9] Field order follows the EDGE variable table: `NCESSCH|LEAID|NAME|OPSTFIPS|STREET|CITY|STATE|ZIP|STFIP|CNTY|NMCNTY|LOCALE|LAT|LON|CBSA|NMCBSA|CBSATYPE|CSA|NMCSA|CD|SLDL|SLDU|SCHOOLYEAR`.[8][9] The NECTA columns are commented out of the page and absent from the observed rows. The adapter must assert the field count = 23.
- **Join:** `NCESSCH` → CCD school directory. `LEAID` → LEA file.
- **Note:** EDGE geocodes trail the directory by one year (2024-25 geocodes vs a 2025-26 directory). Expect a few hundred new schools without coordinates; fall back to ZIP centroid.
- **Licence:** public domain.[10]

### 1.4 IPEDS institutional directory (HD file) — colleges and universities

- **Publisher:** NCES IPEDS.
- **Download URL:** `https://nces.ed.gov/ipeds/complete-data-files/HD2025.zip` — 1,009,677 bytes, Last-Modified 2026-07-21; contains `hd2025.csv` (3.6 MB).[12] The Data Center lists "2025 | Institutional Characteristics | Directory information | HD2025" plus a dictionary ZIP (`HD2025_Dict.zip`).[11] (HD2024 is also available at the same path.)
- **Record count (measured):** 5,985 institutions; `CYACTIVE=1` on 5,916.[12]
- **Key fields (measured):** `UNITID` (the header carries a UTF-8 BOM, so strip `\ufeff`), `INSTNM`, `IALIAS`, `ADDR`, `CITY`, `STABBR`, `ZIP`, `COUNTYCD`, `COUNTYNM`, `GENTELE` (phone), `WEBADDR`, plus admissions, financial-aid and other URLs, `CHFNM`/`CHFTITLE` (chief executive name and title), `EIN`, `SECTOR`, `CONTROL`, `ICLEVEL`, `INSTSIZE` (size category), `CARNEGIE*`, `CLOSEDAT`, `CYACTIVE`, `LATITUDE`, `LONGITUD`.[12]
- **Contact coverage (measured):** `WEBADDR` non-empty for 5,935 of 5,985 (~99%). Phone is present. The **named chief executive** is included.[12]
- **Enrollment:** `INSTSIZE` is a size band. Exact headcount is in the EF/EFFY components (later).
- **Cadence:** annual, with provisional then final releases. The Data Center explains that final data "include revisions to the provisional release data."[11]
- **Licence:** public domain federal data `[unverified — no explicit licence on the Data Center page]`.
- **Area filtering:** `STABBR`, `ZIP`, `COUNTYCD`, lat/lon.

### 1.5 IRS Exempt Organizations Business Master File Extract (EO BMF)

- **Publisher:** IRS (TE/GE / SOI).
- **What:** "This is a cumulative file, and the data are the most recent information the IRS has for these organizations."[13] The data are "extracted monthly".[14]
- **Format and URLs:** CSV, published as one file per state plus DC, PR and international, and four region files.[13][14] URL pattern: `https://www.irs.gov/pub/irs-soi/eo_{st}.csv` (e.g. `eo_de.csv`, `eo_tx.csv`, `eo_xx.csv` for international) and `…/eo1.csv … eo4.csv` for regions.[13] The page was last reviewed 09-Sep-2026, and the sampled files have Last-Modified 2026-09-07.[13]
- **Sizes:** region 3 (Gulf/Pacific, including CA/TX/FL) `eo3.csv` = 165,307,146 bytes;[16] `eo_oh.csv` = 13,440,000 bytes; `eo_co.csv` = 6,264,107 bytes; `eo_de.csv` = 1,869,674 bytes (10,458 records) *(measured)*.[15] The irs.gov CDN often did not answer HEAD or range requests, so other state sizes were not captured `[unverified]`. At ~179 bytes per record (DE measured), a mid-size state is roughly 50–100k rows. The national total is ~1.9M records `[unverified estimate]`.
- **Fields (measured header):** `EIN, NAME, ICO (in care of), STREET, CITY, STATE, ZIP, GROUP, SUBSECTION, AFFILIATION, CLASSIFICATION, RULING, DEDUCTIBILITY, FOUNDATION, ACTIVITY, ORGANIZATION, STATUS, TAX_PERIOD, ASSET_CD, INCOME_CD, FILING_REQ_CD, PF_FILING_REQ_CD, ACCT_PD, ASSET_AMT, INCOME_AMT, REVENUE_AMT, NTEE_CD, SORT_NAME`.[15]
- **No phone, website, email or lat/lon.** Radius search needs geocoding (ZIP-centroid fallback in v1, address geocoding later).
- **Location semantics:** state and region "are determined from the filing address and generally represent the location of an organization's headquarters, which may or may not represent the state(s) in which an organization has operations."[14]
- **Codes useful for prospecting:**
  - `SUBSECTION` (501(c)(N)): 03 charitable/religious/educational; 04 civic leagues and social welfare; 05 labor and agricultural; 06 business leagues and **chambers of commerce**; 07 social clubs; 08 and 10 fraternal societies; 19 veterans' posts.[14]
  - `FOUNDATION` code 10 = "Church 170(b)(1)(A)(i)".[14] `FILING_REQ_CD` 06 = "990 - Not required to file (church)".[14]
  - `NTEE_CD`: the first letter is the major group (A Arts … X Religion-Related, Y Mutual & Membership Benefit, Z Unknown).[14] Useful sub-codes include B20–B28 (K-12 schools), B40–B43 (higher ed), E20–E32 (hospitals and clinics), M24 Fire Prevention, N60–N69 amateur sports (N63 Baseball/Softball, N64 Soccer), O20 Youth Centers, O40–O43 Scouting, P33 Child Day Care, S41 Chambers of Commerce, S80–S82 Service Clubs, W30 Veterans, X20–X22 Christianity, Y40–Y42 Fraternal.[14]
- **Churches — partial coverage (cite IRS):** the IRS lists what is *not* in the dataset: "Churches and other organizations that are not required under the Code to file an application and that have not filed an application for recognition of exemption."[14] Self-declared organizations are also excluded.[14] Treat BMF church coverage as a lower bound and combine it with OSM or user CSVs for places of worship.
- **Data quality (measured, DE):** 1,989 of 10,458 rows (~19%) have a blank `NTEE_CD`.[15] Map those using `SUBSECTION` + `CLASSIFICATION` + `FOUNDATION` as a fallback. 1,009 DE rows carry `FOUNDATION=10` (church).[15]
- **Licence:** IRS public-disclosure data; no licence terms on the page `[unverified — treated as public domain federal data]`.
- **Area filtering:** pick the state file(s); filter by `ZIP` (5-digit prefix of `ZIP`, which is ZIP+4 formatted `19809-0000`) and `CITY`.[15]

### 1.6 IRS Form 990-N, Pub 78, revocations, Form 990 XML

The IRS "Tax Exempt Organization Search bulk data downloads" page says "The data set files are updated monthly."[17]

- **Form 990-N (e-Postcard) — HIGH VALUE enrichment.** Pipe-delimited text in a ZIP: `https://apps.irs.gov/pub/epostcard/data-download-epostcard.zip`, 93,311,365 bytes, Last-Modified 2026-10-05.[20] The data dictionary fields include `EIN`, `Tax Year`, `Organization Name`, **`Website URL`** ("Web site address if the organization has one"), **`Principal Officer's Name`** with full officer address, the organization mailing address, and up to three DBA names.[18] 990-N filers confirm "annual gross receipts are $50,000 or less".[18] These are exactly the small civic clubs, booster clubs, youth leagues and PTAs a small business sells to. A sampled row for a Lions Club had an email address (a personal webmail address, redacted here) in the website field, so the parser must route values containing `@` to `email` *(measured)*.[20] Join it to the BMF on `EIN`. Only keep rows where "Organization has terminated" is `F`.[18]
- **Pub 78:** ZIP `https://apps.irs.gov/pub/epostcard/data-download-pub78.zip` (29,928,640 bytes) has only `TIN | Organization Name | City | State | Country | Deductibility Code`.[17][19] It adds nothing beyond the BMF except a "deductible charity" flag. **Skip.**
- **Auto-revocation list:** ZIP `…/data-download-revocation.zip` (47,561,205 bytes).[17] This could flag revoked orgs as `closed` later. Low priority.
- **Form 990 XML:** monthly ZIPs per year, e.g. `https://apps.irs.gov/pub/epostcard/990/xml/2026/2026_TEOS_XML_01A.zip` (71.5 MB) and `…_05A.zip` (521 MB), plus a per-year index CSV (54 MB for 2026).[21] The XML returns probably contain website, phone and officer data for larger orgs, but the XML element names were not checked `[unverified]`. Too heavy for v1; consider a later enrichment that pulls only the EINs in the user's area via the index CSV.

### 1.7 HIFLD Open — **DROP (decommissioned)**

- FGDC: "The HIFLD Subcommittee was retired in March 2026 … **The HIFLD Open part of the program has been decommissioned.**"[22]
- DHS now runs only **HIFLD Secure**, which "contains commercially licensed and FOUO (for official use only) data". "Access requires a GII account, a profile, and an approved Data Use Agreement (DUA)."[23] Not usable for a key-free consumer tool.
- **Archive:** the Data Rescue Project archived all HIFLD Open layers in DataLumos (ICPSR). The snapshot was taken "right before it went offline in August of 2025", 415 layers in total.[24] The archive is "relatively current data for the next couple of years; after that, it will serve primarily as a historic archive."[24] The DataLumos site returned a Cloudflare bot challenge to both curl and a headless browser in this session, so automated download is not viable `[unverified whether login is required]`. Example staleness: the archived "HIFLD OPEN Child Care Centers" covers "Time period: 2021-06-24--2022-03-01".[25]
- **Replacements per former HIFLD layer:**
  - Fire/EMS stations, police stations, hospitals, schools, colleges, city/town halls, courthouses, post offices, prisons → **USGS National Map Structures** (§1.7a).
  - Hospitals → **CMS Hospital General Information** (§1.8a) and NPPES.
  - Child care centers → **state licensing open data** (§1.11).
  - Places of worship → **IRS BMF** (partial) + **OpenStreetMap** (§1.11) + user CSV.

### 1.7a USGS National Map — Structures (the keyless HIFLD replacement)

- **What:** "USGS Structures from The National Map consists of data to include the name, function, location, and other core information and characteristics of selected manmade facilities. The types of structures collected are largely determined by the needs of disaster planning and emergency response, and homela[nd security]…"[26]
- **REST service (keyless):** `https://carto.nationalmap.gov/arcgis/rest/services/structures/MapServer`, `maxRecordCount` 2000.[26] Layers include 3 Post Offices, 4 City/Town Halls, 5 Courthouses, 14 Hospitals/Medical Centers, 15 Ambulance Services, 16 Fire Stations/EMS Stations, 18 Police Stations, 19 Prisons/Correctional Facilities, 21 Colleges/Universities, 22 Technical/Trade Schools, 23 Schools, 2 Cemeteries.[26]
- **National point counts (live `returnCountOnly`):** Post Offices 31,033; City/Town Halls 20,545; Courthouses 3,713; Hospitals 6,550; Ambulance 6,967; Fire/EMS 52,010; Police 18,217; Prisons 1,884; Colleges 5,276; Tech/Trade 2,383; Schools 110,223; Cemeteries 187,289.[26] For Ohio, layers 3/4/5/14/15/16/18/19/21/22/23 total 9,635 points.[26]
- **Fields (layer 16, live):** `NAME, ADDRESS, CITY, STATE, ZIPCODE, FCODE, FTYPE, GNIS_ID, PERMANENT_IDENTIFIER, LOADDATE, SOURCE_*` plus point geometry. Query with `outSR=4326` to get lon/lat.[26] A live query `where=state='VT'` on layer 16 returned 278 stations, e.g. "Albany Volunteer Fire Department, 720 Main Street, Albany VT 05820, fcode 74026".[26]
- **No phone, website or email.** The website must be discovered later by the app's existing site-finder.
- **Bulk alternative:** per-state GeoPackage ZIPs via the TNM Access API. Examples: Vermont 80,111,206 bytes, Ohio 1,272,981,750, Texas 2,597,134,008, California 2,425,230,459; national 29,812,200,571 bytes (published 2024-01-30); states published 2026-02-26/27.[27] *(Measured on the 2.8 MB American Samoa GPKG:)* the GPKG holds a small `Struct_Point` layer (37 rows) and a large `Struct_Poly_FEMA` building-footprint layer (13,412 rows), which explains the size.[27] **Prefer the REST service with a state/bbox filter over the GPKG.** A GeoPackage is a SQLite file, so better-sqlite3 could read it directly if ever needed.
- **Licence:** "USGS-authored or produced data and information are considered to be in the U.S. Public Domain."[28]
- **Area filtering:** `where=STATE='XX'`, `geometry=<bbox>&geometryType=esriGeometryEnvelope&inSR=4326`, or a point + `distance` + `units=esriSRUnit_StatuteMile` (standard ArcGIS REST query parameters `[unverified against this specific server]`). Page with `resultOffset`/`resultRecordCount` ≤ 2000.

### 1.8 CMS NPPES / NPI Registry — healthcare provider organisations

- **Full file:** "Monthly NPPES Downloadable File Version 2 (V.2)", `https://download.cms.gov/nppes/NPPES_Data_Dissemination_September_2026_V2.zip`. The page lists it as 1,105.79 MB; HEAD gives 1,159,503,721 bytes, Last-Modified 2026-09-14.[29] Weekly incrementals are 5.9–7.5 MB, and a monthly deactivation file is published.[29] Version 1 support ended "Effective 03/03/2026".[29]
- **Cadence:** monthly full replacement and weekly incrementals. The monthly files "contain all of the FOIA-disclosable active provider data in NPPES".[30]
- **Format:** CSV in which "Every data value (between the commas) is enclosed within double quotes".[30] Bundled reference files cover other names (Type 2), non-primary practice locations, and endpoints.[29]
- **Fields (measured from the weekly V2 file, 330 columns):** `NPI`, `Entity Type Code`, `Provider Organization Name (Legal Business Name)`, `Provider Other Organization Name`, mailing and **practice-location address + telephone + fax**, `Provider Enumeration Date`, `Last Update Date`, `NPI Deactivation Date`, **`Authorized Official Last/First Name, Title or Position, Telephone Number`**, and `Healthcare Provider Taxonomy Code_1..15` with `Primary Taxonomy Switch_n`.[30]
- **Entity type:** code 1 = Individual, 2 = Organization (CodeValues PDF).[30] *(Measured:)* the 2026-09-28→10-04 weekly file had 43,027 rows, 6,360 of them type 2, at ~1.2 KB per row uncompressed.[30] On that basis the full monthly CSV is roughly 7–9 GB uncompressed `[unverified estimate]`. **Do not download the full file in v1.** If needed later, stream-unzip it, keep only `Entity Type Code = 2` and the target states, and drop the rest.
- **No website/email; no lat/lon.** Phone and authorized-official contact are included.[30]
- **Privacy caveat:** CMS masks SSNs/ITINs/EINs that providers put into disclosable fields and "continued suppression of the EINs … of all Organizations".[30] Type 1 records are individuals (often home addresses). **Ingest entity type 2 only.**
- **NPI Registry API (keyless):** `https://npiregistry.cms.hhs.gov/api/?version=2.1&…`. A live call with `enumeration_type=NPI-2&postal_code=05401&limit=2` and no key returned JSON with `addresses[]` (LOCATION/MAILING, `telephone_number`), `basic.organization_name`, `basic.authorized_official_*`, `taxonomies[]` (`code`, `desc`, `primary`) and `other_names[]`.[32] Limits from the API page: "An API query will return a maximum of 200 results per request. The Skip field in the API will let you skip up to 1000 records. By using these two fields with your search criteria, you can get up to a maximum of 1,200 records over six requests."[31] *(Observed:)* `state` alone and `enumeration_type` alone are rejected ("requires additional search criteria"). `city+state`, `postal_code` (including a trailing wildcard `054*`) and `taxonomy_description=Clinic*` all worked.[32] Strategy: tile queries by ZIP × taxonomy to stay under the 1,200 cap.
- **Taxonomy labels:** NUCC publishes the code set as CSV (latest "Version 26.1 7/1/26", `https://www.nucc.org/images/stories/CSV/nucc_taxonomy_261.csv`). *(Measured:)* 883 codes with columns `Code, Grouping, Classification, Specialization, Definition, Notes, Display Name, Section`.[33] NUCC's licence terms were not reviewed `[unverified]`; it is safer to download the CSV at runtime than to vendor it.

### 1.8a CMS Hospital General Information (small, high-quality hospital list)

- `https://data.cms.gov/provider-data/dataset/xubh-q36u`; the metastore lists a CSV distribution (`Hospital_General_Information.csv`) and modified date 2026-07-22.[34] *(Measured:)* 1,450,767 bytes, 5,419 data rows. Fields include `Facility ID, Facility Name, Address, City/Town, State, ZIP Code, County/Parish, Telephone Number, Hospital Type, Hospital Ownership, Emergency Services`.[34] No website or lat/lon. Licence not stated in the metastore `[unverified]`.

### 1.9 State business-entity registries — "per-state adapter later"

Registries are mostly LLC shells and registered-agent addresses with no phone or website. They are useful for "all businesses in town" but low signal. The best open examples, verified via live Socrata metadata and `count(*)`:

| State | Dataset | Rows (2026-10-06) | Updated | Licence (metadata) | Notable fields |
|---|---|---|---|---|---|
| TX | Active **Sales Tax Permit Holders** (Comptroller) | 888,901 | 2026-10-03 | Public Domain | outlet name/address/county, **`outlet_naics_code`**, permit/first-sales dates[40] |
| TX | Active Franchise Taxpayers (Comptroller) | 3,484,555 | 2026-10-03 | not stated | taxpayer name/address/county, SOS file number, status codes[39] |
| CO | Business Entities in Colorado (SOS) | 3,118,383 | 2026-10-05 | Public Domain | principal + mailing address, `entitystatus`, `entitytype`, agent, formation date[38] |
| NY | Active Corporations: Beginning 1800 (DOS) | 4,292,238 | 2026-10-05 | not stated | `county`, `entity_type`, `location_*` address, chairman, agent[37] |
| FL | Sunbiz quarterly/daily corporate data | – | quarterly (Jan/Apr/Jul/Oct) | free "as is" | fixed-length text, `cordata.zip` split into 10 files[35][36] |
| CA | bizfile bulk orders | – | – | order-based | "users have the ability to order bulk data through the BE & UCC Bulk Orders link"[41]; pricing not verified `[unverified]` |
| TX SOS | SOSDirect / SOSPortal | – | – | paid | "$1.00 statutorily authorized fee associated with each search"[42]; bulk-order pricing not verified `[unverified]` |
| WA | data.wa.gov "Corporations Search" | – | 2015-11-30 | – | a non-tabular link only, no row access via API[43] |

- Florida provides "free data downloads for informational purposes" over SFTP with public credentials printed on the page.[35] Quarterly files "contain all data on record at the time the file is generated".[36]
- **Recommendation:** build a generic **Socrata adapter** (`/api/views/{id}.json` for schema and `/resource/{id}.csv?$where=…&$limit=…` for a state or county slice). Ship config entries for TX sales-tax permits (NAICS makes it the single most useful state business list), CO and NY. FL fixed-width can come later. CA/TX SOS bulk are out of scope (paid).

### 1.10 Census County Business Patterns (CBP) / ZIP Business Patterns / SUSB — counts only

- CBP gives "annual statistics for businesses with paid employees … at a detailed geography and 2- through 6-digit NAICS industry level", including number of establishments and employment by size class, at state, county, MSA and ZIP level.[44] There are **no names**; use it for market-size estimates (e.g. "~N dentists' offices in this county").
- **The Census API now needs a key:** "All data queries to the Census Data API now require an API key."[44] **Use the keyless CSV downloads instead:** CBP datasets are "downloadable files in comma-separated value (CSV) format", 1986 to the current reference year.[45] The latest is 2023: `https://www2.census.gov/programs-surveys/cbp/datasets/2023/cbp23co.zip` (12,919,520 bytes), `…/zbp23detail.zip` (15,712,046 bytes), `…/zbp23totals.zip` (803,810 bytes). `cbp24co.zip` returns 404.[46]
- SUSB (Statistics of U.S. Businesses) exists as a separate Census program.[47] It is enterprise-size tabulations, again counts only `[unverified detail]`. Low priority.

### 1.11 Other keyless directories (brief)

- **USDA National Farmers Market Directory:** lists markets "that feature two or more farm vendors selling agricultural products directly to customers".[48] The per-query API needs a key ("please contact the USDA to apply for an access key").[49] The **bulk download does not**: the Data Sharing page calls `https://www.usdalocalfoodportal.com/api/download_by_directory?directory=farmersmarket` (also `csa`, `foodhub`, `onfarmmarket`, `agritourism`).[49] *(Measured:)* that call returned an 18.8 MB JSON array of 7,148 listings with `listing_id, update_time, listing_name, location_address` (one string), `location_x` (lon), `location_y` (lat), and payment/product flags. There were no phone/website columns, and some `update_time` values date from 2020.[49] Data.gov lists the licence as `https://creativecommons.org/licenses/by/4.0` (attribution required).[50] Niche, but trivial to add.
- **State child-care licensing lists (per state):**
  - Texas HHSC "CCL Daycare and Residential Operations Data" has 14,989 rows. Its licence is "Creative Commons 1.0 Universal (Public Domain Dedication)". It includes **`phone_number`, `website_address`, `email_address`**, `administrator_director_name`, `total_capacity`, `operation_status` and address.[51]
  - New York "Child Care Regulated Programs" has 16,736 rows with `phone_number`, `total_capacity`, `latitude`, `longitude`; the licence is not stated in metadata.[52]
  - Pattern: same Socrata adapter, one config per state. National coverage requires ~50 adapters, and some states publish only search UIs `[unverified per state]`.
- **Places of worship:** no federal key-free list remains after HIFLD (§1.7). Use IRS BMF (churches that applied; see §1.5 caveat) and **OpenStreetMap**. OSM data is under the Open Data Commons Open Database License (ODbL), which requires crediting OpenStreetMap; derived databases fall under share-alike.[53] Importing OSM POIs into a local DB the user doesn't redistribute is fine, but exports or shared lists must carry ODbL attribution. Geofabrik extract sizes could not be fetched (timeouts) `[unverified]`. OSM tag semantics (`amenity=place_of_worship`, `amenity=childcare`, `amenity=fire_station`, `leisure=sports_centre`) are from general knowledge `[unverified this session]`.
- **Youth sports / Little League / chambers of commerce:** no national public directory was found. The practical proxy is the IRS BMF + 990-N: NTEE N60–N69 (amateur sports, incl. N63 Baseball/Softball), O20/O40–O43 (youth clubs, scouting), S41 (chambers of commerce), S80–S82 (service clubs such as Lions and Rotary), and subsection 06 classification 3 ("Chamber of Commerce").[14]

---

## 2. Design

### 2.1 (a) Generic dataset-adapter contract

```ts
// src/datasets/types.ts (proposal)
export type OrgCategory =
  | 'school_public' | 'school_private' | 'school_district' | 'college'
  | 'childcare' | 'place_of_worship' | 'nonprofit' | 'civic_club' | 'youth_sports'
  | 'chamber_business_assoc' | 'government' | 'public_safety_fire' | 'public_safety_police'
  | 'healthcare_hospital' | 'healthcare_clinic' | 'healthcare_other'
  | 'farmers_market' | 'business' | 'other';

export interface NormalizedOrg {
  source: string;            // 'nces_ccd_school' | 'irs_eo_bmf' | 'usgs_structures' | 'csv:<importId>' ...
  sourceId: string;          // NCESSCH, EIN, NPI, UNITID, PERMANENT_IDENTIFIER, ...
  name: string;
  altNames?: string[];       // DBA / IALIAS / other_names
  category: OrgCategory;
  subcategory?: string;      // raw code label, e.g. 'NTEE:X21', 'LEVEL:High', 'FCODE:74026'
  street?: string; city?: string; state?: string; zip5?: string; countyFips?: string;
  lat?: number; lon?: number; geoPrecision?: 'rooftop'|'source'|'zip_centroid'|'none';
  phone?: string; website?: string; email?: string;
  contactName?: string; contactTitle?: string;   // IPEDS CHFNM, NPPES authorized official, 990-N officer
  status: 'open'|'closed'|'inactive'|'unknown';
  sizeHint?: number;         // enrollment / capacity / revenue band
  extra: Record<string, unknown>;  // raw fields worth keeping (JSON)
}

export interface DatasetAdapter {
  id: string; title: string; publisher: string; licence: string; attribution?: string;
  coverage: 'national' | 'state';
  /** Resolve concrete artefacts for a scope (e.g. per-state URLs, or the newest CCD file via its JSON API). */
  resolve(scope: { states?: string[] }): Promise<Artifact[]>;
  /** Stream rows out of a downloaded artefact (CSV / pipe / fixed-width / JSON / XLSX / REST pages). */
  parse(a: Artifact, file: string): AsyncIterable<Record<string, string>>;
  /** Pure function: raw row -> NormalizedOrg | null (null = filtered out, e.g. NPPES entity type 1). */
  normalize(row: Record<string, string>, a: Artifact): NormalizedOrg | null;
  /** Optional post-pass joins (EDGE lat/lon -> CCD, 990-N website -> BMF by EIN). */
  enrich?(db: Db, importRunId: number): Promise<void>;
}

export interface Artifact {
  url: string; kind: 'zip'|'csv'|'txt'|'json'|'xlsx'|'rest';
  innerPath?: RegExp;              // file to pick inside a ZIP
  expectedBytes?: number;          // from HEAD; abort if > user's cap
  sha256?: string;                 // pinned when known, else recorded after first download
  vintage?: string;                // '2025-26 prelim', '2026-09'
  headerless?: string[];           // e.g. EDGE TXT column order (assert length = 23)
  encoding?: 'utf8'|'latin1';
}
```

**Pipeline (one `import_run` row per execution):**
1. **Resolve.** Call `resolve()`. HEAD each URL and record `Content-Length`, `Last-Modified` and `ETag`. Skip if the values match the last successful run (cheap update check). Refuse anything above a configurable cap (default 500 MB) unless the user confirms.
2. **Download.** Stream to `~/.customer-finder/cache/<adapter>/<file>.part` with resume (HTTP `Range`). On completion, check bytes = expected, compute SHA-256 and compare with the pin if one exists, then atomically rename.
3. **Parse (streaming).** Read the ZIP entry as a stream, decode with `TextDecoder('latin1'|'utf-8')`, then pass it through a CSV or pipe parser. Do not load the whole file into memory. Strip a BOM from the first header (IPEDS). Assert the expected header or column count; fail loudly on schema drift.
4. **Normalize.** Apply the pure `normalize()`. Clean phones to E.164-ish digits and lowercase the host on websites. Treat a "website" containing `@` as email. Reject a "website" with spaces or no dot (the CCD address-in-website case).
5. **Upsert.** Write in 10k-row transactions with `INSERT … ON CONFLICT(source, source_id) DO UPDATE`. Rows from the source not seen in this run are marked `status='closed'` or `stale_since=run`, not deleted.
6. **Index.** Use an FTS5 external-content table on `name, alt_names, city, subcategory` and an R*Tree on lat/lon. *(Measured locally: `npm install better-sqlite3@13.0.3` on Node 22.22.3 used the prebuilt binary with no compiler; `CREATE VIRTUAL TABLE … USING fts5(…)` and `… USING rtree(…)` both worked; `sqlite_version()` = 3.53.4.)*
7. **Query.** `category IN (…)` AND (state/county/ZIP filter OR R*Tree bbox prefilter followed by exact haversine) AND optional `org_fts MATCH ?`.

```sql
CREATE TABLE org (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL,
  name TEXT NOT NULL, alt_names TEXT, category TEXT NOT NULL, subcategory TEXT,
  street TEXT, city TEXT, state TEXT, zip5 TEXT, county_fips TEXT,
  lat REAL, lon REAL, geo_precision TEXT,
  phone TEXT, website TEXT, email TEXT, contact_name TEXT, contact_title TEXT,
  status TEXT NOT NULL DEFAULT 'unknown', size_hint INTEGER, extra TEXT,   -- JSON
  import_run_id INTEGER NOT NULL, first_seen TEXT, last_seen TEXT, stale_since TEXT,
  UNIQUE (source, source_id)
);
CREATE INDEX org_area_cat ON org(state, category);
CREATE INDEX org_zip ON org(zip5);
CREATE VIRTUAL TABLE org_fts USING fts5(name, alt_names, city, subcategory,
  content='org', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE org_geo USING rtree(id, min_lat, max_lat, min_lon, max_lon);
CREATE TABLE import_run (id INTEGER PRIMARY KEY, adapter TEXT, url TEXT, bytes INTEGER,
  sha256 TEXT, last_modified TEXT, vintage TEXT, started TEXT, finished TEXT,
  rows_in INTEGER, rows_upserted INTEGER, rows_rejected INTEGER, error TEXT);
-- Cross-source identity (school in CCD + USGS Schools layer + BMF booster club are different orgs; same school in CCD and USGS is not):
CREATE TABLE org_link (a INTEGER, b INTEGER, method TEXT, score REAL, PRIMARY KEY (a, b));
```

**Radius queries without a geocoder:** sources without coordinates (BMF, NPPES, CMS hospitals, NY/CO registries) get `geo_precision='zip_centroid'` from a bundled ZIP→lat/lon table. The Census ZCTA Gazetteer is the usual public-domain source `[unverified this session]`. Users can upgrade to address geocoding later. Census also offers a batch geocoder, but its key/terms were not checked `[unverified]`.

### 2.2 (b) npm packages (no native compilers)

All versions are from `npm view` on 2026-10-06.[56] None of the recommended packages has an `install` script. better-sqlite3 is the only native dependency and is already in the stack.

| Need | Recommended | Version (published) | Licence | Deps | Notes |
|---|---|---|---|---|---|
| CSV / pipe streaming | **csv-parse** | 7.0.3 (2026-09-25) | MIT | 0 | Node stream and async-iterator API; `delimiter: '\|'` for IRS/EDGE; `relax_quotes`, `bom: true`.[56] |
| CSV alt. | papaparse | 5.7.0 (2026-08-24) | MIT | 0 | Good in the browser for the CSV-import preview (column-mapping UI).[56] |
| CSV alt. | fast-csv | 5.0.8 (2026-10-05) | MIT | 2 | OK; csv-parse preferred.[56] |
| ZIP streaming (random access) | **yauzl** | 3.4.0 (2026-06-07) | MIT | 1 (`pend`) | Reads the central directory, then streams one entry; best for picking `npidata_pfile_*.csv` out of a 1 GB ZIP.[56] |
| ZIP alt. | node-stream-zip | 1.16.0 (2026-07-22) | MIT | 0 | Zero-dep alternative.[56] |
| ZIP/inflate (pure JS) | fflate | 0.8.3 (2026-05-16) | MIT | 0 | Streaming `Unzip` for sources served without a seekable file; also useful in the browser.[56] |
| ZIP alt. | unzipper | 0.12.5 | MIT | 5 (incl. bluebird, fs-extra) | Heavier dependency tree; not preferred.[56] |
| XLSX read | **read-excel-file** | 9.3.10 (2026-08-10) | MIT | 4 | Actively maintained; enough for user-uploaded XLSX lists.[56] |
| XLSX alt. | exceljs | 4.4.0 (2023-10-19) | MIT | 9 | Stale (last publish 2023).[56] |
| XLSX — avoid npm build | xlsx (SheetJS) | npm: 0.18.5 (2022-03-24) | Apache-2.0 | 7 | SheetJS says "the registry is out of date. The latest version on that registry is 0.18.5"; current builds come from `cdn.sheetjs.com` (0.20.3).[54] "All versions of SheetJS CE through 0.19.2 are vulnerable to 'Prototype Pollution' when reading specially crafted files", so **do not use the npm `xlsx` package to read user files**.[55] |
| Large JSON arrays | stream-json | 3.7.0 (2026-09-19) | BSD-3-Clause | 1 | For the USDA 18.8 MB JSON and similar.[56] |
| Geo index (in-memory) | kdbush 4.1.0 / geokdbush 2.1.0 | 2026 | ISC | 0 / 1 | Optional. The SQLite R*Tree covers most needs.[56] |
| Shapefile | shapefile | 0.6.6 (2017-09-02) | BSD-3-Clause | 6 | Unmaintained. Avoid by using REST/TXT/CSV variants (EDGE ships TXT; USGS via REST).[56] |

Everything else (fetch with `Range`, SHA-256, `TextDecoder('latin1')`, `stream/promises.pipeline`) is built into Node 22.

### 2.3 (c) Category mapping → app organisation types

| App category | CCD / LEA | PSS | IPEDS | IRS BMF (NTEE / subsection / foundation) | USGS Structures (layer / FCODE) | NPPES (NUCC Grouping / code) | Other |
|---|---|---|---|---|---|---|---|
| `school_public` | CCD school, any `SCH_TYPE_TEXT`; sub = `LEVEL` (Elementary/Middle/High/PreK/Other) + `CHARTER_TEXT` | – | – | – (B2x orgs are support orgs → `nonprofit` sub "school support") | layer 23 Schools (FCODE 730xx) → used only to **link** to CCD/PSS, not as new orgs | – | – |
| `school_district` | LEA file; sub = `LEA_TYPE_TEXT` | – | – | – | – | – | – |
| `school_private` | – | all rows; sub = `RELIG`/`ORIENT`/`TYPOLOGY` label (codebook) | – | B20–B25 with FOUNDATION 10/11 → link candidates | – | – | – |
| `college` | – | – | all rows (`CYACTIVE=1`); sub = `SECTOR`/`ICLEVEL`/`CARNEGIE` | B40–B43 | layers 21, 22 (link) | – | – |
| `childcare` | – | – | – | P33 Child Day Care; B21 Preschool | – | – | state CCL lists (TX, NY …) |
| `place_of_worship` | – | – | – | NTEE X20–X99 (excluding X80–X84 media) OR FOUNDATION 10 (church) OR FILING_REQ_CD 06 OR subsection 03 + classification 7 | – | – | OSM `amenity=place_of_worship` `[unverified tag]` |
| `civic_club` | – | – | – | subsection 04 (civic league), 07 (social club), 08/10 (fraternal), 19 (veterans); NTEE S80–S82, Y40–Y42, W30 | – | – | 990-N supplies the website and officer |
| `youth_sports` | – | – | – | NTEE N60–N69, N40, N70; O20, O40–O43, O50 | – | – | – |
| `chamber_business_assoc` | – | – | – | subsection 06 (06/3 = Chamber of Commerce); NTEE S41 | – | – | – |
| `nonprofit` (catch-all) | – | – | – | everything else in subsection 03 by NTEE major letter (A arts, D animals, K food, L housing, P human services, T foundations …) | – | – | – |
| `government` | – | – | – | subsection 01 (government instrumentality) | layers 4 City/Town Halls (FCODE 83006 observed), 5 Courthouses, 3 Post Offices, 19 Prisons | – | – |
| `public_safety_fire` | – | – | – | NTEE M24 (Fire Prevention), M23 (Search & Rescue) → volunteer fire company orgs | layer 16 Fire/EMS (FCODE 74026 observed), 15 Ambulance | NUCC "Emergency Medical Service Providers" / "Transportation Services" (ambulance) | – |
| `public_safety_police` | – | – | – | – | layer 18 Police Stations | – | – |
| `healthcare_hospital` | – | – | – | NTEE E20–E24 | layer 14 Hospitals (FCODE 80012 observed) | Grouping "Hospitals", "Hospital Units" | CMS Hospital General Info (`Hospital Type`) |
| `healthcare_clinic` | – | – | – | NTEE E30–E32 | – | "Ambulatory Health Care Facilities", "Group" (multi-specialty) | – |
| `healthcare_other` | – | – | – | E/F/G/H majors | – | "Nursing & Custodial Care Facilities", "Residential Treatment Facilities", "Agencies", "Laboratories", "Suppliers", "Pharmacy Service Providers", "Dental Providers" … (type 2 only) | – |
| `farmers_market` | – | – | – | NTEE K (some) | – | – | USDA directory |
| `business` | – | – | – | – | – | – | TX sales-tax permits (map `outlet_naics_code` 2-digit sector → sub), CO/NY registries |

Sources for the codes used above: NCES fields[3][4][7]; IPEDS fields[12]; IRS subsection, foundation, filing-requirement and NTEE codes[14]; USGS layers[26]; NUCC groupings *(measured from the NUCC CSV: 29 Grouping values such as "Hospitals", "Ambulatory Health Care Facilities", "Nursing & Custodial Care Facilities", "Agencies", "Laboratories")*[33]. Mapping rule: assign one primary `category` per row and keep the raw code in `subcategory` so users can drill down ("NTEE:N63 Baseball, Softball").

### 2.4 (d) Disk-size estimates

**Measured density.** CCD, PSS, IPEDS and IRS-DE rows were loaded into the proposed schema (FTS5 external content + R*Tree + two B-tree indexes, VACUUMed). The cost was **~465 bytes/row for CCD, ~365 for PSS, ~390 for IPEDS, ~300 for BMF** (141,055 rows → 61.2 MB) *(measured)*. The planning figure is **~400 B/row**, or **~600 B/row for NPPES orgs** because of more fields and alt names `[estimate]`.

| Scope | Content | Rows | DB size |
|---|---|---|---|
| **Single mid-size state (Ohio)** | CCD 3,592 + LEA 1,152 + PSS 1,006 + IPEDS 270 *(measured counts)* + USGS structures 9,635 *(live count)* + BMF ≈ 75k (eo_oh 13.4 MB ÷ ~179 B/row) `[estimate]` | ≈ 91k | **≈ 35 MB** |
| …plus NPPES type-2 orgs for the state | `[estimate 50–100k]` | +50–100k | **+30–60 MB** |
| …plus 990-N enrichment | columns on existing BMF rows | – | +5–10 MB `[estimate]` |
| **National, education + structures** | CCD 102k + LEA 19.7k + PSS 22.5k + IPEDS 6k + USGS 259k (layers above, excluding cemeteries) | ≈ 409k | **≈ 165 MB** |
| **National, + IRS BMF** | ≈ 1.9M BMF rows `[estimate]` | ≈ 2.3M | **≈ 750 MB** |
| **National, + NPPES type-2** | ≈ 1.5–2.5M org NPIs `[unverified]` | ≈ 4–5M | **≈ 1.7–2.3 GB** |

Download/cache footprint (delete after import by default): one state ≈ 30–60 MB of downloads (CCD 12.7 + LEA 2.8 + EDGE 30.4 + PSS 4.0 + IPEDS 1.0 + one BMF state file + REST pages). The national NPPES monthly ZIP alone is 1.16 GB,[29] so v1 uses the NPI API per area instead.

### 2.5 (e) CSV import for user lists

1. **Upload/parse:** accept CSV, TSV, TXT (sniff the delimiter from the first 64 KB) and XLSX (read-excel-file, first sheet or a sheet picker). Detect encoding: try UTF-8 and fall back to Windows-1252/latin1 if there are invalid sequences. Strip a BOM. Hard limit 50 MB / 500k rows in v1.
2. **Column-mapping UI:** show the first 20 rows. For each target field (`name`\*, `street`, `city`, `state`, `zip`, `phone`, `website`, `email`, `category`, `contact_name`, `contact_title`, `notes`, `external_id`), suggest a source column using header synonyms (`org`, `organization`, `company`, `account name` → name; `url`, `web`, `homepage` → website; `zip`, `postal`, `postcode` → zip) and value sniffing (regex for email/URL/phone/ZIP). The user confirms, can map "ignore", and can save the mapping as a named template keyed by header fingerprint (sorted lower-cased headers hash), so the same export from a CRM maps automatically next time. Unmapped columns go into `extra` JSON.
3. **Category:** use either a mapped column (with a value→category mapping step for distinct values) or one fixed category for the whole file.
4. **Normalise:** same normaliser as dataset adapters (phone digits, website host, email lowercase, ZIP5, state abbreviation from full name).
5. **Dedupe:**
   - Within the file: exact key `lower(name)+zip5`.
   - Against the DB, in priority order: (a) exact `website` host match; (b) exact phone match; (c) normalised-name (strip "inc", "the", punctuation, common suffixes) + ZIP5 match; (d) fuzzy (trigram/Jaro-Winkler ≥ 0.92 on name) within 0.5 mi when both have coordinates.
   - Show matches in a review table with Merge / Keep separate / Skip. Never auto-overwrite curated user fields with dataset values.
6. **Provenance:** every imported row gets `source='csv:<importId>'`, `source_id=<external_id or row number>`. An `import_run` row stores the file name, SHA-256, mapping template, row counts and timestamp. Merges write `org_link(a,b,method='csv_merge',score)` rather than collapsing rows, so an import can be **undone** (delete by `import_run_id`) and the UI can show "from: your list 'Q3 leads.csv' + IRS BMF". Field-level provenance (`field_source` JSON: `{website: 'csv:12', phone: 'nces_ccd_school'}`) lets the UI explain where each contact detail came from.
7. **Export:** CSV with a provenance column. If any OSM-derived rows are included, append the ODbL attribution line.[53]

---

## 3. Recommendations — v1 vs later (ranked)

**v1 (ship first; all keyless, small, stable, public domain or permissive):**
1. **NCES CCD school + LEA directory + EDGE public-school geocodes.** About 46 MB of downloads give 122k orgs nationally with phone (100%), website (69–88%) and lat/lon via join. Discover the newest file via the CCD JSON listing endpoint.[2][3][4][9]
2. **IPEDS HD.** 1 MB; colleges with website, phone, chief executive name and lat/lon.[12]
3. **NCES PSS 2023-24.** 4 MB; private schools with phone, enrollment and lat/lon (no website, so the app's site-finder fills that in).[7]
4. **IRS EO BMF per-state CSV + Form 990-N enrichment.** This is the backbone for nonprofits, churches (partial), civic clubs, youth sports and chambers. 990-N adds website and officer for small orgs. Geocode to ZIP centroid in v1.[13][14][18]
5. **USGS National Map Structures REST.** Fire/EMS, police, city halls, courthouses, hospitals, post offices with lat/lon. It replaces HIFLD Open, which is gone.[22][26]
6. **CMS NPI Registry API (type 2 only), queried per ZIP × taxonomy, plus CMS Hospital General Information CSV.** No 1 GB download.[31][34]
7. **User CSV/XLSX import** with mapping templates, dedupe and undoable provenance (§2.5).

**v1.5 / later:**
8. Generic **Socrata adapter** with configs for TX Sales Tax Permit Holders (NAICS), TX/NY child-care licensing, CO and NY business registries.[37][38][40][51][52]
9. CCD **membership** join for enrollment (213 MB ZIP, stream and aggregate per school).[5]
10. NPPES **monthly file** streaming filter (type 2, selected states) for users who want all healthcare orgs offline.[29]
11. **USDA farmers markets** bulk JSON (CC BY 4.0 attribution).[49][50]
12. **OSM** POIs for places of worship and childcare gaps (ODbL attribution/share-alike for exports).[53]
13. Census **CBP/ZBP** CSVs for "market size in this county" hints (no names).[45][46]
14. IRS **Form 990 XML** enrichment for larger nonprofits (multi-hundred-MB monthly ZIPs; index-driven partial fetch).[21]

**Dropped:**
- **HIFLD Open:** decommissioned; HIFLD Secure needs a DHS account and DUA; the DataLumos archive is bot-walled and frozen at mid-2025 (child care layer is 2021-22).[22][23][24][25]
- **IRS Pub 78:** a subset of BMF fields.[19]
- **Census API:** now key-only, and the CSVs cover the need.[44]
- **CA and TX SOS bulk:** paid or order-based.[41][42]
- **WA data.wa.gov corporations:** a link only.[43]
- **NSD GeoPackages:** multi-GB because of building footprints; use REST instead.[27]

## Sources

[1] https://nces.ed.gov/ccd/files.asp — NCES CCD Data Files
[2] https://nces.ed.gov/ccd/datatables/api/File/0/0/40/0/0/0 — NCES CCD file-listing API, SY 2025-26 (JSON behind files.asp)
[3] https://nces.ed.gov/ccd/data/zip/ccd_sch_029_2526_w_0a_050626.zip — CCD Public School Directory SY 2025-26 (preliminary) ZIP
[4] https://nces.ed.gov/ccd/data/zip/ccd_lea_029_2526_w_0a_050626.zip — CCD LEA Directory SY 2025-26 (preliminary) ZIP
[5] https://nces.ed.gov/ccd/Data/zip/ccd_sch_052_2425_l_1a_073025.zip — CCD School Membership SY 2024-25 ZIP
[6] https://nces.ed.gov/surveys/pss/pssdata.asp — NCES PSS Data and Documentation
[7] https://nces.ed.gov/surveys/pss/zip/pss2324_pu_csv.zip — PSS 2023-24 public-use CSV ZIP
[8] https://nces.ed.gov/programs/edge/geographic/schoollocations — NCES EDGE School Geocodes & Geoassignments
[9] https://nces.ed.gov/programs/edge/data/EDGE_GEOCODE_PUBLICSCH_2425.zip — EDGE Public School Geocodes 2024-25 ZIP
[10] https://catalog.data.gov/dataset/public-school-locations-2024-25 — Data.gov: Public School Locations 2024-25
[11] https://nces.ed.gov/ipeds/datacenter/DataFiles.aspx?year=2025&surveyNumber=-1 — IPEDS Data Center complete data files 2025
[12] https://nces.ed.gov/ipeds/complete-data-files/HD2025.zip — IPEDS HD2025 directory file ZIP
[13] https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf — IRS EO BMF Extract page
[14] https://www.irs.gov/pub/irs-soi/eo-info.pdf — IRS EO BMF information sheet (eo-info.pdf)
[15] https://www.irs.gov/pub/irs-soi/eo_de.csv — IRS EO BMF Delaware CSV (sample)
[16] https://www.irs.gov/pub/irs-soi/eo3.csv — IRS EO BMF Region 3 CSV
[17] https://www.irs.gov/charities-non-profits/tax-exempt-organization-search-bulk-data-downloads — IRS TEOS bulk data downloads
[18] https://www.irs.gov/pub/irs-tege/990n-data-dictionary.pdf — IRS Form 990-N data dictionary
[19] https://www.irs.gov/pub/irs-tege/pub-78-data-dictionary.pdf — IRS Pub 78 data dictionary
[20] https://apps.irs.gov/pub/epostcard/data-download-epostcard.zip — IRS 990-N bulk ZIP
[21] https://www.irs.gov/charities-non-profits/form-990-series-downloads — IRS Form 990 series downloads (XML)
[22] https://www.fgdc.gov/organization/working-groups-subcommittees/hifld/index_html — FGDC HIFLD Subcommittee page
[23] https://www.dhs.gov/gmo/hifld — DHS GMO HIFLD program page
[24] https://www.datarescueproject.org/hifld-data-saved — Data Rescue Project: HIFLD Open archived in DataLumos
[25] https://www.icpsr.umich.edu/sites/search/studies?start=0&rows=50&sort=score+desc&q=HIFLD+OPEN+Child+Care+Centers — ICPSR search: HIFLD OPEN Child Care Centers
[26] https://carto.nationalmap.gov/arcgis/rest/services/structures/MapServer — USGS TNM Structures MapServer (REST)
[27] https://tnmaccess.nationalmap.gov/api/v1/products?datasets=National%20Structures%20Dataset%20%28NSD%29&prodFormats=GeoPackage&max=100 — USGS TNM Access API: NSD GeoPackage products
[28] https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits — USGS Copyrights and Credits
[29] https://download.cms.gov/nppes/NPI_Files.html — CMS NPPES NPI Files
[30] https://download.cms.gov/nppes/NPPES_Data_Dissemination_092826_100426_Weekly_V2.zip — NPPES weekly V2 ZIP (contains Readme v.2 + CodeValues PDFs)
[31] https://npiregistry.cms.hhs.gov/api-page — NPPES NPI Registry API page
[32] https://npiregistry.cms.hhs.gov/api/?version=2.1&enumeration_type=NPI-2&postal_code=05401&limit=2 — NPI Registry API live sample query
[33] https://www.nucc.org/index.php/code-sets-mainmenu-41/provider-taxonomy-mainmenu-40/csv-mainmenu-57 — NUCC Health Care Provider Taxonomy CSV
[34] https://data.cms.gov/provider-data/dataset/xubh-q36u — CMS Hospital General Information
[35] https://dos.fl.gov/sunbiz/other-services/data-downloads — Florida Sunbiz Data Downloads
[36] https://dos.fl.gov/sunbiz/other-services/data-downloads/quarterly-data — Florida Sunbiz Quarterly Data
[37] https://data.ny.gov/d/n9v6-gdp6 — NY Active Corporations: Beginning 1800
[38] https://data.colorado.gov/d/4ykn-tg5h — Business Entities in Colorado
[39] https://data.texas.gov/d/9cir-efmm — Texas Active Franchise Taxpayers
[40] https://data.texas.gov/d/jrea-zgmq — Texas Active Sales Tax Permit Holders
[41] https://www.sos.ca.gov/administration/public-records-act-requests/business-entity-records — California SOS Business Entity Records
[42] https://www.sos.state.tx.us/corp/sosda/index.shtml — Texas SOS SOSDirect
[43] https://data.wa.gov/d/f9jk-mm39 — Corporations Search (Washington state) on data.wa.gov
[44] https://census.gov/data/developers/data-sets/cbp-zbp/cbp-api.html — Census CBP/ZBP APIs
[45] https://www.census.gov/programs-surveys/cbp/data/datasets.html — Census CBP Datasets
[46] https://www2.census.gov/programs-surveys/cbp/datasets/2023/cbp23co.zip — CBP 2023 county file ZIP
[47] https://www.census.gov/programs-surveys/susb.html — Census SUSB
[48] https://www.ams.usda.gov/local-food-directories/farmersmarkets — USDA AMS National Farmers Market Directory
[49] https://www.usdalocalfoodportal.com/fe/datasharing — USDA Local Food Directories Data Sharing
[50] https://catalog.data.gov/dataset/national-farmers-market-directory — Data.gov: National Farmers Market Directory
[51] https://data.texas.gov/d/bc5r-88dy — Texas HHSC CCL Daycare and Residential Operations Data
[52] https://data.ny.gov/d/cb42-qumz — NY Child Care Regulated Programs
[53] https://www.openstreetmap.org/copyright — OpenStreetMap copyright and licence
[54] https://docs.sheetjs.com/docs/getting-started/installation/nodejs — SheetJS NodeJS installation
[55] https://cdn.sheetjs.com/advisories/CVE-2023-30533 — SheetJS advisory CVE-2023-30533
[56] https://registry.npmjs.org — npm registry (npm view, 2026-10-06)
