-- customer-finder schema, migration 0001 (PRAGMA user_version 0 -> 1). Amended in place by A01 (pre-release:
-- no database with user_version 1 exists yet, so A01 extends 0001 instead of adding 0002).
-- Executed by the migration runner inside BEGIN IMMEDIATE ... COMMIT; the runner sets
-- PRAGMA user_version = 1 as the last statement INSIDE the same transaction.
-- Per-connection PRAGMAs (set by the store on every open, not here): foreign_keys=ON,
-- journal_mode=WAL, busy_timeout=5000, synchronous=NORMAL.
-- Timestamps: ISO-8601 UTC with milliseconds and 'Z'. URL CHECKs use GLOB (case-sensitive) so
-- 'HTTP://x' is rejected by the database as well as normalised by the application (port-H9).
-- Requires SQLite with FTS5 and R*Tree (T-DB-07).

CREATE TABLE org_types (                         -- [AUD:G] user-extensible organisation types (D025; expanded by A01/D038)
  id TEXT PRIMARY KEY
     CHECK (length(id) BETWEEN 1 AND 40 AND id GLOB '[a-z]*' AND id NOT GLOB '*[^a-z0-9_]*'),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 60),
  plural_label TEXT NOT NULL CHECK (length(trim(plural_label)) BETWEEN 1 AND 60),
  description TEXT CHECK (description IS NULL OR length(description) <= 300),
  coverage_note TEXT CHECK (coverage_note IS NULL OR length(coverage_note) <= 300),   -- [A01] gap message shown in plans
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0,1)),
  origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('seed','user','suggested')),  -- [A01] 'suggested' = approved AI suggestion
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((builtin = 1) = (origin = 'seed')));
CREATE TRIGGER org_types_keep_other BEFORE DELETE ON org_types WHEN OLD.id = 'other'
BEGIN SELECT RAISE(ABORT, 'org type "other" is required'); END;

CREATE TABLE query_templates (                   -- [AUD:G] web-search query templates are data (D025)
  id INTEGER PRIMARY KEY,
  org_type_id TEXT NOT NULL REFERENCES org_types(id) ON DELETE CASCADE,
  template TEXT NOT NULL CHECK (length(trim(template)) BETWEEN 1 AND 200),
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  UNIQUE (org_type_id, template));

CREATE TABLE sources (                           -- [A01] registry of discovery sources (D039); seeded rows only
  id TEXT PRIMARY KEY CHECK (id GLOB '[a-z]*' AND id NOT GLOB '*[^a-z0-9_]*'),
  kind TEXT NOT NULL CHECK (kind IN ('web_search','ai_knowledge','osm_offline','osm_online','dataset','registry_api','user_list')),
  title TEXT NOT NULL, publisher TEXT NOT NULL,
  licence TEXT NOT NULL,
  attribution_text TEXT,
  attribution_url TEXT CHECK (attribution_url IS NULL OR attribution_url GLOB 'https://?*'),
  network TEXT NOT NULL CHECK (network IN ('none','configured_endpoint','fixed_host')),   -- egress class (spec-R120)
  opt_in INTEGER NOT NULL DEFAULT 0 CHECK (opt_in IN (0,1)),     -- needs an explicit, disclosed user opt-in
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  precedence INTEGER NOT NULL DEFAULT 50,        -- field precedence when records merge (lower wins)
  sort_order INTEGER NOT NULL DEFAULT 0,
  CHECK (opt_in = (kind IN ('osm_online','registry_api'))));   -- every online key-free source is opt-in (spec-R226, R246)
CREATE TRIGGER sources_builtin BEFORE DELETE ON sources
BEGIN SELECT RAISE(ABORT, 'sources are built in - disable instead'); END;

