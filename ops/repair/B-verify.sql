-- B. VERIFY, read-only, after a repair. The repair seals its own backup inside its write
-- transaction, so there is no separate seal step and no window between the write and the seal.
-- Edit one line. Every row should read 'written' (or 'unchanged' for a scope the repair left
-- identical) and live_matches_seal = true.
WITH params AS (SELECT 'EDIT-ME'::text AS repair_id)
SELECT b.table_name, b.row_count AS rows_before, b.sealed_by, b.sealed_at, b.restored_at,
       CASE WHEN b.after_fp IS NULL THEN 'NOT SEALED - the repair did not commit'
            WHEN b.after_fp = b.before_fp THEN 'unchanged'
            ELSE 'written' END AS state,
       b.scope
  FROM ops_repair_backup b, params p
 WHERE b.repair_id = p.repair_id
 ORDER BY b.table_name;
-- live_matches_seal: run once per table, replacing TABLE and SCOPE with the row's table_name and scope.
-- SELECT md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) = (
--   SELECT after_fp FROM ops_repair_backup WHERE repair_id = 'EDIT-ME' AND table_name = 'TABLE') AS live_matches_seal
--   FROM TABLE x WHERE SCOPE;
