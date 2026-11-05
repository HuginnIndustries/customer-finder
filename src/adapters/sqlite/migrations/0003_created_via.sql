-- [A05 §9.3, D057, D061] Which shell wrote the row: `app` (the CLI or the web app) or `agent` (an MCP client). An
-- ADD COLUMN, not a table rebuild: provenance / origin keep their meaning ("where did the value come from") and their
-- CHECK lists; created_via answers "which shell wrote the row" (spec-R277). Existing rows become `app`.
ALTER TABLE contacts ADD COLUMN created_via TEXT NOT NULL DEFAULT 'app' CHECK (created_via IN ('app','agent'));
ALTER TABLE outreach ADD COLUMN created_via TEXT NOT NULL DEFAULT 'app' CHECK (created_via IN ('app','agent'));
ALTER TABLE prospects ADD COLUMN created_via TEXT NOT NULL DEFAULT 'app' CHECK (created_via IN ('app','agent'));