CREATE TABLE type_source_mappings (              -- [A01] one organisation type drives every structured source (D038)
  id INTEGER PRIMARY KEY,
  org_type_id TEXT NOT NULL REFERENCES org_types(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id),
  selector_json TEXT NOT NULL CHECK (json_valid(selector_json) AND json_type(selector_json) = 'object'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0,1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (org_type_id, source_id, selector_json));
CREATE INDEX type_source_mappings_source ON type_source_mappings(source_id, enabled);
CREATE TRIGGER mappings_structured_only_ins BEFORE INSERT ON type_source_mappings
WHEN (SELECT kind FROM sources WHERE id = NEW.source_id) IN ('web_search','ai_knowledge','user_list')
BEGIN SELECT RAISE(ABORT, 'this source takes no selectors (web templates live in query_templates)'); END;
CREATE TRIGGER mappings_structured_only_upd BEFORE UPDATE OF source_id ON type_source_mappings
WHEN (SELECT kind FROM sources WHERE id = NEW.source_id) IN ('web_search','ai_knowledge','user_list')
BEGIN SELECT RAISE(ABORT, 'this source takes no selectors (web templates live in query_templates)'); END;

CREATE TABLE import_runs (                       -- [A01] one row per dataset/extract import, online-source fetch or CSV import
  id INTEGER PRIMARY KEY,
  operation_id TEXT,
  source_id TEXT NOT NULL REFERENCES sources(id),
  kind TEXT NOT NULL CHECK (kind IN ('download','rest','online_query','csv')),
  scope_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(scope_json)),   -- {"states":["KS"]} | {"region":"kansas"} | {"area":{...}}
  request_hash TEXT,                              -- online_query cache key: sha256(endpoint + canonical query)
  url TEXT CHECK (url IS NULL OR url GLOB 'https://?*' OR url GLOB 'http://?*'),
  file_name TEXT,
  bytes INTEGER CHECK (bytes IS NULL OR bytes >= 0),
  sha256 TEXT CHECK (sha256 IS NULL OR (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')),
  etag TEXT, last_modified TEXT,
  vintage TEXT,                                   -- publisher edition: '2025-26 preliminary', '2026-09', '2026-10-04T20:20:21Z'
  data_timestamp TEXT,                            -- e.g. Overpass timestamp_osm_base
  mapping_json TEXT CHECK (mapping_json IS NULL OR json_valid(mapping_json)),   -- CSV column mapping used
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','cancelled')),
  error_kind TEXT, error_message TEXT,           -- redacted
  rows_in INTEGER NOT NULL DEFAULT 0 CHECK (rows_in >= 0),
  rows_upserted INTEGER NOT NULL DEFAULT 0 CHECK (rows_upserted >= 0),
  rows_rejected INTEGER NOT NULL DEFAULT 0 CHECK (rows_rejected >= 0),
  rows_stale INTEGER NOT NULL DEFAULT 0 CHECK (rows_stale >= 0),
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT,
  expires_at TEXT,                                -- online_query cache expiry
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0,1)),   -- online_query: response capped (e.g. NPI 1 200-row tile); repeated on cache hits
  CHECK ((status = 'running') = (finished_at IS NULL)),
  CHECK (status <> 'succeeded' OR kind IN ('online_query','csv') OR vintage IS NOT NULL),   -- vintage per record (D039)
  CHECK (kind <> 'csv' OR (file_name IS NOT NULL AND sha256 IS NOT NULL AND mapping_json IS NOT NULL AND url IS NULL)),
  CHECK (kind <> 'online_query' OR (request_hash IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK (kind = 'csv' OR url IS NOT NULL));
CREATE INDEX import_runs_source ON import_runs(source_id, started_at DESC, id DESC);
CREATE INDEX import_runs_cache ON import_runs(source_id, request_hash, expires_at) WHERE kind = 'online_query';

CREATE TABLE source_records (                    -- [A01] normalised records; never modified by crawling or LLM steps (spec-R254)
  id INTEGER PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  source_key TEXT NOT NULL CHECK (length(source_key) BETWEEN 1 AND 100),   -- NCESSCH | EIN | 'way/759911119' | NPI | csv 'csv:<run>:row:<n>'
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,   -- latest run that saw the row (csv: its own run, never re-pointed)
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  alt_names TEXT,
  street TEXT, city TEXT,
  state TEXT CHECK (state IS NULL OR (length(state) = 2 AND state NOT GLOB '*[^A-Z]*')),
  postcode TEXT, county_fips TEXT,
  lat REAL CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
  lon REAL CHECK (lon IS NULL OR lon BETWEEN -180 AND 180),
  geo_precision TEXT NOT NULL DEFAULT 'none' CHECK (geo_precision IN ('source','none')),
  phone TEXT,
  website TEXT CHECK (website IS NULL OR website GLOB 'http://?*' OR website GLOB 'https://?*'),
  email TEXT, contact_name TEXT, contact_title TEXT,
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('open','closed','inactive','unknown')),
  verify_flag INTEGER NOT NULL DEFAULT 0 CHECK (verify_flag IN (0,1)),   -- e.g. GNIS-only OSM object (2009 import)
  chain_flag INTEGER NOT NULL DEFAULT 0 CHECK (chain_flag IN (0,1)),     -- e.g. brand:wikidata present
  codes_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(codes_json) AND json_type(codes_json) = 'object'),  -- raw codes / OSM tags
  codes_text TEXT NOT NULL DEFAULT '',            -- searchable code labels, e.g. 'ntee X21 level High'
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json)),
  first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  stale_since TEXT,                               -- set when a later import of the same scope no longer contains the row
  CHECK ((lat IS NULL) = (lon IS NULL)),
  CHECK ((geo_precision = 'none') = (lat IS NULL)),
  CHECK (source_id <> 'csv_import' OR source_key GLOB ('csv:' || import_run_id || ':row:[1-9]*')),   -- keys unique per import (review F03)
  UNIQUE (source_id, source_key));
