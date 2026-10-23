/**
 * The schema, run against a real Postgres.
 *
 * Every other test in this repo checks TypeScript. This one checks the SQL, by
 * building the whole schema in an in-process Postgres and querying it — which
 * is the only thing that can catch the failure this project keeps producing: a
 * query that runs perfectly and returns the wrong number.
 *
 * Two bugs turned up the first time it ran, neither of which any amount of
 * reading had found:
 *
 *   - The schema could not build a database from scratch. daily_rollup reads
 *     commerce_daily.cancelled_revenue, and that column was added by an ALTER
 *     two hundred lines further down the file. It only ever worked because
 *     every database it had been run against already had the column from an
 *     earlier version. A view expands `SELECT c.*` once, when it is created,
 *     so a column added after it is invisible until something recreates it.
 *   - The old schema had the same ordering problem, which is how the first one
 *     was found: the "before" database would not build either.
 *
 * PGlite is Postgres 18 compiled to WebAssembly. It is a devDependency and
 * nothing in production imports it.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";

const ZONE = process.env.TZ ?? "(unset)";

const schema = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8");

/** Exactly how scripts/migrate.mjs splits the file, so this tests what runs. */
const statements = schema
  .split(/;\s*$/m)
  .map((statement) => statement.trim())
  .filter(
    (statement) =>
      statement.length > 0 && !statement.split("\n").every((line) => line.trim().startsWith("--")),
  );

type Db = { exec(sql: string): Promise<unknown>; query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

let db: Db | null = null;
let unavailable = "";

async function build(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const fresh = (await new PGlite()) as unknown as Db;
  for (const [index, statement] of statements.entries()) {
    try {
      await fresh.exec(statement);
    } catch (error) {
      const first = statement.split("\n").find((line) => line.trim() && !line.trim().startsWith("--"));
      throw new Error(
        `statement ${index + 1} failed — ${first?.slice(0, 90)}\n  ${(error as Error).message}`,
      );
    }
  }
  return fresh;
}

before(async () => {
  try {
    db = await build();
  } catch (error) {
    // A missing devDependency must skip rather than fail: the suite has to run
    // on a clone that has not installed them.
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      unavailable = "@electric-sql/pglite is not installed";
      return;
    }
    throw error;
  }
});

const sql = () => {
  assert.ok(db, unavailable || "no database");
  return db;
};

const one = async (query: string, params: unknown[] = []) => (await sql().query(query, params)).rows[0];

test(`[${ZONE}] the schema builds a database from scratch`, (t) => {
  if (unavailable) return t.skip(unavailable);
  // `before` did the building; reaching here means all of it applied.
  assert.ok(statements.length > 50, `expected the whole schema, parsed ${statements.length}`);
});

test(`[${ZONE}] re-running the whole schema changes nothing`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // It runs on every deploy, so a statement that fails the second time would
  // break the build of an unchanged codebase.
  for (const statement of statements) {
    await sql().exec(statement);
  }
});

