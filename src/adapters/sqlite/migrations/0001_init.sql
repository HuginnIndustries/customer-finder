-- customer-finder schema, migration 0001 (PRAGMA user_version 0 -> 1).
-- Executed by the migration runner inside BEGIN IMMEDIATE ... COMMIT; the runner sets
-- PRAGMA user_version = 1 as the last statement INSIDE the same transaction.
-- Per-connection PRAGMAs (set by the store on every open, not here): foreign_keys=ON,
-- journal_mode=WAL, busy_timeout=5000, synchronous=NORMAL.
-- Timestamps: ISO-8601 UTC with milliseconds and 'Z'. URL CHECKs use GLOB (case-sensitive) so
-- 'HTTP://x' is rejected by the database as well as normalised by the application (port-H9).

CREATE TABLE org_types (                         -- [AUD:G] user-extensible organisation types (D025)
  id TEXT PRIMARY KEY
     CHECK (length(id) BETWEEN 1 AND 40 AND id GLOB '[a-z]*' AND id NOT GLOB '*[^a-z0-9_]*'),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 60),
  plural_label TEXT NOT NULL CHECK (length(trim(plural_label)) BETWEEN 1 AND 60),
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TRIGGER org_types_keep_other BEFORE DELETE ON org_types WHEN OLD.id = 'other'
BEGIN SELECT RAISE(ABORT, 'org type "other" is required'); END;

CREATE TABLE query_templates (                   -- [AUD:G] search query templates are data (D025)
  id INTEGER PRIMARY KEY,
  org_type_id TEXT NOT NULL REFERENCES org_types(id) ON DELETE CASCADE,
  template TEXT NOT NULL CHECK (length(trim(template)) BETWEEN 1 AND 200),
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  UNIQUE (org_type_id, template));

CREATE TABLE search_runs (
  id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  location_input TEXT NOT NULL CHECK (length(trim(location_input)) > 0),   -- what the user typed
  location_query TEXT NOT NULL CHECK (length(trim(location_query)) > 0),   -- what was put in the queries
  location_resolved_json TEXT CHECK (location_resolved_json IS NULL OR json_valid(location_resolved_json)), -- [LOC:1]
  types_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(types_json)),
  mode TEXT NOT NULL CHECK (mode IN ('web','ai_knowledge')),
  search_provider TEXT CHECK (search_provider IN ('serper','serpapi','google_cse')),
  llm_provider TEXT, llm_model TEXT,
  prompt_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','empty','failed','cancelled')),
  error_kind TEXT, error_message TEXT,           -- redacted
  planned_queries INTEGER NOT NULL DEFAULT 0 CHECK (planned_queries >= 0),
  suggested_count INTEGER NOT NULL DEFAULT 0 CHECK (suggested_count >= 0),
  inserted_count  INTEGER NOT NULL DEFAULT 0 CHECK (inserted_count >= 0),
  duplicate_count INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  rejected_count  INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  skipped_trashed_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_trashed_count >= 0),
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT,
  CHECK ((mode = 'web') = (search_provider IS NOT NULL)),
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
  main_email TEXT, main_phone TEXT, address TEXT, -- organisation-level details from contact@2 "general"
  provenance TEXT NOT NULL CHECK (provenance IN ('web_search','ai_knowledge','manual')),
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

CREATE TABLE prospect_sources (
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
  provenance TEXT NOT NULL CHECK (provenance IN ('website','search','ai_guess','manual')),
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

CREATE TABLE api_usage (                         -- spend ledger (R-SEM-07); written per call, outside batch transactions
  id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL,
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('discover','enrich','find_contacts','draft','test_search','test_llm','geocode')),
  service TEXT NOT NULL CHECK (service IN ('search','fetch','llm','geocode')),
  provider TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok','error','cancelled','skipped_budget','blocked_gate')),
  prospect_id INTEGER REFERENCES prospects(id) ON DELETE SET NULL,
  search_run_id INTEGER REFERENCES search_runs(id) ON DELETE SET NULL,
  input_tokens INTEGER, output_tokens INTEGER, duration_ms INTEGER,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE INDEX api_usage_op ON api_usage(operation_id);
CREATE INDEX api_usage_at ON api_usage(at);

CREATE TABLE app_config (                        -- non-secret config only; secrets live in SecretStore
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_version INTEGER NOT NULL,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));

-- Starter catalogue (editable data, NOT an embroidery preset; spec-R035, D025).
INSERT INTO org_types (id, label, plural_label, sort_order, builtin) VALUES
  ('school','School','schools',10,1),
  ('sports_team','Sports team','sports teams',20,1),
  ('sports_league','Sports league','sports leagues',30,1),
  ('business','Business','businesses',40,1),
  ('church','Church / religious organization','churches',50,1),
  ('nonprofit','Nonprofit','nonprofits',60,1),
  ('event','Event','events',70,1),
  ('government','Government office','government offices',80,1),
  ('other','Other','other organizations',1000,1);
INSERT INTO query_templates (org_type_id, template, sort_order) VALUES
  ('school','high schools',1),('school','school district',2),('school','middle schools elementary schools',3),
  ('sports_team','youth sports leagues teams',1),('sports_team','little league baseball softball',2),
  ('sports_team','travel sports teams',3),('sports_team','recreational sports leagues',4),
  ('sports_league','sports leagues organizations',1),('sports_league','community sports leagues',2),
  ('business','local businesses',1),('business','new businesses opening',2),('business','chamber of commerce',3),
  ('church','churches religious organizations',1),('church','church groups ministries',2),
  ('nonprofit','nonprofit organizations community groups',1),('nonprofit','charity organizations',2),
  ('event','upcoming events festivals',1),('event','community events calendar',2),
  ('event','5K runs charity walks events',3),('event','trade shows conferences',4),
  ('government','municipal offices fire departments',1),('government','police departments parks recreation',2);
