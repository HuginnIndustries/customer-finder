-- [A04 review F8, D047] Run membership (import_run_records) is also recorded for OSM extract runs, so removing one
-- of two overlapping Geofabrik regions keeps the border records the other imported region still contains.
DROP TRIGGER import_run_records_online_only;
CREATE TRIGGER import_run_records_kind BEFORE INSERT ON import_run_records
WHEN ((SELECT kind FROM import_runs WHERE id = NEW.import_run_id) IS NOT 'online_query'
      AND NOT coalesce((SELECT kind = 'download' AND source_id = 'osm_extract' FROM import_runs WHERE id = NEW.import_run_id), 0))
  OR (SELECT source_id FROM import_runs WHERE id = NEW.import_run_id) IS NOT (SELECT source_id FROM source_records WHERE id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'run membership is recorded only for online_query and OSM extract runs of the record''s own source'); END;