test(`[${ZONE}] the schema re-runs over data only the final keys allow`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The test the one above should have been, and the bug it let through.
  //
  // Re-running the schema on an empty database proves nothing about a key that
  // was widened: every row still satisfies the narrow version. schema.sql held
  // two primary keys for order_geo_daily — the old (date, source, state, city,
  // pincode) and then the widened one with the channel — and applied top to
  // bottom it narrowed the key on every run before widening it again. That
  // works exactly once. The first sync after the widening wrote one pincode on
  // one day under two channels, and from then on every deploy failed with
  // "could not create unique index", on a database whose data was perfectly
  // correct.
  //
  // So the rows below are deliberately unique only under the keys as they
  // finally stand. Any future statement that narrows a key will fail here
  // rather than on the next deploy.
  const db = await build();                       // a database at the current schema
  await db.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2026-10-01','shopify','online store',          6,  60000),
      ('2026-10-01','shopify','airth admin dashboard', 2,1000000);
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
      ('2026-10-01','shopify','Maharashtra','Mumbai','400001','online store',          6,  60000),
      ('2026-10-01','shopify','Maharashtra','Mumbai','400001','airth admin dashboard', 2,1000000);
    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue) VALUES
      ('2026-10-01','Maharashtra','Mumbai','',                    300, 0,       0),
      ('2026-10-01','Maharashtra','Mumbai','online store',          0, 6,   60000),
      ('2026-10-01','Maharashtra','Mumbai','airth admin dashboard', 0, 2, 1000000);
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue) VALUES
      ('2026-10-01','facebook','paid_social','c1','','',                      400, 0,       0),
      ('2026-10-01','facebook','paid_social','c1','','online store',            0, 6,   60000),
      ('2026-10-01','facebook','paid_social','c1','','airth admin dashboard',   0, 2, 1000000);
  `);

  for (const [index, statement] of statements.entries()) {
    try {
      await db.exec(statement);
    } catch (error) {
      const first = statement.split("\n").find((line) => line.trim() && !line.trim().startsWith("--"));
      assert.fail(
        `statement ${index + 1} cannot be re-applied once the tables hold real rows:\n` +
          `  ${first?.slice(0, 90)}\n  ${(error as Error).message}`,
      );
    }
  }
});

test(`[${ZONE}] only the allowed channels reach a total`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  await sql().exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2026-10-01', 'shopify', 'online store',          6,   60000),
      ('2026-10-01', 'shopify', 'fastrr checkout',       4,   40000),
      ('2026-10-01', 'shopify', 'airth admin dashboard', 2, 1000000),
      ('2026-10-01', 'shiprocket', '',                  10,   99000)
  `);

  assert.deepEqual(
    await one(`SELECT orders, revenue::float AS revenue, revenue_source
               FROM daily_rollup WHERE date = '2026-10-01'`),
    { orders: 10, revenue: 100000, revenue_source: "shopify" },
    "the admin tool's ₹10L must not be in the day's revenue",
  );
});

