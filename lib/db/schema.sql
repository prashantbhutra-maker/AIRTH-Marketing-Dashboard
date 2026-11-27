-- AIRTH Marketing Dashboard — canonical store
--
-- Written by the cron sync jobs, read by the dashboard. The dashboard never
-- calls a platform API on the request path; every screen reads from here, which
-- is what makes page loads instant and immune to upstream timeouts.
--
-- Every table is keyed so that re-running a sync overwrites rather than
-- duplicates. Syncs are therefore safe to retry and safe to overlap.
--
-- All dates are calendar dates in Asia/Kolkata, matching the Apps Script
-- pipeline this replaces. Never store a timestamp in a `date` column without
-- converting it to that zone first.

CREATE TABLE IF NOT EXISTS platform_daily (
  date              date        NOT NULL,
  platform          text        NOT NULL,   -- 'meta' | 'google'
  account_id        text        NOT NULL DEFAULT '',
  spend             numeric(14,2) NOT NULL DEFAULT 0,
  impressions       bigint      NOT NULL DEFAULT 0,
  clicks            bigint      NOT NULL DEFAULT 0,
  -- "verified" means reconciled against commerce UTM data, not platform-reported.
  verified_orders   integer     NOT NULL DEFAULT 0,
  verified_revenue  numeric(14,2) NOT NULL DEFAULT 0,
  synced_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, platform, account_id)
);

CREATE TABLE IF NOT EXISTS commerce_daily (
  date        date        NOT NULL,
  source      text        NOT NULL,        -- 'shiprocket' (official) | 'shopify' (validation)
  orders      integer     NOT NULL DEFAULT 0,
  revenue     numeric(14,2) NOT NULL DEFAULT 0,
  cancelled   integer     NOT NULL DEFAULT 0,
  returned    integer     NOT NULL DEFAULT 0,
  synced_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, source)
);

-- Moved up from further down this file, where it used to sit.
--
-- daily_rollup and commerce_daily_counted both read these columns, and both
-- are created above the point these were added — so the schema could not
-- build a database from scratch at all. It only ever worked because every
-- database it had been run against already had the columns from an earlier
-- version, which hid the ordering for as long as nobody needed a new
-- environment. A view expands `SELECT c.*` once, when it is created, so a
-- column added after it is invisible to it until something recreates it.
-- What a cancellation removed, not merely that one happened.
--
-- COD orders are confirmed by phone the next day and a share of them are
-- cancelled on that call. Revenue already excludes them, so the daily total was
-- correct — but the amount withdrawn was nowhere on the screen, and in August
-- that was Rs 2.49L against Rs 8.17L kept: a quarter of gross, invisible.
--
-- The figure has to come from Shiprocket. Shopify reports a cancelled order's
-- current total as zero, so it can say that one was cancelled and not what it
-- was worth.
ALTER TABLE commerce_daily ADD COLUMN IF NOT EXISTS cancelled_revenue numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE commerce_daily ADD COLUMN IF NOT EXISTS returned_revenue numeric(14,2) NOT NULL DEFAULT 0;


CREATE TABLE IF NOT EXISTS sessions_daily (
  date        date        NOT NULL PRIMARY KEY,
  sessions    bigint      NOT NULL DEFAULT 0,
  users       bigint      NOT NULL DEFAULT 0,
  new_users   bigint      NOT NULL DEFAULT 0,
  views       bigint      NOT NULL DEFAULT 0,
  engaged     bigint      NOT NULL DEFAULT 0,
  add_to_cart bigint      NOT NULL DEFAULT 0,
  checkouts   bigint      NOT NULL DEFAULT 0,
  synced_at   timestamptz NOT NULL DEFAULT now()
);

-- Answers "which cities convert". Sessions come from GA4, orders and revenue
-- from official commerce data; they are joined on (date, state, city).
CREATE TABLE IF NOT EXISTS geo_daily (
  date      date        NOT NULL,
  state     text        NOT NULL DEFAULT '',
  city      text        NOT NULL DEFAULT '',
  sessions  bigint      NOT NULL DEFAULT 0,
  orders    integer     NOT NULL DEFAULT 0,
  revenue   numeric(14,2) NOT NULL DEFAULT 0,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, state, city)
);

CREATE INDEX IF NOT EXISTS geo_daily_date_idx ON geo_daily (date DESC);

-- Shiprocket-only order geography. Kept separate from geo_daily because this
-- dataset drills down to pincode and tracks cancelled/RTO demand, while
-- geo_daily is a GA4 + commerce conversion join at state/city level.
CREATE TABLE IF NOT EXISTS order_geo_daily (
  date                date          NOT NULL,
  state               text          NOT NULL DEFAULT '',
  city                text          NOT NULL DEFAULT '',
  pincode             text          NOT NULL DEFAULT '',
  orders              integer       NOT NULL DEFAULT 0,
  revenue             numeric(14,2) NOT NULL DEFAULT 0,
  cancelled           integer       NOT NULL DEFAULT 0,
  cancelled_revenue   numeric(14,2) NOT NULL DEFAULT 0,
  returned            integer       NOT NULL DEFAULT 0,
  returned_revenue    numeric(14,2) NOT NULL DEFAULT 0,
  synced_at           timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (date, state, city, pincode)
);

-- Which commerce source a geography row came from.
--
-- Shiprocket's orders endpoint serves only its most recent 341 orders — about
-- two months — so pincode history cannot reach further back through it however
-- often a backfill runs. Shopify holds the same orders for two years and
-- carries the pincode in shippingAddress.zip, a field of its own rather than
-- something parsed out of an address.
--
-- Both are stored and the screen says which it is showing. The two disagree by
-- roughly 2.5% over the window they share — Shopify counts orders Shiprocket
-- never shipped — and a step that size appearing mid-chart with nothing to
-- explain it is worse than the gap itself.
ALTER TABLE order_geo_daily ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'shiprocket';

-- The key that used to be set here is gone, and must not come back.
--
-- It was (date, source, state, city, pincode), and it was correct until the
-- channel joined the key further down this file. A schema applied top to
-- bottom then narrowed the key on every run before widening it again — which
-- works exactly once. The moment the table holds one pincode on one day under
-- two channels, which is the first thing the sync writes after the widening,
-- the narrow unique index cannot be built and every later deploy fails on it.
-- Nothing is wrong with the data; the migration simply asks for something that
-- is no longer true.
--
-- So the widening below is the only place this key is defined. A superseded
-- step is not history worth keeping when re-running it is the thing that
-- breaks: the statement that replaces it is unconditional and does the whole
-- job for a database at any version.

