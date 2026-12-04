-- A. EXACT-ROW BACKUP, run on production main immediately before ONE approved repair.
-- Writes only to AIRTH's own ops table. Edit the two marked lines, run once, keep the output.
-- Refuses (and writes nothing) if a scope is ambiguous or a backup with this id already exists.
CREATE TABLE IF NOT EXISTS ops_repair_backup (
  repair_id   text NOT NULL,
  table_name  text NOT NULL,
  scope       text NOT NULL,          -- the exact WHERE clause the repair may change
  rows        jsonb NOT NULL,
  row_count   integer NOT NULL,
  before_fp   text NOT NULL,          -- fingerprint of the scope before the repair
  after_fp    text,                   -- what the repair left, sealed INSIDE its own write transaction
  taken_at    timestamptz NOT NULL DEFAULT now(),
  sealed_at   timestamptz,
  sealed_by   text,                   -- the repair run (token) whose transaction sealed it
  restored_at timestamptz,
  PRIMARY KEY (repair_id, table_name)
);

DO $$
DECLARE
  v_repair text := 'EDIT-ME';                           -- e.g. 'shopify-2026-11-13-14' (a-z, 0-9, . _ -)
  scopes jsonb := '{}'::jsonb;                           -- EDIT-ME: exactly one block below, unchanged
  -- The repair refuses unless these WHERE clauses equal its own, character for character.
  -- Shopify 13–14 Nov:
  --   '{"commerce_daily":  "date BETWEEN ''2026-11-13'' AND ''2026-11-14'' AND source = ''shopify''",
  --     "order_geo_daily": "date BETWEEN ''2026-11-13'' AND ''2026-11-14'' AND source = ''shopify''",
  --     "geo_daily":       "date BETWEEN ''2026-11-13'' AND ''2026-11-14'' AND channel <> ''''",
  --     "traffic_daily":   "date BETWEEN ''2026-11-13'' AND ''2026-11-14'' AND channel <> ''''"}'
  -- Meta 13–24 Nov:
  --   '{"platform_daily": "date BETWEEN ''2026-11-13'' AND ''2026-11-24'' AND platform = ''meta''",
  --     "campaign_daily": "date BETWEEN ''2026-11-13'' AND ''2026-11-24'' AND platform = ''meta''"}'
  -- GA4 13–14 Nov (one backup, and one repair, per contiguous range):
  --   '{"sessions_daily": "date BETWEEN ''2026-11-13'' AND ''2026-11-14''",
  --     "geo_daily":      "date BETWEEN ''2026-11-13'' AND ''2026-11-14'' AND channel = ''''",
  --     "traffic_daily":  "date BETWEEN ''2026-11-13'' AND ''2026-11-14'' AND channel = ''''"}'
  -- GA4 17–24 Nov:
  --   '{"sessions_daily": "date BETWEEN ''2026-11-17'' AND ''2026-11-24''",
  --     "geo_daily":      "date BETWEEN ''2026-11-17'' AND ''2026-11-24'' AND channel = ''''",
  --     "traffic_daily":  "date BETWEEN ''2026-11-17'' AND ''2026-11-24'' AND channel = ''''"}'
  allowed constant text[] := ARRAY['commerce_daily','order_geo_daily','geo_daily','traffic_daily','sessions_daily','platform_daily','campaign_daily'];
  t text; w text; n int; fp text; legacy int;
BEGIN
  IF v_repair = 'EDIT-ME' OR scopes = '{}'::jsonb THEN RAISE EXCEPTION 'Set repair_id and scopes first. Nothing written.'; END IF;
  IF EXISTS (SELECT 1 FROM ops_repair_backup b WHERE b.repair_id = v_repair) THEN
    RAISE EXCEPTION 'A backup called % already exists. Nothing written.', v_repair; END IF;
  FOR t, w IN SELECT key, value FROM jsonb_each_text(scopes) LOOP
    IF NOT (t = ANY (allowed)) THEN RAISE EXCEPTION 'Table % is not a reporting table. Nothing written.', t; END IF;
    -- A legacy row (channel '' carrying orders) holds BOTH syncs' halves; whole-row scopes cannot separate them.
    IF t IN ('geo_daily','traffic_daily') THEN
      EXECUTE format('SELECT count(*) FROM %I WHERE %s AND channel = '''' AND (orders <> 0 OR revenue <> 0)', t,
                     regexp_replace(w, 'AND channel (<>|=) ''''', '', 'g')) INTO legacy;
      IF legacy > 0 THEN RAISE EXCEPTION '% has % legacy row(s) holding both halves in this range; refuse. Nothing written.', t, legacy; END IF;
    END IF;
    EXECUTE format('SELECT count(*), md5(COALESCE(string_agg(to_jsonb(x)::text, '','' ORDER BY to_jsonb(x)::text), '''')) FROM %I x WHERE %s', t, w)
      INTO n, fp;
    EXECUTE format('INSERT INTO ops_repair_backup (repair_id, table_name, scope, rows, row_count, before_fp)
                    SELECT $1, $2, $3, COALESCE(jsonb_agg(to_jsonb(x)), ''[]''::jsonb), count(*), $4 FROM %I x WHERE %s', t, w)
      USING v_repair, t, w, fp;
    RAISE NOTICE 'backed up %: % row(s), fingerprint %', t, n, fp;
  END LOOP;
END $$;