test(`[${ZONE}] a row written before the channel existed is still counted`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The decision recorded in the migration. These rows were filtered before
  // they were written, so excluding them as unknown would erase the history
  // the change was made to protect.
  await sql().exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue)
    VALUES ('2025-01-15', 'shopify', '', 4, 40000)
  `);
  assert.deepEqual(
    await one(`SELECT orders, revenue::float AS revenue FROM daily_rollup WHERE date = '2025-01-15'`),
    { orders: 4, revenue: 40000 },
  );
});

test(`[${ZONE}] changing the list changes the totals with no re-sync`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The whole point of storing the channel. Nothing is re-ingested between
  // these two reads; only a row in sales_channels changes.
  await sql().exec(
    `INSERT INTO sales_channels (channel, label, included)
     VALUES ('airth admin dashboard', 'Admin tool', true)
     ON CONFLICT (channel) DO UPDATE SET included = true`,
  );
  assert.deepEqual(
    await one(`SELECT orders, revenue::float AS revenue FROM daily_rollup WHERE date = '2026-10-01'`),
    { orders: 12, revenue: 1100000 },
    "turning a channel on must be visible immediately",
  );

  await sql().exec(`UPDATE sales_channels SET included = false WHERE channel = 'airth admin dashboard'`);
  assert.deepEqual(
    await one(`SELECT orders, revenue::float AS revenue FROM daily_rollup WHERE date = '2026-10-01'`),
    { orders: 10, revenue: 100000 },
    "and so must turning it off",
  );
});

test(`[${ZONE}] a day of nothing but showroom sales reports zero, not Shiprocket's total`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The reason the rollup filters with FILTER rather than WHERE. A WHERE would
  // drop this day from the Shopify aggregate entirely, and the provenance
  // would fall through to Shiprocket — which counts offline sales, because
  // Shiprocket cannot see a channel. The day would report ₹3L of showroom
  // takings as online revenue.
  await sql().exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2026-09-09', 'shopify',    'airth admin dashboard', 3, 300000),
      ('2026-09-09', 'shiprocket', '',                      3, 300000)
  `);
  assert.deepEqual(
    await one(`SELECT orders, revenue::float AS revenue, revenue_source
               FROM daily_rollup WHERE date = '2026-09-09'`),
    { orders: 0, revenue: 0, revenue_source: "shopify" },
  );
});

test(`[${ZONE}] every screen's own query agrees with the rollup`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Two screens disagreeing about one day is always a bug, and it has happened
  // — Order Geography said ₹10.86L for a day the Overview said ₹60.6K. Each of
  // these is the query the screen actually runs.
  await sql().exec(`
    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue) VALUES
      ('2026-10-01', 'Maharashtra', 'Mumbai', '',                      300, 0,       0),
      ('2026-10-01', 'Maharashtra', 'Mumbai', 'online store',            0, 6,   60000),
      ('2026-10-01', 'Maharashtra', 'Mumbai', 'airth admin dashboard',   0, 2, 1000000);
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue) VALUES
      ('2026-10-01', 'facebook', 'paid_social', 'c1', '', '',                      400, 0,       0),
      ('2026-10-01', 'facebook', 'paid_social', 'c1', '', 'online store',            0, 6,   60000),
      ('2026-10-01', 'facebook', 'paid_social', 'c1', '', 'airth admin dashboard',   0, 2, 1000000);
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
      ('2026-10-01', 'shopify', 'Maharashtra', 'Mumbai', '400001', 'online store',          6,   60000),
      ('2026-10-01', 'shopify', 'Maharashtra', 'Mumbai', '400001', 'airth admin dashboard', 2, 1000000);
  `);

  // geo(): sessions come from GA4 and have no channel, so they are summed over
  // every row; orders only over the channels that count.
  assert.deepEqual(
    await one(`SELECT SUM(sessions)::int AS sessions,
                 COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int   AS orders,
                 COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float AS revenue
               FROM geo_daily_counted WHERE date = '2026-10-01' GROUP BY date, state, city`),
    { sessions: 300, orders: 6, revenue: 60000 },
    "CVR & Geography",
  );

  assert.deepEqual(
    await one(`SELECT SUM(sessions)::int AS sessions,
                 COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int   AS orders,
                 COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float AS revenue
               FROM traffic_daily_counted WHERE date = '2026-10-01'
               GROUP BY date, source, medium, campaign, landing_page`),
    { sessions: 400, orders: 6, revenue: 60000 },
    "Traffic Center",
  );

  assert.deepEqual(
    await one(`SELECT SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
               FROM order_geo_daily_counted
               WHERE date = '2026-10-01' AND source = 'shopify' AND counted
               GROUP BY date, state, city, pincode`),
    { orders: 6, revenue: 60000 },
    "Order Geography",
  );

  // commerceTotals(), which the geography screen checks itself against. These
  // two disagreeing is what sets the self-repair running.
  assert.deepEqual(
    await one(`SELECT SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
               FROM commerce_daily_counted
               WHERE date = '2026-10-01' AND source = 'shopify' AND counted`),
    { orders: 10, revenue: 100000 },
    "the ledger the drift check reads",
  );

  // zoneOrders(), whose join matches on lower(city).
  assert.deepEqual(
    await one(
      `SELECT SUM(o.orders)::int AS orders FROM order_geo_daily_counted o
       JOIN unnest($1::text[], $2::text[]) AS m(city, zone) ON lower(o.city) = m.city
       WHERE o.date = '2026-10-01' AND o.counted`,
      [["mumbai"], ["Mumbai"]],
    ),
    { orders: 6 },
    "the air-quality zone join",
  );
});