CREATE INDEX IF NOT EXISTS order_geo_daily_date_idx ON order_geo_daily (date DESC);
CREATE INDEX IF NOT EXISTS order_geo_daily_state_city_idx ON order_geo_daily (state, city, date DESC);
CREATE INDEX IF NOT EXISTS order_geo_daily_pincode_idx ON order_geo_daily (pincode, date DESC);


-- Answers "which ads are working" and "where are we losing money".
CREATE TABLE IF NOT EXISTS campaign_daily (
  date              date        NOT NULL,
  platform          text        NOT NULL,   -- 'meta' | 'google'
  account_id        text        NOT NULL DEFAULT '',
  campaign_id       text        NOT NULL DEFAULT '',
  campaign_name     text        NOT NULL DEFAULT '',
  adset_id          text        NOT NULL DEFAULT '',
  adset_name        text        NOT NULL DEFAULT '',
  ad_id             text        NOT NULL DEFAULT '',
  ad_name           text        NOT NULL DEFAULT '',
  spend             numeric(14,2) NOT NULL DEFAULT 0,
  impressions       bigint      NOT NULL DEFAULT 0,
  clicks            bigint      NOT NULL DEFAULT 0,
  verified_orders   integer     NOT NULL DEFAULT 0,
  verified_revenue  numeric(14,2) NOT NULL DEFAULT 0,
  synced_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, platform, account_id, campaign_id, adset_id, ad_id)
);

CREATE INDEX IF NOT EXISTS campaign_daily_date_idx ON campaign_daily (date DESC, platform);

CREATE TABLE IF NOT EXISTS traffic_daily (
  date          date        NOT NULL,
  source        text        NOT NULL DEFAULT '',
  medium        text        NOT NULL DEFAULT '',
  campaign      text        NOT NULL DEFAULT '',
  landing_page  text        NOT NULL DEFAULT '',
  sessions      bigint      NOT NULL DEFAULT 0,
  orders        integer     NOT NULL DEFAULT 0,
  revenue       numeric(14,2) NOT NULL DEFAULT 0,
  synced_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, source, medium, campaign, landing_page)
);

CREATE INDEX IF NOT EXISTS traffic_daily_date_idx ON traffic_daily (date DESC);

-- ---------------------------------------------------------------------------
-- The sales channel is stored, not decided at write time.
--
-- It used to be decided at ingest and then discarded: an order either survived
-- the allowlist or never reached the database. That made the allowlist a
-- one-way door. Adding a channel meant re-ingesting every affected date, and
-- until that finished the ledger and the geography table were missing the same
-- orders — so they agreed with each other, and the mismatch check that catches
-- every other kind of drift stayed silent.
--
-- Now every order is stored under the channel it came from and the filtering
-- happens on read. Changing which channels count changes every screen on the
-- next page load, with no re-sync and no deploy.
--
-- The stored value is normalised — lowercased, punctuation collapsed to single
-- spaces — so it can be compared by equality and indexed. The raw label is not
-- kept: the sync names it in its warnings, which is where anyone hunting an
-- unrecognised channel will already be looking.
--
-- An empty channel means a row no channel decision can be made about now:
-- Shiprocket, which receives offline orders through the integration under the
-- integration's name and so cannot see a channel at all, or a row written
-- before this column existed. Both were already filtered before they were
-- written, so both are counted. Treating an empty channel as unknown and
-- excluding it would erase the history this was built to protect.
ALTER TABLE commerce_daily  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT '';
ALTER TABLE order_geo_daily ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT '';
ALTER TABLE geo_daily       ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT '';
ALTER TABLE traffic_daily   ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT '';

-- Each key widens to include the channel, so one day holds a row per channel
-- instead of one row that has already made the decision.
--
-- Dropped and recreated as a pair, which is idempotent: a second run removes
-- the constraint and puts it straight back.
--
-- geo_daily and traffic_daily carry GA4 sessions as well as orders, and GA4
-- has no notion of a sales channel, so its rows sit at channel = '' and the
-- commerce rows sit beside them under their own channels. That is tidier than
-- what it replaces: the two syncs used to share a row and each had to be told
-- which columns not to touch.
ALTER TABLE commerce_daily DROP CONSTRAINT IF EXISTS commerce_daily_pkey;
ALTER TABLE commerce_daily ADD CONSTRAINT commerce_daily_pkey
  PRIMARY KEY (date, source, channel);

ALTER TABLE order_geo_daily DROP CONSTRAINT IF EXISTS order_geo_daily_pkey;
ALTER TABLE order_geo_daily ADD CONSTRAINT order_geo_daily_pkey
  PRIMARY KEY (date, source, state, city, pincode, channel);

ALTER TABLE geo_daily DROP CONSTRAINT IF EXISTS geo_daily_pkey;
ALTER TABLE geo_daily ADD CONSTRAINT geo_daily_pkey
  PRIMARY KEY (date, state, city, channel);

ALTER TABLE traffic_daily DROP CONSTRAINT IF EXISTS traffic_daily_pkey;
ALTER TABLE traffic_daily ADD CONSTRAINT traffic_daily_pkey
  PRIMARY KEY (date, source, medium, campaign, landing_page, channel);