CREATE INDEX source_records_area ON source_records(state, city);
CREATE INDEX source_records_run ON source_records(import_run_id);
CREATE VIRTUAL TABLE source_records_fts USING fts5(name, alt_names, city, codes_text,
  content='source_records', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER source_records_fts_ai AFTER INSERT ON source_records BEGIN
  INSERT INTO source_records_fts(rowid, name, alt_names, city, codes_text)
  VALUES (NEW.id, NEW.name, NEW.alt_names, NEW.city, NEW.codes_text); END;
CREATE TRIGGER source_records_fts_ad AFTER DELETE ON source_records BEGIN
  INSERT INTO source_records_fts(source_records_fts, rowid, name, alt_names, city, codes_text)
  VALUES ('delete', OLD.id, OLD.name, OLD.alt_names, OLD.city, OLD.codes_text); END;
CREATE TRIGGER source_records_fts_au AFTER UPDATE ON source_records BEGIN
  INSERT INTO source_records_fts(source_records_fts, rowid, name, alt_names, city, codes_text)
  VALUES ('delete', OLD.id, OLD.name, OLD.alt_names, OLD.city, OLD.codes_text);
  INSERT INTO source_records_fts(rowid, name, alt_names, city, codes_text)
  VALUES (NEW.id, NEW.name, NEW.alt_names, NEW.city, NEW.codes_text); END;
CREATE VIRTUAL TABLE source_records_geo USING rtree(id, min_lat, max_lat, min_lon, max_lon);   -- 32-bit floats: prefilter only
CREATE TRIGGER source_records_geo_ai AFTER INSERT ON source_records WHEN NEW.lat IS NOT NULL BEGIN
  INSERT INTO source_records_geo VALUES (NEW.id, NEW.lat, NEW.lat, NEW.lon, NEW.lon); END;
CREATE TRIGGER source_records_geo_au AFTER UPDATE OF lat, lon ON source_records BEGIN
  DELETE FROM source_records_geo WHERE id = OLD.id;
  INSERT INTO source_records_geo SELECT NEW.id, NEW.lat, NEW.lat, NEW.lon, NEW.lon WHERE NEW.lat IS NOT NULL; END;
CREATE TRIGGER source_records_geo_ad AFTER DELETE ON source_records BEGIN
  DELETE FROM source_records_geo WHERE id = OLD.id; END;

CREATE TABLE import_run_records (                -- [A01 review F08] exact record set an online_query run returned; cache hits are served from it
  import_run_id INTEGER NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,
  record_id INTEGER NOT NULL REFERENCES source_records(id) ON DELETE CASCADE,
  PRIMARY KEY (import_run_id, record_id)) WITHOUT ROWID;
CREATE INDEX import_run_records_record ON import_run_records(record_id);
CREATE TRIGGER import_run_records_online_only BEFORE INSERT ON import_run_records
WHEN (SELECT kind FROM import_runs WHERE id = NEW.import_run_id) IS NOT 'online_query'
  OR (SELECT source_id FROM import_runs WHERE id = NEW.import_run_id) IS NOT (SELECT source_id FROM source_records WHERE id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'run membership is recorded only for online_query runs of the record''s own source'); END;

CREATE TABLE source_record_types (               -- [A01] materialised classification (spec-R214); rebuilt per source on mapping change
  record_id INTEGER NOT NULL REFERENCES source_records(id) ON DELETE CASCADE,
  org_type_id TEXT NOT NULL REFERENCES org_types(id) ON DELETE CASCADE,
  via TEXT NOT NULL CHECK (via IN ('mapping','import')),   -- 'import' = type fixed by a CSV import
  PRIMARY KEY (record_id, org_type_id)) WITHOUT ROWID;
CREATE INDEX source_record_types_type ON source_record_types(org_type_id, record_id);

CREATE TABLE csv_mappings (                      -- [A01] saved CSV column mappings, auto-applied by header fingerprint
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
  header_fingerprint TEXT NOT NULL UNIQUE CHECK (length(header_fingerprint) = 64 AND header_fingerprint NOT GLOB '*[^0-9a-f]*'),
  mapping_json TEXT NOT NULL CHECK (json_valid(mapping_json) AND json_type(mapping_json) = 'object'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));

CREATE TABLE search_runs (
  id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  location_input TEXT NOT NULL CHECK (length(trim(location_input)) > 0),   -- what the user typed
  location_query TEXT NOT NULL CHECK (length(trim(location_query)) > 0),   -- what was put in the queries / area label
  location_resolved_json TEXT CHECK (location_resolved_json IS NULL OR json_valid(location_resolved_json)), -- [LOC:1]
  types_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(types_json)),
  mode TEXT NOT NULL CHECK (mode IN ('web','ai_knowledge','sources')),       -- [A01] 'sources' = key-free sources (default)
  sources_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sources_json)),  -- [A01] source ids queried
  search_provider TEXT CHECK (search_provider IN ('serper','serpapi','google_cse')),   -- sources mode: set only if enrichment searched
  llm_provider TEXT, llm_model TEXT,
  prompt_version TEXT,                            -- NULL only in sources mode (no LLM call, spec-R207)
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','empty','failed','cancelled')),
  error_kind TEXT, error_message TEXT,           -- redacted
  planned_queries INTEGER NOT NULL DEFAULT 0 CHECK (planned_queries >= 0),
  suggested_count INTEGER NOT NULL DEFAULT 0 CHECK (suggested_count >= 0),
  inserted_count  INTEGER NOT NULL DEFAULT 0 CHECK (inserted_count >= 0),
  duplicate_count INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  rejected_count  INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  skipped_trashed_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_trashed_count >= 0),
  more_available_count INTEGER NOT NULL DEFAULT 0 CHECK (more_available_count >= 0),   -- [A01] above sources.maxProspectsPerRun
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT,
  CHECK (CASE mode WHEN 'web' THEN search_provider IS NOT NULL
                   WHEN 'ai_knowledge' THEN search_provider IS NULL ELSE 1 END),
  CHECK (mode = 'sources' OR prompt_version IS NOT NULL),
  CHECK (mode <> 'sources' OR json_array_length(sources_json) > 0),
  CHECK ((status = 'running') = (finished_at IS NULL)));