test(`[${ZONE}] the clears each touch only their own half of a shared row`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // geo_daily holds GA4 sessions and commerce orders. Before the channel
  // column they shared a row, and those rows still exist. A sync reloading a
  // range must retire its own columns without destroying the other sync's —
  // which may be years of history nothing is about to refetch.
  await sql().exec(`
    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue)
    VALUES ('2024-03-03', 'Delhi', 'Delhi', '', 250, 7, 70000)
  `);

  // Exactly what clearSharedColumns runs for the commerce sync.
  await sql().exec(`
    UPDATE geo_daily SET orders = 0, revenue = 0
      WHERE channel = '' AND (orders <> 0 OR revenue <> 0)
        AND date BETWEEN '2024-03-01'::date AND '2024-03-31'::date
  `);
  assert.deepEqual(
    await one(`SELECT sessions::int AS sessions, orders, revenue::float AS revenue
               FROM geo_daily WHERE date = '2024-03-03'`),
    { sessions: 250, orders: 0, revenue: 0 },
    "the commerce clear must leave GA4's sessions alone",
  );

  // And dropEmptyRows must not take this row, because it still holds sessions.
  await sql().exec(`
    DELETE FROM geo_daily
     WHERE sessions = 0 AND orders = 0 AND revenue = 0
       AND date BETWEEN '2024-03-01'::date AND '2024-03-31'::date
  `);
  assert.equal(
    (await sql().query(`SELECT 1 FROM geo_daily WHERE date = '2024-03-03'`)).rows.length,
    1,
    "a row that still carries sessions is not empty",
  );
});

test(`[${ZONE}] Shiprocket stands in only when Shopify reported nothing`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The fallback that kept the dashboard populated through a three-week
  // Shiprocket outage, in the other direction. A day Shopify never answered
  // for must still show its sales, with revenue_source saying where from —
  // otherwise an outage reads as a day of no trade.
  await sql().exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, cancelled, cancelled_revenue, returned, returned_revenue)
    VALUES ('2026-08-08', 'shiprocket', '', 8, 80000, 1, 9000, 2, 18000)
  `);
  assert.deepEqual(
    await one(`SELECT orders, revenue::float AS revenue, revenue_source,
                      cancelled, cancelled_revenue::float AS cancelled_revenue,
                      returned, returned_revenue::float AS returned_revenue
               FROM daily_rollup WHERE date = '2026-08-08'`),
    {
      orders: 8, revenue: 80000, revenue_source: "shiprocket",
      cancelled: 1, cancelled_revenue: 9000, returned: 2, returned_revenue: 18000,
    },
  );

  // And returns stay with Shiprocket even on a day Shopify did answer, because
  // it is the only system that sees what happened to a parcel after it shipped.
  assert.deepEqual(
    await one(`SELECT returned, returned_revenue::float AS returned_revenue, revenue_source
               FROM daily_rollup WHERE date = '2026-10-01'`),
    { returned: 0, returned_revenue: 0, revenue_source: "shopify" },
  );
});

test(`[${ZONE}] the live poll's query answers even when nothing is stored yet`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // One query returning the snapshot and the last sync together, because this
  // is the ten-second poll and a second round trip here is paid six times a
  // minute forever.
  //
  // The shape is the risk. Written the obvious way — selecting from
  // realtime_snapshot and joining sync_state — it returns no rows at all
  // before the first snapshot is written, and the live panel would read as
  // broken on a fresh database rather than as "nothing live yet".
  const query = `
    SELECT r.payload, r.captured_at, s.last_success_at
    FROM (SELECT 1 AS k) one
    LEFT JOIN realtime_snapshot r ON r.id = 1
    LEFT JOIN sync_state s ON s.job = 'freshness'
  `;

  let rows = (await sql().query(query)).rows;
  assert.equal(rows.length, 1, "must return a row with both tables empty");
  assert.equal(rows[0].captured_at, null);
  assert.equal(rows[0].last_success_at, null);

  // A sync has run, but no live snapshot has been captured.
  await sql().exec(`
    INSERT INTO sync_state (job, last_success_at) VALUES ('freshness', now())
    ON CONFLICT (job) DO UPDATE SET last_success_at = now()
  `);
  rows = (await sql().query(query)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].captured_at, null, "still no snapshot");
  assert.ok(rows[0].last_success_at, "but the sync time is there");

  // Both present.
  await sql().exec(`
    INSERT INTO realtime_snapshot (id, payload, captured_at)
    VALUES (1, '{"ga4":{"available":true}}'::jsonb, now())
    ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, captured_at = now()
  `);
  rows = (await sql().query(query)).rows;
  assert.equal(rows.length, 1);
  assert.ok(rows[0].captured_at);
  assert.ok(rows[0].last_success_at);

  // And it must never return more than one row, whatever is in sync_state —
  // the poll reads rows[0] and extra jobs must not multiply it.
  await sql().exec(`
    INSERT INTO sync_state (job, last_success_at) VALUES ('news', now()), ('repair-geography:a:b', now())
    ON CONFLICT (job) DO NOTHING
  `);
  assert.equal((await sql().query(query)).rows.length, 1, "other sync jobs must not duplicate the row");
});