-- Which channels count as online revenue, editable without a deploy.
--
-- Seeded with what the code used to hold, and the code keeps the same list as
-- a fallback for a database that has not been migrated yet. A test compares
-- the two, so they cannot drift apart in silence.
--
-- `included = false` is stored rather than the row being deleted: a row saying
-- a channel was considered and rejected is the difference between a decision
-- and an oversight, and this list has been wrong in the oversight direction
-- twice.
-- `label` is what a screen shows. Several rows share one label because one
-- channel reaches us under several spellings — Shopify reports "fastrr
-- checkout" in one field and "Fastrr by Shiprocket" in another, and both are
-- the same checkout. Without the label the Data health screen would list seven
-- names for two channels, which reads as confusion rather than as precision.
CREATE TABLE IF NOT EXISTS sales_channels (
  channel     text        PRIMARY KEY,   -- normalised, exactly as stored on the rows
  label       text        NOT NULL DEFAULT '',
  included    boolean     NOT NULL DEFAULT true,
  note        text        NOT NULL DEFAULT '',
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Added after the table, for a database that already has the earlier version.
ALTER TABLE sales_channels ADD COLUMN IF NOT EXISTS label text NOT NULL DEFAULT '';

-- Which approved business channel a Shopify channel identity means.
--
-- `label` is editable from the dashboard and is a caption. Using it as proof
-- that an alias is legitimate would let anybody admit a new channel to
-- official revenue by renaming a row, so authorisation lives here instead,
-- constrained to the three approved names. NULL means excluded, which is also
-- the default for any channel nobody has decided about.
ALTER TABLE sales_channels ADD COLUMN IF NOT EXISTS canonical text;

-- Dropped and re-added so the set of approved names can change in one place.
ALTER TABLE sales_channels DROP CONSTRAINT IF EXISTS sales_channels_canonical_approved;
ALTER TABLE sales_channels ADD CONSTRAINT sales_channels_canonical_approved
  CHECK (canonical IS NULL OR canonical IN ('Fastrr Checkout', 'Online Store', 'Draft Orders'));

-- The three approved channels and their spellings. Mirrors DEFAULT_ALLOWED in
-- lib/metrics/sales-channel.ts; a test fails if the two drift.
--
-- 'web' is seeded included = false. It is what sourceName reports for a
-- storefront order AND for everything written through the Admin API, so a
-- `web` row counting as Online Store would admit internal offline sales. It
-- was previously seeded `true`, which made these views count it; no order in
-- 36 months of history has ever carried it, so closing it changes no figure.
INSERT INTO sales_channels (channel, label, included, canonical, note) VALUES
  ('online store',         'Online Store',    true,  'Online Store',    'The storefront'),
  ('shopify online store', 'Online Store',    true,  'Online Store',    'Alternate spelling'),
  ('fastrr checkout',      'Fastrr Checkout', true,  'Fastrr Checkout', 'The checkout in front of the storefront'),
  ('fastrr',               'Fastrr Checkout', true,  'Fastrr Checkout', 'Alternate spelling'),
  ('fastrr by shiprocket', 'Fastrr Checkout', true,  'Fastrr Checkout', 'Alternate spelling'),
  ('shiprocket checkout',  'Fastrr Checkout', true,  'Fastrr Checkout', 'Alternate spelling'),
  ('draft orders',         'Draft Orders',    true,  'Draft Orders',    'Genuine Shopify Draft Orders'),
  -- Excluded on purpose, and listed so the decision survives rather than
  -- looking like an omission. canonical NULL is what excludes them.
  ('web',                     'Online Store', false, NULL, 'Ambiguous: storefront AND Admin API. Not evidence.'),
  ('airth admin dashboard',   'Admin tool',   false, NULL, 'Internal tool that writes offline sales into Shopify'),
  ('shiprocket smart cart',   'Shiprocket',   false, NULL, 'A Shiprocket product, not the fastrr checkout'),
  ('shiprocket smart address','Shiprocket',   false, NULL, 'A Shiprocket product, not a sales channel')
ON CONFLICT (channel) DO NOTHING;

-- The one approved change to a row that may already exist, applied once.
--
-- Shopify has reported the Fastrr checkout as 'airth fastrr checkout' since
-- about 14 Nov 2026, and the business owner confirmed on 27 Nov 2026 that it is
-- the same approved channel. The row may already be there, disabled: the
-- dashboard creates one the first time its switch is touched, and a seed that
-- does nothing on conflict would leave it disabled and every order under it
-- uncounted. So this enables it — but only while `canonical` is NULL, which is
-- what "the approved mapping has not been applied to this row" looks like.
-- Once applied, a later decision made in the dashboard (its switch never
-- writes `canonical`) is left alone by every deploy after it. The
-- migration-safety test holds both halves of that.
INSERT INTO sales_channels (channel, label, included, canonical, note) VALUES
  ('airth fastrr checkout', 'Fastrr Checkout', true, 'Fastrr Checkout', 'Shopify renamed the Fastrr checkout to this around 14 Nov 2026; approved 27 Nov 2026')
ON CONFLICT (channel) DO UPDATE
  SET included   = true,
      canonical  = EXCLUDED.canonical,
      label      = EXCLUDED.label,
      note       = EXCLUDED.note,
      updated_at = now()
  WHERE sales_channels.canonical IS NULL;

-- NOTE: ON CONFLICT DO NOTHING means the lines above change nothing on a
-- database that already has these rows. A database seeded before this edit
-- still has ('web', included = true) and may be missing ('draft orders'). The
-- correcting statements are deliberately NOT run here, because changing
-- production channel settings is a separate, approved decision:
--
--   UPDATE sales_channels SET included = false WHERE channel = 'web';   -- DONE 2026-11-08
--
-- And `canonical` is NULL on every pre-existing row, because ADD COLUMN cannot
-- backfill. Until it is filled, eligibility still rests on `included` alone --
-- which is why the views below are unchanged. Making `canonical` authoritative
-- is a separate, approved migration, and it is these two statements plus the
-- view change:
--
--   UPDATE sales_channels SET canonical = 'Fastrr Checkout'
--    WHERE channel IN ('fastrr checkout','fastrr','fastrr by shiprocket','shiprocket checkout','airth fastrr checkout');
--   UPDATE sales_channels SET canonical = 'Online Store'
--    WHERE channel IN ('online store','shopify online store');
--   UPDATE sales_channels SET canonical = 'Draft Orders' WHERE channel = 'draft orders';
--
-- then replacing `s.included` with `s.included AND s.canonical IS NOT NULL` in
-- each _counted view. Running the view change BEFORE the backfill would drop
-- every channelled month to zero, so the order matters.

-- Backfills the label for rows seeded before the column existed.
UPDATE sales_channels SET label = initcap(channel) WHERE label = '';

-- The inclusion rule, written once.
--
-- Every read goes through one of these views rather than repeating the
-- predicate, because the last time this logic lived in several places the
-- Overview and Order Geography disagreed by ₹10.25L on one day and neither
-- was obviously the wrong one.
--
-- A LEFT JOIN rather than IN (...) so that a channel missing from
-- sales_channels and a channel present with included = false are both excluded
-- by the same expression, instead of by two predicates that have to agree.
--
-- Dropped and recreated rather than CREATE OR REPLACE. Each selects `t.*`,
-- which is expanded once when the view is made, so a column added to one of
-- these tables later lands before `counted` and changes the view's column
-- order — and CREATE OR REPLACE refuses that, failing the migration with a
-- message about renaming a view column that says nothing about the cause.
-- daily_rollup reads the first of these, so it is dropped first and rebuilt
-- further down this file.
DROP VIEW IF EXISTS daily_rollup;
DROP VIEW IF EXISTS commerce_daily_counted;
DROP VIEW IF EXISTS order_geo_daily_counted;
DROP VIEW IF EXISTS geo_daily_counted;
DROP VIEW IF EXISTS traffic_daily_counted;

CREATE VIEW commerce_daily_counted AS
SELECT c.*, (c.channel = '' OR s.channel IS NOT NULL) AS counted
FROM commerce_daily c
LEFT JOIN sales_channels s ON s.channel = c.channel AND s.included;

CREATE VIEW order_geo_daily_counted AS
SELECT o.*, (o.channel = '' OR s.channel IS NOT NULL) AS counted
FROM order_geo_daily o
LEFT JOIN sales_channels s ON s.channel = o.channel AND s.included;

CREATE VIEW geo_daily_counted AS
SELECT g.*, (g.channel = '' OR s.channel IS NOT NULL) AS counted
FROM geo_daily g
LEFT JOIN sales_channels s ON s.channel = g.channel AND s.included;

CREATE VIEW traffic_daily_counted AS
SELECT t.*, (t.channel = '' OR s.channel IS NOT NULL) AS counted
FROM traffic_daily t
LEFT JOIN sales_channels s ON s.channel = t.channel AND s.included;

-- Reads filter on the channel, so it is worth indexing.
CREATE INDEX IF NOT EXISTS commerce_daily_channel_idx  ON commerce_daily  (channel, date DESC);
CREATE INDEX IF NOT EXISTS order_geo_daily_channel_idx ON order_geo_daily (channel, date DESC);
CREATE INDEX IF NOT EXISTS geo_daily_channel_idx       ON geo_daily       (channel, date DESC);
CREATE INDEX IF NOT EXISTS traffic_daily_channel_idx   ON traffic_daily   (channel, date DESC);

-- One row, continuously overwritten. Realtime data has no history worth keeping
-- and storing every 30-second poll would bloat the table for no analytical gain.
CREATE TABLE IF NOT EXISTS realtime_snapshot (
  id            integer     PRIMARY KEY DEFAULT 1,
  payload       jsonb       NOT NULL,
  captured_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT realtime_snapshot_singleton CHECK (id = 1)
);

-- Aggregate checkout funnel counts, bucketed by minute. Deliberately holds no
-- customer identifiers: no name, phone, email, address, cart ID, or order ID.
CREATE TABLE IF NOT EXISTS checkout_events (
  bucket      timestamptz NOT NULL,
  stage       text        NOT NULL,
  count       integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, stage)
);

