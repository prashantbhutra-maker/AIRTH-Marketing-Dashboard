-- E. PRODUCTION CHECK — read-only. Run in the Neon SQL Editor:
--   1. on main and on the fresh pre-deploy backup branch (the two outputs must be identical);
--   2. on main just before the deploy, and again just after it (the outputs must be identical).
-- History only (dates before the last 3 days), so a dashboard visit's routine refresh of
-- recent days cannot make two honest runs disagree. Keep every output.

-- 1. Reporting data: rows and a fingerprint of every column of every historical row.
SELECT 'commerce_daily' AS t, count(*) AS rows, md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) AS fp FROM commerce_daily x WHERE date < current_date - 3
UNION ALL SELECT 'order_geo_daily',   count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM order_geo_daily x   WHERE date < current_date - 3
UNION ALL SELECT 'geo_daily',         count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM geo_daily x         WHERE date < current_date - 3
UNION ALL SELECT 'traffic_daily',     count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM traffic_daily x     WHERE date < current_date - 3
UNION ALL SELECT 'sessions_daily',    count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM sessions_daily x    WHERE date < current_date - 3
UNION ALL SELECT 'platform_daily',    count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM platform_daily x    WHERE date < current_date - 3
UNION ALL SELECT 'campaign_daily',    count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM campaign_daily x    WHERE date < current_date - 3
UNION ALL SELECT 'air_quality_daily', count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM air_quality_daily x WHERE date < current_date - 3
UNION ALL SELECT 'sales_channels',    count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) FROM sales_channels x
ORDER BY 1;

-- 2. Schema: every reporting view, primary key and check constraint the dashboard relies on.
--    Must return ZERO rows. Any row names something missing.
SELECT 'MISSING ' || kind || ' ' || name AS problem FROM (VALUES
  ('view', 'daily_rollup'), ('view', 'commerce_daily_counted'), ('view', 'order_geo_daily_counted'),
  ('view', 'geo_daily_counted'), ('view', 'traffic_daily_counted'),
  ('constraint', 'commerce_daily_pkey'), ('constraint', 'order_geo_daily_pkey'), ('constraint', 'geo_daily_pkey'),
  ('constraint', 'traffic_daily_pkey'), ('constraint', 'news_items_pkey'),
  ('constraint', 'sales_channels_canonical_approved'), ('constraint', 'rebuild_snapshots_table_check'),
  ('constraint', 'rebuild_jobs_status_check'), ('constraint', 'rebuild_months_status_check')
) AS expected(kind, name)
WHERE (kind = 'view' AND to_regclass('public.' || name) IS NULL)
   OR (kind = 'constraint' AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = name AND connamespace = 'public'::regnamespace));

-- 3. The dashboard's views answer (each must return a number, not an error).
SELECT (SELECT count(*) FROM daily_rollup WHERE date >= current_date - 30) AS rollup_days,
       (SELECT round(sum(revenue)) FROM commerce_daily_counted WHERE counted AND date >= current_date - 30) AS revenue_30d,
       (SELECT count(*) FROM order_geo_daily_counted WHERE date >= current_date - 30) AS order_geo_rows,
       (SELECT count(*) FROM geo_daily_counted WHERE date >= current_date - 30) AS geo_rows,
       (SELECT count(*) FROM traffic_daily_counted WHERE date >= current_date - 30) AS traffic_rows;