CREATE INDEX search_runs_started ON search_runs(started_at DESC, id DESC);

CREATE TABLE prospects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  type TEXT NOT NULL DEFAULT 'other' REFERENCES org_types(id),
  location TEXT, description TEXT, event_name TEXT,
  event_date TEXT CHECK (event_date IS NULL OR
     (event_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(event_date) = event_date)),
  event_date_text TEXT,
  website TEXT CHECK (website IS NULL OR website GLOB 'http://?*' OR website GLOB 'https://?*'),
  calendar_feed_url TEXT CHECK (calendar_feed_url IS NULL OR calendar_feed_url GLOB 'http://?*' OR calendar_feed_url GLOB 'https://?*'),
  main_email TEXT, main_phone TEXT, address TEXT, -- organisation-level details (contact@2 "general" or a source record)
  provenance TEXT NOT NULL CHECK (provenance IN ('web_search','ai_knowledge','manual','osm','dataset','user_list')),  -- [A01] +3
  field_sources_json TEXT NOT NULL DEFAULT '{}'   -- [A01] {"website":"osm_extract","main_phone":"nces_ccd",...} (spec-R204)
     CHECK (json_valid(field_sources_json) AND json_type(field_sources_json) = 'object'),
  search_run_id INTEGER REFERENCES search_runs(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','researching','contacted','qualified','converted','lost')),
  notes TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,               -- 'host:<registrable-ish host>' | 'name:<norm name>|<norm location>'
  deleted_at TEXT,                               -- trash (SM2)
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE INDEX prospects_list ON prospects(deleted_at, status, type, created_at DESC, id DESC);
CREATE INDEX prospects_run  ON prospects(search_run_id);
CREATE INDEX prospects_type ON prospects(type);

CREATE TABLE prospect_records (                  -- [A01] attribution layer: the source records behind a prospect
  prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  record_id INTEGER NOT NULL REFERENCES source_records(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'primary' CHECK (role IN ('primary','merged')),
  linked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (prospect_id, record_id)) WITHOUT ROWID;
CREATE UNIQUE INDEX prospect_records_one_primary ON prospect_records(prospect_id) WHERE role = 'primary';
CREATE INDEX prospect_records_record ON prospect_records(record_id);

CREATE TABLE prospect_sources (                  -- web-search evidence (search results) behind a prospect
  id INTEGER PRIMARY KEY,
  prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  search_run_id INTEGER REFERENCES search_runs(id) ON DELETE SET NULL,
  url TEXT NOT NULL CHECK (url GLOB 'http://?*' OR url GLOB 'https://?*'),
  title TEXT, snippet TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('organic','local','events','news','page')),
  provider TEXT NOT NULL,
  retrieved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (prospect_id, url));

CREATE TABLE contacts (
  id INTEGER PRIMARY KEY,
  prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  title TEXT, email TEXT, phone TEXT,
  provenance TEXT NOT NULL CHECK (provenance IN ('website','search','ai_guess','manual','dataset')),   -- [A01] +dataset
  source_url TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  notes TEXT,
  dedupe_key TEXT NOT NULL,                      -- 'email:<lower>' | 'name:<norm name>|<norm title>'
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (prospect_id, dedupe_key));
CREATE UNIQUE INDEX contacts_one_primary ON contacts(prospect_id) WHERE is_primary = 1;

CREATE TABLE outreach (                          -- [OQ3-c] drafts + hand-off + manual status (D027)
  id INTEGER PRIMARY KEY,
  prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  recipient_name TEXT, recipient_email TEXT,     -- snapshot kept when the contact is deleted
  channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
  subject TEXT, body TEXT,
  status TEXT NOT NULL DEFAULT 'drafted' CHECK (status IN ('drafted','sent','replied','bounced')),
  origin TEXT NOT NULL CHECK (origin IN ('llm','manual')),
  prompt_version TEXT, sent_at TEXT, notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (status = 'drafted' OR sent_at IS NOT NULL),
  CHECK (length(trim(coalesce(subject,''))) > 0 OR length(trim(coalesce(body,''))) > 0),
  CHECK (origin = 'manual' OR prompt_version IS NOT NULL));
CREATE INDEX outreach_prospect ON outreach(prospect_id, created_at DESC, id DESC);
CREATE INDEX outreach_contact ON outreach(contact_id);

CREATE TABLE api_usage (                         -- egress ledger (R-SEM-07); written per call, outside batch transactions
  id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL,
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('discover','enrich','find_contacts','draft','test_search','test_llm','geocode',
                                                         'dataset_import','source_query','suggest_types')),   -- [A01] +3
  service TEXT NOT NULL CHECK (service IN ('search','fetch','llm','geocode','overpass','download','registry')),  -- [A01] +3
  provider TEXT NOT NULL,                        -- provider id, or endpoint host for overpass/download/registry
  outcome TEXT NOT NULL CHECK (outcome IN ('ok','error','cancelled','skipped_budget','blocked_gate')),
  prospect_id INTEGER REFERENCES prospects(id) ON DELETE SET NULL,
  search_run_id INTEGER REFERENCES search_runs(id) ON DELETE SET NULL,
  input_tokens INTEGER, output_tokens INTEGER, duration_ms INTEGER,
  bytes INTEGER CHECK (bytes IS NULL OR bytes >= 0),   -- [A01] response bytes (Overpass daily byte cap, downloads)
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE INDEX api_usage_op ON api_usage(operation_id);
CREATE INDEX api_usage_at ON api_usage(at);
CREATE INDEX api_usage_meter ON api_usage(service, provider, at);   -- [A01] rolling 24 h caps (spec-R231)

CREATE TABLE app_config (                        -- non-secret config only; secrets live in SecretStore
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_version INTEGER NOT NULL,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));