CREATE INDEX IF NOT EXISTS checkout_events_bucket_idx ON checkout_events (bucket DESC);

CREATE TABLE IF NOT EXISTS news_items (
  url           text        PRIMARY KEY,
  title         text        NOT NULL,
  source        text        NOT NULL DEFAULT '',
  summary       text        NOT NULL DEFAULT '',
  topic         text        NOT NULL DEFAULT '',
  published_at  timestamptz,
  fetched_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS news_items_published_idx ON news_items (published_at DESC NULLS LAST);

-- Powers the Data health screen: what ran, when, and what broke.
CREATE TABLE IF NOT EXISTS sync_runs (
  id            bigserial   PRIMARY KEY,
  connector     text        NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  status        text        NOT NULL DEFAULT 'running',  -- running | ok | partial | failed | skipped
  rows_written  integer     NOT NULL DEFAULT 0,
  duration_ms   integer,
  error         text
);

CREATE INDEX IF NOT EXISTS sync_runs_connector_idx ON sync_runs (connector, started_at DESC);

-- The dashboard's primary read. One row per day with every source joined,
-- so the overview screen is a single indexed scan rather than six queries.
-- Dropped first: CREATE OR REPLACE cannot reorder or rename a view's columns,
-- and this definition adds revenue_source. A view holds no data, so this is safe.
--
-- ---------------------------------------------------------------------------
-- Why this is a view and not a materialised one
--
-- Materialising it was the obvious next step and it is the wrong one. The
-- commerce side reads commerce_daily_counted, whose whole purpose is that
-- editing sales_channels changes every screen on the next page load. A
-- materialised copy would freeze that until something refreshed it, which is
-- precisely the behaviour the channel column was added to remove.
--
-- A staleness check would reconcile the two, and on Neon over HTTP each query
-- is its own request — so the extra round trip to ask whether the copy is
-- current costs more than the joins it would save. Fewer round trips beats
-- cheaper queries here, and this is already one round trip.
--
-- So the joins were made cheaper instead. Five scans became three: both
-- commerce sources come out of one pass over commerce_daily_counted, and both
-- ad platforms out of one pass over platform_daily, which is the largest table
-- involved and was being read twice. Nothing is cached and nothing can go
-- stale.
CREATE VIEW daily_rollup AS
SELECT
  d.date,
  -- Shopify is the designated source of orders and revenue, preferred rather
  -- than required: when it has no row for a date Shiprocket stands in, so an
  -- outage degrades the number's provenance instead of reporting zero revenue
  -- on a day that plainly had sales. revenue_source says which was used.
  --
  -- Shopify rather than Shiprocket because it is the only system that can see
  -- the sales channel. An internal admin tool writes offline sales into
  -- Shopify, and those orders reach Shiprocket carrying the integration's
  -- name rather than the channel's — so Shiprocket cannot tell a showroom
  -- sale from a website one, and its revenue figure includes both.
  --
  -- The test is whether Shopify has a row at all, not whether its total is
  -- above zero. A day whose every order came from an excluded channel has a
  -- Shopify row and a qualifying total of zero, and zero is the answer; were
  -- it to fall through to Shiprocket, a pure showroom day would report the
  -- showroom's takings as online revenue.
  CASE WHEN c.has_shopify    THEN c.shopify_orders
       WHEN c.has_shiprocket THEN c.shiprocket_orders
       ELSE 0 END                             AS orders,
  CASE WHEN c.has_shopify    THEN c.shopify_revenue
       WHEN c.has_shiprocket THEN c.shiprocket_revenue
       ELSE 0 END                             AS revenue,
  CASE WHEN c.has_shopify    THEN 'shopify'
       WHEN c.has_shiprocket THEN 'shiprocket'
       ELSE 'none' END                        AS revenue_source,
  -- Cancellations follow revenue's provenance. Shopify now supplies the value
  -- as well as the count: it zeroes a cancelled order's current total, so the
  -- amount is taken from the total as placed. Previously only Shiprocket knew
  -- what a cancellation was worth.
  CASE WHEN c.has_shopify    THEN c.shopify_cancelled
       WHEN c.has_shiprocket THEN c.shiprocket_cancelled
       ELSE 0 END                             AS cancelled,
  CASE WHEN c.has_shopify    THEN c.shopify_cancelled_revenue
       WHEN c.has_shiprocket THEN c.shiprocket_cancelled_revenue
       ELSE 0 END                             AS cancelled_revenue,
  -- Returns and RTO stay with Shiprocket, which is the only system that sees
  -- what happened to a parcel after it shipped.
  COALESCE(c.shiprocket_returned, 0)          AS returned,
  COALESCE(c.shiprocket_returned_revenue, 0)  AS returned_revenue,
  COALESCE(s.sessions, 0)                     AS sessions,
  COALESCE(a.meta_spend, 0) + COALESCE(a.google_spend, 0) AS spend,
  COALESCE(a.meta_spend, 0)                   AS meta_spend,
  COALESCE(a.meta_verified_revenue, 0)        AS meta_verified_revenue,
  COALESCE(a.meta_verified_orders, 0)         AS meta_verified_orders,
  COALESCE(a.meta_clicks, 0)                  AS meta_clicks,
  COALESCE(a.meta_impressions, 0)             AS meta_impressions,
  COALESCE(a.google_spend, 0)                 AS google_spend,
  COALESCE(a.google_verified_revenue, 0)      AS google_verified_revenue,
  COALESCE(a.google_verified_orders, 0)       AS google_verified_orders,
  COALESCE(a.google_clicks, 0)                AS google_clicks,
  COALESCE(a.google_impressions, 0)           AS google_impressions
FROM (
  SELECT date FROM commerce_daily
  UNION SELECT date FROM sessions_daily
  UNION SELECT date FROM platform_daily
) d
-- Both commerce sources in one pass.
--
-- The channel filter is applied by FILTER rather than by WHERE, so a day whose
-- every order came from an excluded channel keeps its row and reports zero
-- instead of disappearing and letting the provenance fall through to a source
-- that cannot see a channel.
--
-- `has_` is a plain COUNT with no channel filter: it answers "did this source
-- report at all", which is a different question from "did any of it count",
-- and conflating the two is what the paragraph above is about.
LEFT JOIN (
  SELECT date,
         COUNT(*) FILTER (WHERE source = 'shiprocket') > 0 AS has_shiprocket,
         COUNT(*) FILTER (WHERE source = 'shopify')    > 0 AS has_shopify,
         COALESCE(SUM(orders)            FILTER (WHERE source = 'shiprocket' AND counted), 0) AS shiprocket_orders,
         COALESCE(SUM(revenue)           FILTER (WHERE source = 'shiprocket' AND counted), 0) AS shiprocket_revenue,
         COALESCE(SUM(cancelled)         FILTER (WHERE source = 'shiprocket' AND counted), 0) AS shiprocket_cancelled,
         COALESCE(SUM(cancelled_revenue) FILTER (WHERE source = 'shiprocket' AND counted), 0) AS shiprocket_cancelled_revenue,
         COALESCE(SUM(returned)          FILTER (WHERE source = 'shiprocket' AND counted), 0) AS shiprocket_returned,
         COALESCE(SUM(returned_revenue)  FILTER (WHERE source = 'shiprocket' AND counted), 0) AS shiprocket_returned_revenue,
         COALESCE(SUM(orders)            FILTER (WHERE source = 'shopify' AND counted), 0) AS shopify_orders,
         COALESCE(SUM(revenue)           FILTER (WHERE source = 'shopify' AND counted), 0) AS shopify_revenue,
         COALESCE(SUM(cancelled)         FILTER (WHERE source = 'shopify' AND counted), 0) AS shopify_cancelled,
         COALESCE(SUM(cancelled_revenue) FILTER (WHERE source = 'shopify' AND counted), 0) AS shopify_cancelled_revenue
  FROM commerce_daily_counted
  WHERE source IN ('shiprocket', 'shopify')
  GROUP BY date
) c ON c.date = d.date
LEFT JOIN sessions_daily s
  ON s.date = d.date
-- Both ad platforms in one pass. platform_daily is the largest table this view
-- touches and it was being scanned twice, once per platform, for figures that
-- sit side by side on the same row.
LEFT JOIN (
  SELECT date,
         SUM(spend)            FILTER (WHERE platform = 'meta')   AS meta_spend,
         SUM(verified_revenue) FILTER (WHERE platform = 'meta')   AS meta_verified_revenue,
         SUM(verified_orders)  FILTER (WHERE platform = 'meta')   AS meta_verified_orders,
         SUM(clicks)           FILTER (WHERE platform = 'meta')   AS meta_clicks,
         SUM(impressions)      FILTER (WHERE platform = 'meta')   AS meta_impressions,
         SUM(spend)            FILTER (WHERE platform = 'google') AS google_spend,
         SUM(verified_revenue) FILTER (WHERE platform = 'google') AS google_verified_revenue,
         SUM(verified_orders)  FILTER (WHERE platform = 'google') AS google_verified_orders,
         SUM(clicks)           FILTER (WHERE platform = 'google') AS google_clicks,
         SUM(impressions)      FILTER (WHERE platform = 'google') AS google_impressions
  FROM platform_daily
  WHERE platform IN ('meta', 'google')
  GROUP BY date
) a ON a.date = d.date;

-- Regional ad delivery, by location of presence — where people actually were
-- when they saw the ad, not where the campaign was configured to target.
-- Kept separate from geo_daily: that table joins GA4 sessions to commerce
-- orders, whereas this is ad spend. Merging them would imply a session/order
-- relationship to spend that does not exist at this grain.
CREATE TABLE IF NOT EXISTS platform_geo_daily (
  date          date        NOT NULL,
  platform      text        NOT NULL,   -- 'meta' | 'google'
  region        text        NOT NULL DEFAULT '',
  country_code  text        NOT NULL DEFAULT '',
  spend         numeric(14,2) NOT NULL DEFAULT 0,
  impressions   bigint      NOT NULL DEFAULT 0,
  clicks        bigint      NOT NULL DEFAULT 0,
  synced_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, platform, region)
);

