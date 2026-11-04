-- [A05 PR #2 review P2-2] Which shell made the last edit of the row: `app` (the CLI or the web app), `agent` (an MCP
-- client) or NULL (not edited since it was written, or since this migration). `created_via` (0003) answers who wrote
-- the row; this column answers who changed it last, so an agent's edit of a row the user wrote stays visible ("Edited
-- by an agent"). An ADD COLUMN, nullable, no default: existing rows become NULL (nothing is known about earlier edits).
ALTER TABLE contacts ADD COLUMN updated_via TEXT CHECK (updated_via IS NULL OR updated_via IN ('app','agent'));
ALTER TABLE outreach ADD COLUMN updated_via TEXT CHECK (updated_via IS NULL OR updated_via IN ('app','agent'));
ALTER TABLE prospects ADD COLUMN updated_via TEXT CHECK (updated_via IS NULL OR updated_via IN ('app','agent'));