-- Built-in sources (spec §Source registry; D039). Opt-in online sources start disabled.
INSERT INTO sources (id, kind, title, publisher, licence, attribution_text, attribution_url, network, opt_in, enabled, precedence, sort_order) VALUES
  ('csv_import','user_list','Your imported lists','You','your data',NULL,NULL,'none',0,1,10,10),
  ('nces_ccd','dataset','NCES Common Core of Data: public schools and districts (with EDGE geocodes)','U.S. Department of Education, National Center for Education Statistics','Public domain (U.S. federal data)','Source: NCES Common Core of Data','https://nces.ed.gov/ccd/','fixed_host',0,1,20,20),
  ('nces_pss','dataset','NCES Private School Universe Survey','U.S. Department of Education, National Center for Education Statistics','U.S. federal data; no licence terms published','Source: NCES Private School Universe Survey','https://nces.ed.gov/surveys/pss/','fixed_host',0,1,20,30),
  ('ipeds_hd','dataset','IPEDS institutional directory (colleges and universities)','U.S. Department of Education, National Center for Education Statistics','U.S. federal data; no licence terms published','Source: IPEDS','https://nces.ed.gov/ipeds/','fixed_host',0,1,20,40),
  ('irs_bmf','dataset','IRS Exempt Organizations Business Master File (+ Form 990-N)','Internal Revenue Service','U.S. federal data; no licence terms published','Source: IRS EO BMF and Form 990-N','https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf','fixed_host',0,1,30,50),
  ('usgs_structures','dataset','USGS National Map: Structures','U.S. Geological Survey','Public domain (U.S. federal data)','Source: USGS The National Map','https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits','fixed_host',0,1,30,60),
  ('npi_registry','registry_api','CMS NPI Registry (organisations)','Centers for Medicare & Medicaid Services','U.S. federal data; no licence terms published','Source: CMS NPPES NPI Registry','https://npiregistry.cms.hhs.gov/api-page','fixed_host',1,0,30,70),
  ('osm_extract','osm_offline','OpenStreetMap offline regional extract','OpenStreetMap contributors (extract by Geofabrik)','ODbL-1.0','© OpenStreetMap contributors','https://www.openstreetmap.org/copyright','configured_endpoint',0,1,40,80),
  ('osm_overpass','osm_online','OpenStreetMap via Overpass (online, small areas)','OpenStreetMap contributors','ODbL-1.0','© OpenStreetMap contributors','https://www.openstreetmap.org/copyright','configured_endpoint',1,0,40,90),
  ('web_search','web_search','Web search (your API key)','Serper / SerpAPI / Google Custom Search','provider terms',NULL,NULL,'fixed_host',0,1,60,100),
  ('ai_knowledge','ai_knowledge','AI knowledge (last resort)','Your AI provider','model output - unverified',NULL,NULL,'configured_endpoint',0,1,90,110);