test(`[${ZONE}] the two screens cannot disagree on totals by construction`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The invariant, held in SQL rather than asserted in prose. Both screens read
  // the same stored orders, so whatever else differs, these two aggregations
  // must agree — and where they do not, the difference has to be visible
  // rather than averaged away.
  await sql().exec(`DELETE FROM commerce_daily; DELETE FROM order_geo_daily;`);
  await sql().exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2026-11-01','shopify','online store', 14, 35401);
    -- Geography written the way it was before the clear existed: the same
    -- orders under two spellings of one city, which is the defect this test
    -- is here to catch returning.
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
      ('2026-11-01','shopify','Uttar Pradesh','Noida','201304','online store', 14, 35401),
      ('2026-11-01','shopify','Uttar Pradesh','Dadri','201304','online store', 14, 35401);
  `);

  const ledger = await one(`SELECT SUM(orders)::int AS o, SUM(revenue)::float AS r
    FROM commerce_daily_counted WHERE source='shopify' AND counted`);
  const geo = await one(`SELECT SUM(orders)::int AS o, SUM(revenue)::float AS r
    FROM order_geo_daily_counted WHERE source='shopify' AND counted`);

  assert.equal(ledger.o, 14, "the ledger is the authoritative side");
  assert.equal(geo.o, 28, "and the duplicated geography is detectably wrong");
  // The point: the gap is computable from stored data alone, with no Shopify
  // call, which is what lets it be checked continuously instead of audited.
  assert.equal(Number(geo.o) - Number(ledger.o), 14);
});

test(`[${ZONE}] a refund-era row shows a revenue gap and no order gap`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The second failure shape, which needs a different sentence on screen: the
  // order counts are right and only the money is high, because those rows were
  // written before refunds were subtracted.
  await sql().exec(`DELETE FROM commerce_daily; DELETE FROM order_geo_daily;`);
  await sql().exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue)
      VALUES ('2026-11-02','shopify','', 10, 90000);          -- net of a 10k refund
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue)
      VALUES ('2026-11-02','shopify','MH','Mumbai','400001','', 10, 100000);  -- gross
  `);
  const ledger = await one(`SELECT SUM(orders)::int AS o, SUM(revenue)::float AS r FROM commerce_daily_counted WHERE counted`);
  const geo = await one(`SELECT SUM(orders)::int AS o, SUM(revenue)::float AS r FROM order_geo_daily_counted WHERE counted`);
  assert.equal(Number(geo.o) - Number(ledger.o), 0, "order counts agree");
  assert.equal(Number(geo.r) - Number(ledger.r), 10000, "only revenue differs");
});
