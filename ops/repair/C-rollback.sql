-- C. ROLLBACK OF ONE REPAIR. Requires separate explicit approval. One transaction: every table of
-- the repair is restored, or none is. Refuses, changing nothing, if:
--   the backup is missing, unsealed or already restored;
--   ANY row in the repair's scope differs from what the repair left (a newer sync wrote there);
--   the restored rows do not reproduce the pre-repair fingerprint exactly.
-- Rows outside each scope (other dates, other sources, the other sync's half) are never touched.
DO $$
DECLARE
  v_repair text := 'EDIT-ME';
  r record; fp text; n int; removed int;
BEGIN
  LOCK TABLE commerce_daily, order_geo_daily, geo_daily, traffic_daily, sessions_daily, platform_daily, campaign_daily
    IN SHARE ROW EXCLUSIVE MODE;   -- no sync can write these tables until this commits or aborts
  IF NOT EXISTS (SELECT 1 FROM ops_repair_backup b WHERE b.repair_id = v_repair) THEN
    RAISE EXCEPTION 'No backup called %. Nothing changed.', v_repair; END IF;
  IF EXISTS (SELECT 1 FROM ops_repair_backup b WHERE b.repair_id = v_repair AND (b.sealed_at IS NULL OR b.after_fp IS NULL)) THEN
    RAISE EXCEPTION '% was never sealed: no repair transaction committed against it, so there is nothing of a repair to undo. Nothing changed.', v_repair; END IF;
  IF EXISTS (SELECT 1 FROM ops_repair_backup b WHERE b.repair_id = v_repair AND b.restored_at IS NOT NULL) THEN
    RAISE EXCEPTION '% has already been rolled back. Nothing changed.', v_repair; END IF;

  -- 1. Prove every scope still holds exactly what the repair left.
  FOR r IN SELECT table_name, scope, after_fp FROM ops_repair_backup b WHERE b.repair_id = v_repair LOOP
    EXECUTE format('SELECT md5(COALESCE(string_agg(to_jsonb(x)::text, '','' ORDER BY to_jsonb(x)::text), '''')) FROM %I x WHERE %s', r.table_name, r.scope) INTO fp;
    IF fp IS DISTINCT FROM r.after_fp THEN
      RAISE EXCEPTION '% changed after the repair (newer sync data); refusing to overwrite it. Nothing changed.', r.table_name; END IF;
  END LOOP;

  -- 2. Put the pre-repair rows back, scope by scope, and prove the result.
  FOR r IN SELECT table_name, scope, rows, row_count, before_fp FROM ops_repair_backup b WHERE b.repair_id = v_repair LOOP
    EXECUTE format('DELETE FROM %I x WHERE %s', r.table_name, r.scope);
    GET DIAGNOSTICS removed = ROW_COUNT;
    EXECUTE format('INSERT INTO %I SELECT * FROM jsonb_populate_recordset(null::%I, $1)', r.table_name, r.table_name) USING r.rows;
    EXECUTE format('SELECT count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, '','' ORDER BY to_jsonb(x)::text), '''')) FROM %I x WHERE %s', r.table_name, r.scope)
      INTO n, fp;
    IF n <> r.row_count OR fp IS DISTINCT FROM r.before_fp THEN
      RAISE EXCEPTION '% did not restore exactly (% rows, fingerprint %); rolled back. Nothing changed.', r.table_name, n, fp; END IF;
    RAISE NOTICE 'restored %: removed %, restored % row(s)', r.table_name, removed, n;
  END LOOP;
  UPDATE ops_repair_backup b SET restored_at = now() WHERE b.repair_id = v_repair;
END $$;