-- Starter + expanded organisation-type catalogue (editable data, NOT a vertical preset; spec-R035/R212, D025, D038).
INSERT INTO org_types (id, label, plural_label, sort_order, builtin, origin, coverage_note) VALUES
  ('school','School','schools',10,1,'seed','NCES CCD/PSS list every US school; OSM school data includes 2009 GNIS imports that may be closed.'),
  ('sports_team','Sports team','sports teams',20,1,'seed','No national directory: IRS nonprofit codes N60-N69 are a proxy; OSM club=sport is rare.'),
  ('sports_league','Sports league','sports leagues',30,1,'seed','No national directory: IRS nonprofit codes are a proxy; web search helps.'),
  ('business','Business','businesses',40,1,'seed','Generic. OSM covers small businesses in small US towns poorly (can be below 20%).'),
  ('church','Church / religious organization','churches',50,1,'seed','IRS lists only churches that applied for recognition; OSM data includes stale 2009 GNIS imports.'),
  ('nonprofit','Nonprofit','nonprofits',60,1,'seed','IRS addresses are filing (headquarters) addresses.'),
  ('event','Event','events',70,1,'seed','Events come from web search only.'),
  ('government','Government office','government offices',80,1,'seed',NULL),
  ('school_district','School district','school districts',110,1,'seed',NULL),
  ('childcare','Childcare / preschool','childcare centers',120,1,'seed','Under-mapped in OSM; state licensing lists are on the roadmap.'),
  ('college','College / university','colleges',130,1,'seed',NULL),
  ('healthcare','Medical clinic / hospital','medical clinics and hospitals',140,1,'seed',NULL),
  ('dental','Dental practice','dental practices',150,1,'seed',NULL),
  ('veterinary','Veterinary clinic','veterinary clinics',160,1,'seed',NULL),
  ('fitness','Gym / fitness center','gyms and fitness centers',170,1,'seed','Many OSM gyms are national chains.'),
  ('studio','Dance / yoga / martial-arts studio','studios',180,1,'seed',NULL),
  ('salon_beauty','Salon / beauty','salons',190,1,'seed',NULL),
  ('food_drink','Restaurant / cafe / bar','restaurants, cafes and bars',200,1,'seed','Fast food in OSM is mostly chains.'),
  ('trades','Trade / contractor','trades and contractors',210,1,'seed','Typically sparse in OSM; home-based contractors are usually absent.'),
  ('real_estate','Real estate / property management','real estate and property management offices',220,1,'seed',NULL),
  ('professional_services','Professional services','professional service firms',230,1,'seed',NULL),
  ('auto_services','Auto services','auto service businesses',240,1,'seed',NULL),
  ('lodging','Hotel / lodging','hotels and lodging',250,1,'seed','Many OSM hotels are national chains.'),
  ('manufacturing','Manufacturer / industrial','manufacturers',260,1,'seed','Noisy in OSM (unnamed industrial land); expect gaps.'),
  ('civic_club','Civic & service club','civic and service clubs',270,1,'seed','OSM rarely maps clubs; the IRS list (with Form 990-N websites) is the main source.'),
  ('business_association','Chamber / business association','chambers and business associations',280,1,'seed',NULL),
  ('hoa','Homeowners association','homeowners associations',290,1,'seed','No key-free structured source: use web search or import a list.'),
  ('farm','Farm / agriculture','farms',300,1,'seed','Sparse in OSM.'),
  ('retail','Retail shop','retail shops',310,1,'seed',NULL),
  ('coworking','Coworking space','coworking spaces',320,1,'seed','Sparse in OSM.'),
  ('event_venue','Event venue','event venues',330,1,'seed',NULL),
  ('public_safety','Fire / police / EMS','fire, police and EMS stations',340,1,'seed',NULL),
  ('other','Other','other organizations',1000,1,'seed',NULL);