CREATE INDEX IF NOT EXISTS platform_geo_daily_date_idx ON platform_geo_daily (date DESC, platform);

-- Search terms and keywords. Answers "which queries are we paying for that
-- never convert" — the cheapest waste to find in a search account.
--
-- `kind` separates the two: 'keyword' is what you chose to bid on, 'search_term'
-- is what a person actually typed. They are different questions and must not be
-- summed together.
CREATE TABLE IF NOT EXISTS search_terms_daily (
  date          date        NOT NULL,
  platform      text        NOT NULL DEFAULT 'google',
  kind          text        NOT NULL,   -- 'keyword' | 'search_term'
  campaign_id   text        NOT NULL DEFAULT '',
  campaign_name text        NOT NULL DEFAULT '',
  term          text        NOT NULL DEFAULT '',
  match_type    text        NOT NULL DEFAULT '',
  spend         numeric(14,2) NOT NULL DEFAULT 0,
  impressions   bigint      NOT NULL DEFAULT 0,
  clicks        bigint      NOT NULL DEFAULT 0,
  -- Google's own conversion count, kept for reference. NOT verified revenue:
  -- it uses Google's attribution model, not commerce reconciliation.
  google_conversions numeric(12,2) NOT NULL DEFAULT 0,
  synced_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, platform, kind, campaign_id, term, match_type)
);