INSERT INTO query_templates (org_type_id, template, sort_order) VALUES
  -- v1 P-QT, verbatim (22)
  ('school','high schools',1),('school','school district',2),('school','middle schools elementary schools',3),
  ('sports_team','youth sports leagues teams',1),('sports_team','little league baseball softball',2),
  ('sports_team','travel sports teams',3),('sports_team','recreational sports leagues',4),
  ('sports_league','sports leagues organizations',1),('sports_league','community sports leagues',2),
  ('business','local businesses',1),('business','new businesses opening',2),('business','chamber of commerce',3),
  ('church','churches religious organizations',1),('church','church groups ministries',2),
  ('nonprofit','nonprofit organizations community groups',1),('nonprofit','charity organizations',2),
  ('event','upcoming events festivals',1),('event','community events calendar',2),
  ('event','5K runs charity walks events',3),('event','trade shows conferences',4),
  ('government','municipal offices fire departments',1),('government','police departments parks recreation',2),
  -- A01 (D038): two per new type
  ('school_district','school district offices',1),('school_district','public school districts',2),
  ('childcare','daycare centers',1),('childcare','preschools childcare',2),
  ('college','colleges universities',1),('college','community colleges technical schools',2),
  ('healthcare','medical clinics',1),('healthcare','hospitals health centers',2),
  ('dental','dental offices',1),('dental','dentists orthodontists',2),
  ('veterinary','veterinary clinics',1),('veterinary','animal hospitals',2),
  ('fitness','gyms fitness centers',1),('fitness','fitness clubs crossfit',2),
  ('studio','dance studios',1),('studio','yoga studios martial arts schools',2),
  ('salon_beauty','hair salons',1),('salon_beauty','beauty salons spas',2),
  ('food_drink','restaurants',1),('food_drink','cafes coffee shops bars',2),
  ('trades','plumbers electricians contractors',1),('trades','roofing HVAC companies',2),
  ('real_estate','real estate agencies',1),('real_estate','property management companies',2),
  ('professional_services','law firms accounting firms',1),('professional_services','insurance agencies financial advisors',2),
  ('auto_services','auto repair shops',1),('auto_services','car dealerships',2),
  ('lodging','hotels motels',1),('lodging','bed and breakfasts inns',2),
  ('manufacturing','manufacturers',1),('manufacturing','industrial companies factories',2),
  ('civic_club','Rotary Lions Kiwanis clubs',1),('civic_club','Scouts 4-H clubs VFW American Legion posts',2),
  ('business_association','chamber of commerce',1),('business_association','business associations',2),
  ('hoa','homeowners associations',1),('hoa','HOA management companies',2),
  ('farm','farms',1),('farm','farm stands orchards',2),
  ('retail','retail stores',1),('retail','boutiques gift shops',2),
  ('coworking','coworking spaces',1),('coworking','shared office spaces',2),
  ('event_venue','event venues',1),('event_venue','wedding venues banquet halls',2),
  ('public_safety','fire departments',1),('public_safety','police departments sheriff offices',2);