CREATE INDEX IF NOT EXISTS search_terms_daily_date_idx ON search_terms_daily (date DESC, kind);

-- Shared credential tokens.
--
-- Some platforms issue short-lived tokens in exchange for a login, and rate-limit
-- the login endpoint hard. Shiprocket blocks the account outright after a few
-- attempts ("User blocked due to too many failed login attempts").
--
-- An in-process cache is not enough: every serverless cold start begins with an
-- empty one, so a busy period means many simultaneous logins and a blocked
-- account. Storing the token here means all instances share one, and a login
-- happens only when it has genuinely expired.
CREATE TABLE IF NOT EXISTS connector_tokens (
  platform    text        PRIMARY KEY,
  token       text        NOT NULL,
  expires_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- News gains a topic, a state, and a relevance score.
-- Added separately so an existing news_items table is upgraded rather than
-- dropped; the migration is idempotent either way.
ALTER TABLE news_items ADD COLUMN IF NOT EXISTS state text;
ALTER TABLE news_items ADD COLUMN IF NOT EXISTS relevance integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS news_items_state_idx ON news_items (state, published_at DESC);
CREATE INDEX IF NOT EXISTS news_items_relevance_idx ON news_items (relevance DESC, published_at DESC);

-- How many outlets ran a story. Kept because breadth of coverage is a signal:
-- eight outlets on a competitor launch matters more than one.
ALTER TABLE news_items ADD COLUMN IF NOT EXISTS coverage integer NOT NULL DEFAULT 1;

-- Stable identifier for the underlying event rather than the article.
-- Deduplicating within a single crawl left the table accumulating one row per
-- crawl for the same story; keying on the event makes a re-crawl an update.
ALTER TABLE news_items ADD COLUMN IF NOT EXISTS story_key text;

-- Rows predating story keys are exactly the duplicates this replaces, so they
-- are cleared rather than backfilled. News is re-crawled continuously; nothing
-- of value is lost.
DELETE FROM news_items WHERE story_key IS NULL;

-- The identity of a news row is the story, not the article that carried it.
--
-- The table was keyed by url while the upsert resolved conflicts on story_key,
-- so the two disagreed whenever a feed re-titled a piece: the new story key
-- found no conflict, the insert proceeded, and the old url rejected it on the
-- primary key. The nightly crawl failed on precisely the articles that changed.
--
-- Written as plain statements rather than a guarded DO block because the
-- migration runner splits on semicolons and cannot see inside dollar quoting.
-- Re-running drops and recreates the key on a small table, which is cheap.
DROP INDEX IF EXISTS news_items_story_key_idx;

DELETE FROM news_items a USING news_items b
  WHERE a.story_key = b.story_key AND a.ctid < b.ctid;

ALTER TABLE news_items ALTER COLUMN story_key SET NOT NULL;

ALTER TABLE news_items DROP CONSTRAINT IF EXISTS news_items_pkey;

ALTER TABLE news_items ADD CONSTRAINT news_items_pkey PRIMARY KEY (story_key);

-- Superseded by the primary key above, which ON CONFLICT (story_key) now uses.
DROP INDEX IF EXISTS news_items_story_key_uniq;

-- Consecutive authentication failures per connector.
--
-- A circuit breaker, because the alternative has now happened: Shiprocket
-- stopped accepting its password on 4 September and every path that wanted
-- data kept asking — twenty-three nightly runs, twenty-six manual backfills,
-- and a fresh login on every dashboard visit where the data was half an hour
-- stale. Shiprocket blocks an account after a handful of failed logins, so the
-- retries did not just fail; they kept the account locked and made the
-- password look wrong when it was not.
--
-- Backing off is not enough on its own. The point is to stop entirely after a
-- few failures and wait for a person, because nothing an automated retry can
-- do will fix a credential.
CREATE TABLE IF NOT EXISTS connector_auth_failures (
  platform    text        PRIMARY KEY,
  failures    integer     NOT NULL DEFAULT 0,
  last_error  text,
  last_at     timestamptz NOT NULL DEFAULT now()
);

-- Daily air quality per zone.
--
-- The demand driver behind an air purifier business, and the one external
-- signal worth collecting before any other: it is measured, free, historical,
-- and city-level, which is more than can be said for weather or social.
--
-- Keyed by zone rather than city because air is measured over an area while
-- orders arrive from a shipping district. lib/metrics/air-zones.ts maps one to
-- the other and records where the model genuinely cannot tell two places apart.
--
-- Mean and peak are both kept. A day averaging 90 with a spike to 300 is not
-- the same day as one flat at 90 — the mean is what people breathed, the peak
-- is what they noticed and what the news reported.
CREATE TABLE IF NOT EXISTS air_quality_daily (
  date       date NOT NULL,
  zone       text NOT NULL,
  state      text NOT NULL DEFAULT '',
  pm25_mean  numeric(7,2),
  pm25_peak  numeric(7,2),
  pm10_mean  numeric(7,2),
  category   text,
  synced_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, zone)
);

CREATE INDEX IF NOT EXISTS air_quality_daily_date_idx ON air_quality_daily (date);

-- Failed sign-in attempts, counted on the server.
--
-- The count used to live only in a signed cookie in the visitor's own browser.
-- The signature stopped anyone forging a lower number, but deleting the cookie
-- reset it to zero — so a limit of ten became no limit at all for anyone who
-- cleared it between tries.
--
-- `client` is a salted hash of the requesting address, never the address
-- itself. Rate limiting needs to recognise a repeat caller; it does not need to
-- know who they are, and storing that would be retaining personal data for no
-- reason.
CREATE TABLE IF NOT EXISTS login_attempts (
  client     text        PRIMARY KEY,
  attempts   integer     NOT NULL DEFAULT 0,
  first_at   timestamptz NOT NULL DEFAULT now(),
  last_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS login_attempts_last_at_idx ON login_attempts (last_at);

-- Cross-instance coordination for scheduled and on-demand syncs.
--
-- An in-process guard is not enough: every serverless instance has its own
-- memory, so ten instances run ten simultaneous syncs. Claiming a job here
-- makes the check atomic across all of them.
CREATE TABLE IF NOT EXISTS sync_state (
  job                   text        PRIMARY KEY,
  last_attempt_at       timestamptz,
  last_success_at       timestamptz,
  consecutive_failures  integer     NOT NULL DEFAULT 0,
  last_error            text
);

-- ---------------------------------------------------------------------------
-- How each zone's orders respond to its air, measured once a day.
--
-- Both figures used to be computed on every page load of the spike tracker.
-- That meant reading the whole of air_quality_daily and the whole of
-- geo_daily — unbounded by any date range, because a zone's response is drawn
-- from everything stored, not from the days on screen — and then running 108
-- statistical tests in JavaScript before the first pixel. It is the single
-- most expensive thing the dashboard did, it produced the same answer every
-- time, and it ran again for every reader.
--
-- It is a property of a zone measured over years. It changes when a day of
-- data arrives, which is once a day, so it is computed in the sync and read
-- from here.
--
-- Both the same-day effect and the best lag live in one row because they are
-- two readings of one relationship, computed from the same two inputs. Split
-- across two tables they could be written at different times and disagree
-- about which days they had seen.
CREATE TABLE IF NOT EXISTS zone_air_response (
  zone              text        PRIMARY KEY,
  -- Same-day: were orders above their monthly median more often when the air
  -- was worse? Controlled within calendar month.
  gap_points        numeric(7,2) NOT NULL DEFAULT 0,
  z                 numeric(7,2) NOT NULL DEFAULT 0,
  observations      integer      NOT NULL DEFAULT 0,
  -- The lag that fitted best, and null when no lag cleared the corrected bar.
  -- Null is a result, not a gap: most zones have no measurable lead, and
  -- storing zero would read as "responds the same day".
  lag               integer,
  lag_gap_points    numeric(7,2),
  lag_z             numeric(7,2),
  lag_observations  integer,
  lags_searched     integer,
  -- The window the measurement covers, so a stale row can be recognised as
  -- stale rather than merely believed.
  measured_through  date,
  computed_at       timestamptz NOT NULL DEFAULT now()
);

-- air_quality_daily is keyed (date, zone), which serves "what was the air on
-- this date" and not "this zone's whole history" — the shape every one of
-- these measurements needs.
CREATE INDEX IF NOT EXISTS air_quality_daily_zone_idx ON air_quality_daily (zone, date);

-- The zone measurements join order geography on lower(city), so the planner
-- needs an index on that expression. Without it the join is a sequential scan
-- over every row the table holds, which is the two years the measurement is
-- deliberately drawn from.
CREATE INDEX IF NOT EXISTS order_geo_daily_lower_city_idx ON order_geo_daily (lower(city), date);
CREATE INDEX IF NOT EXISTS geo_daily_lower_city_idx ON geo_daily (lower(city), date);

-- A lease, as distinct from a throttle.
--
-- last_attempt_at answers "was one started recently", which stops a stampede
-- and nothing else: once the interval passes a second run may start while the
-- first is still going, and cron/all claims with an interval of zero, so it
-- excludes nothing at all. There has never been mutual exclusion here.
--
-- held_until answers "is one running now". A caller takes it for a bounded
-- period and clears it on the way out; if the function is killed the lease
-- expires on its own, so a crash costs a short wait rather than a stuck job.
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS held_until timestamptz;

-- Who holds it, so only that holder can let go.
--
-- held_until alone is not mutual exclusion. If A's lease expires while A is
-- still working, B takes it — and A, finishing later, would clear a lease it
-- no longer owns and let C in beside B. A release that does not prove
-- ownership can hand the lock to two writers at once.
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS held_by text;

-- ---------------------------------------------------------------------------
-- The historical rebuild's own state, so it does not live in a browser tab
--
-- Re-fetching three years of Shopify history is about 36 months of work and a
-- serverless function is stopped at 60 seconds, so it has to be a queue rather
-- than a loop. Keeping the queue in the database is what makes it survive a
-- closed laptop: any worker -- the dashboard, the chained invocation, or the
-- scheduled cron picking up the pieces -- reads the same cursor and claims the
-- same way.
--
-- Nothing here touches Shopify. The rebuild READS Shopify and writes only to
-- this database; lib/http/read-only.ts enforces that on the way out.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS rebuild_jobs (
  id            text        PRIMARY KEY,
  -- queued -> running -> done, with paused and cancelled as operator choices
  -- and failed when no month landed at all.
  --
  -- Constrained rather than documented: a typo in a status would otherwise
  -- make a job that no worker will ever pick up and no screen will explain.
  status        text        NOT NULL DEFAULT 'queued'
                CONSTRAINT rebuild_jobs_status_check
                CHECK (status IN ('queued', 'running', 'paused', 'done', 'failed', 'cancelled')),
  from_month    text        NOT NULL,
  to_month      text        NOT NULL,
  -- What to re-fetch. One row per connector keeps the job honest about scope
  -- rather than implying it rebuilds everything.
  connector     text        NOT NULL DEFAULT 'commerce',
  /*
   * Whether each month is checked against Shopify after it is written.
   *
   * Stored on the job rather than passed per request, because the worker that
   * finishes the run may not be the one that started it -- it could be a cron
   * invocation hours later, and a setting held in a browser would be gone.
   */
  verify        boolean     NOT NULL DEFAULT true,
  note          text        NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rebuild_months (
  job_id        text        NOT NULL REFERENCES rebuild_jobs(id) ON DELETE CASCADE,
  -- 'YYYY-MM'. Text rather than a date because the unit of work is the month.
  month         text        NOT NULL,
  /*
   * pending -> running -> reconciled | written | disagreed | failed
   *
   * Four terminal states, because collapsing any two of them loses the thing
   * an operator needs to know:
   *
   *   reconciled  written, and all four tables agree with Shopify
   *   written     written, and NOT checked -- either the connector has nothing
   *               to reconcile against, or the check itself did not run
   *   disagreed   written, and something does not add up
   *   failed      not written; the attempt did not complete
   *
   * `disagreed` is deliberately not `failed`: the write may be perfectly good
   * and it is the agreement that is in question, which needs a person rather
   * than another attempt. `written` is deliberately not `reconciled`: a month
   * whose verification was skipped or errored has not been shown to be right,
   * and calling it reconciled is the precise false pass this table exists to
   * prevent.
   */
  status        text        NOT NULL DEFAULT 'pending'
                CONSTRAINT rebuild_months_status_check
                CHECK (status IN ('pending', 'running', 'reconciled', 'written', 'disagreed', 'failed')),
  attempts      integer     NOT NULL DEFAULT 0,
  rows_written  integer     NOT NULL DEFAULT 0,
  -- Held by whichever worker claimed the month, and until when. An expired
  -- lease is how a month interrupted mid-flight becomes claimable again
  -- without anybody intervening.
  lease_until   timestamptz,
  lease_token   text,
  /*
   * All four reporting dimensions, separately.
   *
   * A month must not count as reconciled because commerce_daily matches
   * Shopify while its geography or traffic totals still disagree -- that is
   * exactly how the current historical discrepancy went unnoticed for two
   * years. Null means not checked.
   */
  commerce_ok   boolean,
  pincode_ok    boolean,
  city_ok       boolean,
  traffic_ok    boolean,
  -- Shopify's own figures for the month, kept so a disagreement can be read
  -- without re-crawling, and so the rebuild's own history is auditable.
  shopify_orders  integer,
  shopify_revenue numeric(14,2),
  stored_orders   integer,
  stored_revenue  numeric(14,2),
  /*
   * How much of the month Shopify could not place or attribute.
   *
   * An order with no shipping address still counts: it is written to the
   * ('', '') city bucket rather than dropped, which is why the geography
   * tables can be compared to the ledger by equality at all. One with no UTM
   * is written to the ('', '') source bucket for the same reason.
   *
   * Recorded because "bucketed" and "handled" are not the same thing. A month
   * where four hundred orders have no city reconciles perfectly and is still
   * a month whose geography screen is mostly one unnamed row, and nobody
   * should have to go and find that out. These do NOT fail a month: missing
   * address data is Shopify's, not a fault in the rebuild.
   */
  unplaced_orders     integer,
  unattributed_orders integer,
  detail        text        NOT NULL DEFAULT '',
  started_at    timestamptz,
  finished_at   timestamptz,
  PRIMARY KEY (job_id, month)
);

-- Added after the table, for a database that already has the earlier version.
ALTER TABLE rebuild_months ADD COLUMN IF NOT EXISTS unplaced_orders integer;
ALTER TABLE rebuild_months ADD COLUMN IF NOT EXISTS unattributed_orders integer;

-- The claim query orders by month within a job and filters on status and
-- availability, so this is the index it wants.
CREATE INDEX IF NOT EXISTS rebuild_months_claim_idx
  ON rebuild_months (job_id, status, month);

-- ---------------------------------------------------------------------------
-- A restore point, so a rebuild is reversible
--
-- Re-running a month is idempotent, so a rebuild cannot double a figure. What
-- it CAN do is replace a month's rows with worse ones -- a Shopify response
-- that was short, a rule that turns out to be wrong -- and redeploying the
-- previous code does not put the old rows back, because the rows are data and
-- the deploy is code.
--
-- So the range is copied before it is touched. One row per table per snapshot,
-- holding that table's rows for the range as a JSON array: for a single month
-- that is four rows and a few hundred kilobytes, which is nothing next to
-- being able to undo the pilot.
--
-- NOT a backup of the database. It covers the four reporting tables over one
-- date range, which is exactly what a rebuild writes. Whole-database recovery
-- is the database provider's branch and point-in-time restore, and this does
-- not replace either.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rebuild_snapshots (
  id          text        NOT NULL,
  job_id      text,
  from_month  text        NOT NULL,
  to_month    text        NOT NULL,
  -- One of the four reporting tables. Constrained, because a restore does a
  -- deletion by this name and a typo must not be able to reach another table.
  table_name  text        NOT NULL
              CONSTRAINT rebuild_snapshots_table_check
              CHECK (table_name IN ('commerce_daily', 'order_geo_daily', 'geo_daily', 'traffic_daily')),
  -- Every row of that table whose date falls in the range, as it was.
  rows        jsonb       NOT NULL DEFAULT '[]'::jsonb,
  row_count   integer     NOT NULL DEFAULT 0,
  note        text        NOT NULL DEFAULT '',
  taken_at    timestamptz NOT NULL DEFAULT now(),
  restored_at timestamptz,
  PRIMARY KEY (id, table_name)
);

ALTER TABLE rebuild_snapshots DROP CONSTRAINT IF EXISTS rebuild_snapshots_table_check;
ALTER TABLE rebuild_snapshots ADD CONSTRAINT rebuild_snapshots_table_check
  CHECK (table_name IN ('commerce_daily', 'order_geo_daily', 'geo_daily', 'traffic_daily'));

CREATE INDEX IF NOT EXISTS rebuild_snapshots_taken_idx ON rebuild_snapshots (taken_at DESC);

-- ---------------------------------------------------------------------------
-- The status constraints, asserted rather than assumed
--
-- CREATE TABLE IF NOT EXISTS has a trap in it: if either table already exists
-- -- from an earlier run of this schema, before these CHECKs were written --
-- the CREATE is skipped in full and the constraint is silently absent. The
-- same trap closes on any future change to the allowed statuses: edit the
-- CREATE TABLE above and nothing happens, because the table exists.
--
-- Dropped and re-added by name, which is idempotent and cannot skip. An
-- invalid status would otherwise produce a month no worker claims and no
-- screen explains, which is the kind of fault that gets diagnosed by reading
-- rows by hand.
-- ---------------------------------------------------------------------------
ALTER TABLE rebuild_jobs DROP CONSTRAINT IF EXISTS rebuild_jobs_status_check;
ALTER TABLE rebuild_jobs ADD CONSTRAINT rebuild_jobs_status_check
  CHECK (status IN ('queued', 'running', 'paused', 'done', 'failed', 'cancelled'));

ALTER TABLE rebuild_months DROP CONSTRAINT IF EXISTS rebuild_months_status_check;
ALTER TABLE rebuild_months ADD CONSTRAINT rebuild_months_status_check
  CHECK (status IN ('pending', 'running', 'reconciled', 'written', 'disagreed', 'failed'));