-- Type -> source mappings (selector grammar: spec §Selector grammar). OSM selectors from osm-overpass.md §4;
-- dataset codes from public-datasets.md §2.3 (NTEE, IRS subsection/foundation/filing codes, USGS layers, NCES files).
INSERT INTO type_source_mappings (org_type_id, source_id, selector_json, builtin, sort_order) VALUES
  ('school','osm_extract','{"key":"amenity","values":["school"]}',1,1),
  ('school','nces_ccd','{"file":"school"}',1,2),
  ('school','nces_pss','{"all":true}',1,3),
  ('sports_team','osm_extract','{"key":"club","values":["sport"]}',1,1),
  ('sports_team','irs_bmf','{"ntee_prefix":["N4","N6","N7"]}',1,2),
  ('sports_league','irs_bmf','{"ntee_prefix":["N4","N6","N7"]}',1,1),
  ('business','osm_extract','{"key":"office","values":["company"]}',1,1),
  ('church','osm_extract','{"key":"amenity","values":["place_of_worship"]}',1,1),
  ('church','irs_bmf','{"ntee_prefix":["X2","X3","X4","X5","X6","X7","X8","X9"],"exclude_ntee_prefix":["X80","X81","X82","X83","X84"],"foundation":["10"],"filing_req":["06"],"subsection_classification":[["03","7"]]}',1,2),
  ('nonprofit','osm_extract','{"key":"office","values":["ngo","association","charity"]}',1,1),
  ('nonprofit','osm_extract','{"key":"amenity","values":["social_facility"]}',1,2),
  ('nonprofit','irs_bmf','{"subsection":["03"]}',1,3),
  ('government','osm_extract','{"key":"amenity","values":["townhall","community_centre","library"]}',1,1),
  ('government','osm_extract','{"key":"office","values":["government"]}',1,2),
  ('government','usgs_structures','{"layer":3}',1,3),
  ('government','usgs_structures','{"layer":4}',1,4),
  ('government','usgs_structures','{"layer":5}',1,5),
  ('school_district','nces_ccd','{"file":"lea"}',1,1),
  ('childcare','osm_extract','{"key":"amenity","values":["childcare","kindergarten"]}',1,1),
  ('childcare','irs_bmf','{"ntee_prefix":["P33","B21"]}',1,2),
  ('college','osm_extract','{"key":"amenity","values":["college","university"]}',1,1),
  ('college','ipeds_hd','{"all":true}',1,2),
  ('healthcare','osm_extract','{"key":"amenity","values":["doctors","clinic","hospital"]}',1,1),
  ('healthcare','usgs_structures','{"layer":14}',1,2),
  ('healthcare','npi_registry','{"taxonomy_description":"Clinic*"}',1,3),
  ('healthcare','irs_bmf','{"ntee_prefix":["E2","E3"]}',1,4),
  ('dental','osm_extract','{"key":"amenity","values":["dentist"]}',1,1),
  ('dental','npi_registry','{"taxonomy_description":"Dentist"}',1,2),
  ('veterinary','osm_extract','{"key":"amenity","values":["veterinary"]}',1,1),
  ('fitness','osm_extract','{"key":"leisure","values":["fitness_centre","sports_centre"]}',1,1),
  ('studio','osm_extract','{"key":"amenity","values":["dancing_school"]}',1,1),
  ('studio','osm_extract','{"key":"leisure","values":["dance"]}',1,2),
  ('studio','osm_extract','{"key":"leisure","values":["fitness_centre"],"and":[{"key":"sport","values":["yoga"]}]}',1,3),
  ('salon_beauty','osm_extract','{"key":"shop","values":["hairdresser","beauty"]}',1,1),
  ('food_drink','osm_extract','{"key":"amenity","values":["restaurant","cafe","bar","pub","fast_food"]}',1,1),
  ('trades','osm_extract','{"key":"craft","values":["plumber","hvac","electrician","roofer","carpenter"]}',1,1),
  ('trades','osm_extract','{"key":"office","values":["contractor"]}',1,2),
  ('real_estate','osm_extract','{"key":"office","values":["estate_agent","property_management"]}',1,1),
  ('professional_services','osm_extract','{"key":"office","values":["lawyer","accountant","insurance","financial","tax_advisor"]}',1,1),
  ('auto_services','osm_extract','{"key":"shop","values":["car_repair","car","car_parts","tyres"]}',1,1),
  ('auto_services','osm_extract','{"key":"amenity","values":["car_wash"]}',1,2),
  ('lodging','osm_extract','{"key":"tourism","values":["hotel","motel","guest_house"]}',1,1),
  ('manufacturing','osm_extract','{"key":"man_made","values":["works"]}',1,1),
  ('manufacturing','osm_extract','{"key":"craft","values":["brewery","winery"]}',1,2),
  ('civic_club','osm_extract','{"key":"club","values":["scout","social"]}',1,1),
  ('civic_club','osm_extract','{"key":"club","values":["*"],"name_regex":"Rotary|Lions|Kiwanis|Elks|VFW|American Legion"}',1,2),
  ('civic_club','osm_extract','{"key":"amenity","values":["*"],"name_regex":"Rotary|Lions|Kiwanis|Elks|VFW|American Legion"}',1,3),
  ('civic_club','irs_bmf','{"subsection":["04","07","08","10","19"],"ntee_prefix":["S80","S81","S82","Y40","Y41","Y42","W30","O40","O41","O42","O43"]}',1,4),
  ('business_association','irs_bmf','{"subsection":["06"],"ntee_prefix":["S41"]}',1,1),
  ('farm','osm_extract','{"key":"shop","values":["farm"]}',1,1),
  ('farm','osm_extract','{"key":"place","values":["farm"]}',1,2),
  ('retail','osm_extract','{"key":"shop","values":["*"],"exclude_values":["vacant"]}',1,1),
  ('coworking','osm_extract','{"key":"amenity","values":["coworking_space"]}',1,1),
  ('coworking','osm_extract','{"key":"office","values":["coworking"]}',1,2),
  ('event_venue','osm_extract','{"key":"amenity","values":["events_venue","conference_centre"]}',1,1),
  ('public_safety','osm_extract','{"key":"amenity","values":["fire_station","police"]}',1,1),
  ('public_safety','usgs_structures','{"layer":15}',1,2),
  ('public_safety','usgs_structures','{"layer":16}',1,3),
  ('public_safety','usgs_structures','{"layer":18}',1,4),
  ('public_safety','irs_bmf','{"ntee_prefix":["M23","M24"]}',1,5);
-- Overpass uses the same OSM selectors as the extract: one row per osm_extract selector is mirrored for osm_overpass.
INSERT INTO type_source_mappings (org_type_id, source_id, selector_json, builtin, sort_order)
  SELECT org_type_id, 'osm_overpass', selector_json, builtin, sort_order FROM type_source_mappings WHERE source_id = 'osm_extract';
