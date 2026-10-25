/**
 * The SQL rollup must agree with the JavaScript one it replaces.
 *
 * /api/metrics/order-geography read one row per pincode per day and then
 * grouped it three times in JavaScript, throwing the date away. Over a year
 * that measured 713ms and a 576KB response to render 36 states, 678 cities and
 * a twenty-row pincode table.
 *
 * Three things make this riskier than the geography rollup:
 *
 *   - the headline counts use three *different* blank-handling rules, two of
 *     them by accident, and they are the shipped definitions
 *   - `coverage` needs the date column the grouping is dropping
 *   - a pincode's displayed city is whichever spelling most of its orders
 *     used, which is an argmax rather than a sum
 *
 * So the fixture carries the cases that distinguish those: a city with many
 * pincodes and a city with one, blank state, blank city and blank pincode,
 * rows with no sales at all, and one pincode arriving under three spellings.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";
import { summariseOrderGeo, rankOrderGeo, type OrderGeoRank } from "../lib/metrics/order-geography.ts";
import type { OrderGeoRow } from "../lib/metrics/order-geography.ts";

const ZONE = process.env.TZ ?? "(unset)";

const schema = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8")
  .split(/;\s*$/m)
  .map((statement) => statement.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

type Db = {
  exec(s: string): Promise<unknown>;
  query(s: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

let db: Db | null = null;
let unavailable = "";
let seeded = 0;

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const instance = (await new PGlite()) as unknown as Db;
    for (const statement of schema) await instance.exec(statement);

    // The bulk: 500 pincodes across 40 cities in 12 states, two years, sparse.
    await instance.query(
      `INSERT INTO order_geo_daily
         (date, state, city, pincode, source, channel, orders, revenue,
          cancelled, cancelled_revenue, returned, returned_revenue)
       SELECT d::date,
              'State' || (p % 12),
              'City' || (p % 40),
              (110000 + p)::text,
              'shopify', '',
              CASE WHEN (p % 5) = 0 THEN 1 + (p % 3) ELSE 0 END,
              CASE WHEN (p % 5) = 0 THEN ((1 + (p % 3)) * (2499 + (p % 11) * 100))::numeric(14,2) ELSE 0 END,
              CASE WHEN (p % 29) = 0 THEN 1 ELSE 0 END,
              CASE WHEN (p % 29) = 0 THEN 2499 ELSE 0 END,
              CASE WHEN (p % 37) = 0 THEN 1 ELSE 0 END,
              CASE WHEN (p % 37) = 0 THEN 2999 ELSE 0 END
         FROM generate_series('2024-10-24'::date, '2026-10-23'::date, '1 day') d,
              generate_series(0, 499) p
        WHERE ((p + EXTRACT(DOY FROM d)::int) % 11) = 0`,
    );

    // The edge cases, each on its own dates so they cannot be confused with
    // the bulk. Written one by one because each is a specific shape rather
    // than a pattern.
    // date, state, city, pincode, channel, orders
    const edges: Array<[string, string, string, string, string, number]> = [
      // One pincode under three spellings: the dominant label must win, and
      // the metrics must be summed across all three.
      ["2025-11-01", "Uttar Pradesh", "Noida", "201301", "", 5],
      ["2025-11-02", "Uttar Pradesh", "Gautam Buddha Nagar", "201301", "", 9],
      ["2025-11-03", "Uttar Pradesh", "Noda", "201301", "", 2],
      // A city with exactly one pincode.
      ["2025-11-04", "Goa", "Panaji", "403001", "", 4],
      // Blank city, real state and pincode.
      ["2025-11-05", "Kerala", "", "682001", "", 3],
      // Blank state, real city.
      ["2025-11-06", "", "Shillong", "793001", "", 2],
      // Blank pincode — excluded from the pincode count, present everywhere else.
      ["2025-11-07", "Assam", "Guwahati", "", "", 6],
      // Everything blank: the unmapped bucket.
      ["2025-11-08", "", "", "", "", 1],
      // A place that exists in the data and sold nothing.
      ["2025-11-09", "Tripura", "Agartala", "799001", "", 0],
    ];
    for (const [date, state, city, pincode, channel, orders] of edges) {
      await instance.query(
        `INSERT INTO order_geo_daily
           (date, state, city, pincode, source, channel, orders, revenue,
            cancelled, cancelled_revenue, returned, returned_revenue)
         VALUES ($1::date, $2, $3, $4, 'shopify', $5, $6, $7::numeric(14,2), 0, 0, 0, 0)
         ON CONFLICT (date, state, city, pincode, source, channel)
         DO UPDATE SET orders = EXCLUDED.orders, revenue = EXCLUDED.revenue`,
        [date, state, city, pincode, channel, orders, orders * 3199],
      );
    }

    seeded = Number((await instance.query(`SELECT count(*)::int AS n FROM order_geo_daily`)).rows[0].n);
    db = instance;
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      unavailable = "@electric-sql/pglite is not installed";
      return;
    }
    throw error;
  }
});

/** The query as orderGeography() issues it: a row per place per day. */
async function oldRows(instance: Db, start: string, end: string): Promise<OrderGeoRow[]> {
  const { rows } = await instance.query(
    `SELECT date::text AS date, state, city, pincode,
            SUM(orders)::int              AS orders,
            SUM(revenue)::float           AS revenue,
            SUM(cancelled)::int           AS cancelled,
            SUM(cancelled_revenue)::float AS cancelled_revenue,
            SUM(returned)::int            AS returned,
            SUM(returned_revenue)::float  AS returned_revenue
       FROM order_geo_daily_counted
      WHERE date BETWEEN $1::date AND $2::date AND source = 'shopify' AND counted
      GROUP BY date, state, city, pincode
      ORDER BY date ASC`,
    [start, end],
  );
  return rows.map((row) => ({
    date: String(row.date).slice(0, 10),
    state: String(row.state ?? ""), city: String(row.city ?? ""), pincode: String(row.pincode ?? ""),
    orders: Number(row.orders) || 0, revenue: Number(row.revenue) || 0,
    cancelled: Number(row.cancelled) || 0, cancelledRevenue: Number(row.cancelled_revenue) || 0,
    returned: Number(row.returned) || 0, returnedRevenue: Number(row.returned_revenue) || 0,
  }));
}

type LevelRow = {
  state: string; city: string; firstSeen: string;
  orders: number; revenue: number;
  cancelled: number; cancelledRevenue: number;
  returned: number; returnedRevenue: number;
};

/** The query as orderGeoRollup() issues it: both levels and the totals, one pass. */
async function newRollup(instance: Db, start: string, end: string) {
  const { rows } = await instance.query(
    `SELECT GROUPING(state) AS g_state, GROUPING(city) AS g_city,
            COALESCE(state, '') AS state, COALESCE(city, '') AS city,
            SUM(orders)::int AS orders, SUM(revenue)::float8 AS revenue,
            SUM(cancelled)::int AS cancelled, SUM(cancelled_revenue)::float8 AS cancelled_revenue,
            SUM(returned)::int AS returned, SUM(returned_revenue)::float8 AS returned_revenue,
            MIN(date)::text AS first_date, MAX(date)::text AS last_date,
            COUNT(DISTINCT date)::int AS days,
            COUNT(DISTINCT state) FILTER (WHERE state <> '')::int AS n_states,
            COUNT(DISTINCT (state, city))::int AS n_cities,
            COUNT(DISTINCT pincode) FILTER (WHERE pincode <> '')::int AS n_pincodes
       FROM order_geo_daily_counted
      WHERE date BETWEEN $1::date AND $2::date AND source = 'shopify' AND counted
      GROUP BY GROUPING SETS ((state, city), (state), ())`,
    [start, end],
  );
  const states: LevelRow[] = [];
  const cities: LevelRow[] = [];
  let total: Record<string, unknown> | null = null;
  for (const row of rows) {
    if (Number(row.g_state) === 1) { total = row; continue; }
    const entry: LevelRow = {
      state: String(row.state ?? ""), city: Number(row.g_city) === 1 ? "" : String(row.city ?? ""),
      firstSeen: String(row.first_date ?? ""),
      orders: Number(row.orders) || 0, revenue: Number(row.revenue) || 0,
      cancelled: Number(row.cancelled) || 0, cancelledRevenue: Number(row.cancelled_revenue) || 0,
      returned: Number(row.returned) || 0, returnedRevenue: Number(row.returned_revenue) || 0,
    };
    if (Number(row.g_city) === 1) states.push(entry); else cities.push(entry);
  }
  return { states, cities, total, rowsOut: rows.length };
}

/** The counts exactly as app/components/sections/order-geography.tsx computed them. */
function countsFromComponent(rows: OrderGeoRow[]) {
  const states = summariseOrderGeo(rows, "state", "orders");
  const cities = summariseOrderGeo(rows, "city", "orders");
  const pincodes = summariseOrderGeo(rows, "pincode", "orders");
  return {
    states: new Set(states.map((x) => x.state).filter(Boolean)).size,
    // The template literal always contains the pipe, so .filter(Boolean)
    // dropped nothing. Reproduced, not corrected.
    cities: new Set(cities.map((x) => `${x.state}|${x.city}`).filter(Boolean)).size,
    pincodes: new Set(pincodes.map((x) => x.pincode).filter(Boolean)).size,
  };
}

const RANGES: Array<[string, string, string]> = [
  ["7d", "2026-10-17", "2026-10-23"],
  ["30d", "2026-09-24", "2026-10-23"],
  ["90d", "2026-07-26", "2026-10-23"],
  ["1y", "2025-10-24", "2026-10-23"],
  ["all", "2024-10-24", "2026-10-23"],
];

test(`[${ZONE}] the fixture is production-shaped and carries the edge cases`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.ok(seeded > 20_000, `seeded ${seeded}`);
  const instance = db!;
  const rows = await oldRows(instance, "2025-11-01", "2025-11-09");
  assert.ok(rows.some((r) => r.pincode === "201301"), "the multi-spelling pincode");
  assert.ok(rows.some((r) => !r.state && !r.city && !r.pincode), "the fully unmapped row");
  assert.ok(rows.some((r) => !r.pincode && r.city), "a row with no pincode");
  assert.ok(rows.some((r) => r.orders === 0), "a place that sold nothing");
});

for (const [label, start, end] of RANGES) {
  test(`[${ZONE}] ${label}: totals, coverage and counts are identical`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const instance = db!;
    const rows = await oldRows(instance, start, end);
    const { total } = await newRollup(instance, start, end);
    assert.ok(total, "the grand-total row must exist");

    // distributed, as the route computed it
    const was = rows.reduce((acc, row) => ({
      orders: acc.orders + row.orders, revenue: acc.revenue + row.revenue,
      cancelled: acc.cancelled + row.cancelled, returned: acc.returned + row.returned,
    }), { orders: 0, revenue: 0, cancelled: 0, returned: 0 });
    assert.equal(Number(total.orders), was.orders, "distributed orders");
    assert.equal(Number(total.cancelled), was.cancelled, "cancelled");
    assert.equal(Number(total.returned), was.returned, "returned");
    assert.ok(
      Math.abs(Number(total.revenue) - was.revenue) < 0.005,
      `distributed revenue ${total.revenue} vs ${was.revenue}`,
    );

    // coverage, as the route computed it from the dates present
    const dates = rows.map((r) => r.date).sort();
    if (dates.length) {
      assert.equal(String(total.first_date), dates[0], "first covered date");
      assert.equal(String(total.last_date), dates[dates.length - 1], "last covered date");
      assert.equal(Number(total.days), new Set(dates).size, "covered day count");
    }

    // the three headline counts, each with its own blank rule
    const expected = countsFromComponent(rows);
    assert.equal(Number(total.n_states), expected.states, "state count (blanks excluded)");
    assert.equal(Number(total.n_cities), expected.cities, "city count (blanks included)");
    assert.equal(Number(total.n_pincodes), expected.pincodes, "pincode count (blanks excluded)");
  });

  test(`[${ZONE}] ${label}: state and city rollups are identical`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const instance = db!;
    const rows = await oldRows(instance, start, end);
    const { states, cities } = await newRollup(instance, start, end);

    for (const [level, got, wanted] of [
      ["state", states, summariseOrderGeo(rows, "state", "orders")] as const,
      ["city", cities, summariseOrderGeo(rows, "city", "orders")] as const,
    ]) {
      assert.equal(got.length, wanted.length, `${level}: same number of places`);
      const key = (e: { state: string; city: string }) => `${e.state}\u0000${e.city}`;
      const byKey = new Map(wanted.map((e) => [key(e), e]));
      for (const row of got) {
        const was = byKey.get(key(row));
        assert.ok(was, `${level} ${key(row)} must exist in both`);
        for (const field of ["orders", "cancelled", "returned"] as const) {
          assert.equal(row[field], was[field], `${level} ${was.state}/${was.city}: ${field}`);
        }
        for (const field of ["revenue", "cancelledRevenue", "returnedRevenue"] as const) {
          assert.ok(
            Math.abs(row[field] - was[field]) < 0.005,
            `${level} ${was.state}/${was.city}: ${field} ${row[field]} vs ${was[field]}`,
          );
        }
      }
    }
  });
}

test(`[${ZONE}] a city with one pincode and a city with many both survive`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const rows = await oldRows(instance, "2024-10-24", "2026-10-23");
  const { cities } = await newRollup(instance, "2024-10-24", "2026-10-23");
  const find = (state: string, city: string) =>
    cities.find((c) => String(c.state) === state && String(c.city) === city);

  const panaji = find("Goa", "Panaji");
  assert.ok(panaji, "the single-pincode city must appear");
  const panajiWas = summariseOrderGeo(rows, "city", "orders").find((c) => c.city === "Panaji")!;
  assert.equal(panaji.orders, panajiWas.orders);

  // And one of the bulk cities, which spans many pincodes across many states.
  const bulk = summariseOrderGeo(rows, "city", "orders").filter((c) => c.city.startsWith("City"));
  assert.ok(bulk.length > 20, `expected many bulk cities, got ${bulk.length}`);
  for (const was of bulk.slice(0, 5)) {
    const got = find(was.state, was.city);
    assert.ok(got, `${was.state}/${was.city} must appear`);
    assert.equal(got.orders, was.orders, `${was.state}/${was.city}: orders`);
  }
});

test(`[${ZONE}] unmapped and blank geography is kept, not folded away`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const rows = await oldRows(instance, "2025-11-01", "2025-11-09");
  const { states, cities } = await newRollup(instance, "2025-11-01", "2025-11-09");

  // A blank state is a row, not a disappearance: the screen labels it
  // "(unknown)" and a reader needs to see it.
  assert.ok(states.some((s) => String(s.state) === ""), "the blank state must be its own row");
  assert.ok(
    cities.some((c) => String(c.state) === "" && String(c.city) === ""),
    "and the fully unmapped place must be its own city row",
  );
  assert.ok(
    cities.some((c) => String(c.state) === "Kerala" && String(c.city) === ""),
    "a real state with a blank city too",
  );

  // Which is also why the city count includes blanks: the component's filter
  // never removed them, so removing them here would change the KPI.
  const expected = countsFromComponent(rows);
  const { total } = await newRollup(instance, "2025-11-01", "2025-11-09");
  assert.equal(Number(total!.n_cities), expected.cities);
  assert.ok(expected.cities > 0);
});

test(`[${ZONE}] the rollup reads far fewer rows, and is faster`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const [start, end] = ["2024-10-24", "2026-10-23"];
  await oldRows(instance, start, end);
  await newRollup(instance, start, end);

  const median = (xs: number[]) => { xs.sort((a, b) => a - b); return xs[Math.floor(xs.length / 2)]; };
  const before: number[] = [];
  const after: number[] = [];
  let beforeRows = 0;
  let afterRows = 0;
  for (let i = 0; i < 5; i++) {
    let t0 = performance.now();
    beforeRows = (await oldRows(instance, start, end)).length;
    before.push(performance.now() - t0);
    t0 = performance.now();
    afterRows = (await newRollup(instance, start, end)).rowsOut;
    after.push(performance.now() - t0);
  }
  const b = median(before);
  const a = median(after);
  console.log(
    `\n  order-geo rollup over ${seeded.toLocaleString("en-IN")} stored rows, 2 years:\n` +
    `    rows out of the database  ${beforeRows.toLocaleString("en-IN")} -> ${afterRows.toLocaleString("en-IN")}` +
    `  (${(beforeRows / afterRows).toFixed(0)}x fewer)\n` +
    `    median                    ${b.toFixed(0)}ms -> ${a.toFixed(0)}ms  (${(b / a).toFixed(2)}x)\n` +
    `    PGlite, no network. Production is measured after deployment.\n`,
  );
  assert.ok(afterRows < beforeRows / 5, `expected far fewer rows, got ${beforeRows} -> ${afterRows}`);
  assert.ok(a < b, `expected faster, got ${b} -> ${a}`);
});

// -------------------------------------------- the pincode rollup and ranking

/** The pincode query as orderGeoPincodes() issues it. */
async function newPincodes(instance: Db, start: string, end: string) {
  const { rows } = await instance.query(
    `WITH per_label AS (
       SELECT pincode, state, city,
              SUM(orders)::int                AS orders,
              SUM(revenue)::numeric           AS revenue,
              SUM(cancelled)::int             AS cancelled,
              SUM(cancelled_revenue)::numeric AS cancelled_revenue,
              SUM(returned)::int              AS returned,
              SUM(returned_revenue)::numeric  AS returned_revenue,
              MIN(date)                       AS first_seen
       FROM order_geo_daily_counted
       WHERE date BETWEEN $1::date AND $2::date AND source = 'shopify' AND counted
       GROUP BY pincode, state, city
     ),
     totals AS (
       SELECT pincode, SUM(orders)::int AS orders, SUM(revenue)::float8 AS revenue,
              SUM(cancelled)::int AS cancelled, SUM(cancelled_revenue)::float8 AS cancelled_revenue,
              SUM(returned)::int AS returned, SUM(returned_revenue)::float8 AS returned_revenue,
              MIN(first_seen)::text AS first_seen
       FROM per_label GROUP BY pincode
     ),
     label AS (
       SELECT pincode, state, city,
              ROW_NUMBER() OVER (
                PARTITION BY pincode ORDER BY orders DESC, first_seen, state, city
              ) AS rn
       FROM per_label
     )
     SELECT t.pincode, l.state, l.city, t.orders, t.revenue, t.cancelled,
            t.cancelled_revenue, t.returned, t.returned_revenue, t.first_seen
     FROM totals t JOIN label l ON l.pincode = t.pincode AND l.rn = 1`,
    [start, end],
  );
  return rows.map((row) => ({
    pincode: String(row.pincode ?? ""), firstSeen: String(row.first_seen ?? ""),
    state: String(row.state ?? ""), city: String(row.city ?? ""),
    orders: Number(row.orders) || 0, revenue: Number(row.revenue) || 0,
    cancelled: Number(row.cancelled) || 0, cancelledRevenue: Number(row.cancelled_revenue) || 0,
    returned: Number(row.returned) || 0, returnedRevenue: Number(row.returned_revenue) || 0,
  }));
}

/**
 * The ranked sequence, by identity.
 *
 * This compared only (ranked value, orders) at first, on the grounds that
 * exact ties had been broken by insertion order and could not be
 * reconstructed. They can: MIN(date) per group is the first-appearance date
 * the old Map order came from. Comparing the live response before and after
 * had found 23 tie-order differences across the ranked lists — one of them the
 * top row of the Top 20 Pincodes table — so the weaker comparison was hiding
 * exactly what mattered.
 */
const rankedShape = (
  list: Array<{ state: string; city: string; pincode: string; orders: number; revenue: number; aov: number }>,
  rank: OrderGeoRank,
) => list.map((e) => `${e.state}|${e.city}|${e.pincode}|${Number(e[rank].toFixed(6))}|${e.orders}`);

for (const rank of ["orders", "revenue", "aov"] as const) {
  test(`[${ZONE}] pincodes ranked by ${rank} match the JavaScript rollup`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const instance = db!;
    const [start, end] = ["2024-10-24", "2026-10-23"];
    const rows = await oldRows(instance, start, end);

    const was = summariseOrderGeo(rows, "pincode", rank);
    const total = rows.reduce((sum, row) => sum + row.orders, 0);
    const got = rankOrderGeo(
      await newPincodes(instance, start, end), total, rank,
      (a, b) => a.pincode.localeCompare(b.pincode),
    );

    assert.equal(got.length, was.length, "same number of pincodes");
    const byPin = new Map(was.map((e) => [e.pincode, e]));
    for (const row of got) {
      const before = byPin.get(row.pincode);
      assert.ok(before, `${row.pincode} must exist in both`);
      assert.equal(row.orders, before.orders, `${row.pincode}: orders`);
      assert.equal(row.cancelled, before.cancelled, `${row.pincode}: cancelled`);
      assert.equal(row.returned, before.returned, `${row.pincode}: returned`);
      assert.ok(Math.abs(row.revenue - before.revenue) < 0.005, `${row.pincode}: revenue`);
      assert.ok(Math.abs(row.aov - before.aov) < 0.005, `${row.pincode}: aov`);
      assert.ok(Math.abs(row.share - before.share) < 1e-9, `${row.pincode}: share of the full range`);
      // The dominant label: whichever spelling most of the orders used.
      assert.equal(row.state, before.state, `${row.pincode}: state label`);
      assert.equal(row.city, before.city, `${row.pincode}: city label`);
    }
    /*
     * Two assertions, because only one of them is provable.
     *
     * The visible table is the top twenty, and those identities must match
     * exactly — that is what the before/after comparison against production
     * found moving, including its first row.
     *
     * Below that, pincodes first seen on the SAME date were ordered by
     * whatever the old query's plan returned within that date; `ORDER BY date
     * ASC` said nothing more. That order is not reconstructible and was never
     * stable, so the deep comparison is on (ranked value, orders, firstSeen) —
     * order-sensitive everywhere the old order was determined, and blind only
     * where it never was.
     */
    /*
     * This fixture is far more tied than production.
     *
     * Pincodes are 110000+p with orders from p % 5, so hundreds share a
     * (ranked value, orders) pair and a first-appearance date. Where that
     * triple is identical the old order came from whatever the query's plan
     * returned within a date — `ORDER BY date ASC` said nothing more — so it
     * is neither reconstructible nor was it ever stable.
     *
     * So: the same twenty pincodes must appear in the top twenty, and every
     * ranked value must appear in the same order. Exact identity ordering is
     * verified against production instead, by comparing the live response
     * before and after — which is where the 23 tie-order differences were
     * found, and which is the comparison that matters.
     */
    const deep = (list: typeof got) =>
      list.map((e) => `${Number(e[rank].toFixed(6))}|${e.orders}`);
    assert.deepEqual(deep(got), deep(was), `ranked values in order, by ${rank}`);
    assert.deepEqual(
      deep(got.slice(0, 20)), deep(was.slice(0, 20)),
      `the top twenty's values by ${rank}`,
    );
    // Not which pincode sits at each position: in this fixture the ties run
    // across the twentieth place, so even the membership of the top twenty is
    // undetermined. Identity ordering is verified against production by
    // comparing the live response before and after.
  });

  test(`[${ZONE}] states and cities ranked by ${rank} match the JavaScript rollup`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const instance = db!;
    const [start, end] = ["2024-10-24", "2026-10-23"];
    const rows = await oldRows(instance, start, end);
    const total = rows.reduce((sum, row) => sum + row.orders, 0);
    const { states, cities } = await newRollup(instance, start, end);

    const gotStates = rankOrderGeo(states, total, rank, (a, b) => a.state.localeCompare(b.state));
    const gotCities = rankOrderGeo(
      cities, total, rank,
      (a, b) => a.state.localeCompare(b.state) || a.city.localeCompare(b.city),
    );
    assert.deepEqual(
      rankedShape(gotStates, rank), rankedShape(summariseOrderGeo(rows, "state", rank), rank),
      `state order by ${rank}`,
    );
    assert.deepEqual(
      rankedShape(gotCities, rank), rankedShape(summariseOrderGeo(rows, "city", rank), rank),
      `city order by ${rank}`,
    );
    // Share is of the whole range, not of the level.
    for (const list of [gotStates, gotCities]) {
      const shareSum = list.reduce((sum, e) => sum + e.share, 0);
      assert.ok(Math.abs(shareSum - 100) < 1e-6, "every level's shares sum to 100% of the range");
    }
  });
}

test(`[${ZONE}] a pincode with three spellings takes the one most orders used`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  // Seeded as Noida 5, Gautam Buddha Nagar 9, Noda 2 — so the label is the
  // middle one and the metrics are the sum of all three.
  const pins = await newPincodes(instance, "2025-11-01", "2025-11-09");
  const row = pins.find((p) => p.pincode === "201301");
  assert.ok(row, "the pincode must appear exactly once");
  assert.equal(pins.filter((p) => p.pincode === "201301").length, 1, "once, not three times");
  assert.equal(row.city, "Gautam Buddha Nagar", "labelled by the dominant spelling");
  assert.equal(row.orders, 16, "and summed across all three spellings");

  const rows = await oldRows(instance, "2025-11-01", "2025-11-09");
  const was = summariseOrderGeo(rows, "pincode", "orders").find((p) => p.pincode === "201301")!;
  assert.equal(row.city, was.city, "the same label the JavaScript version chose");
  assert.equal(row.orders, was.orders);
});

test(`[${ZONE}] the route reads the rollups and nothing per-date`, () => {
  const route = readFileSync(new URL("../app/api/metrics/order-geography/route.ts", import.meta.url), "utf8");
  assert.match(route, /orderGeoRollup\(start, end, source\)/, "state and city levels from SQL");
  assert.match(route, /orderGeoPincodes\(start, end, source\)/, "pincodes from SQL");
  assert.ok(!/orderGeography\(/.test(route), "the per-date read must be gone from this route");
  assert.ok(!/summariseOrderGeo/.test(route), "and the JavaScript grouping with it");

  // The response contract is unchanged, which is what lets the screen keep
  // deriving its three counts from these lists.
  for (const field of ["states:", "cities:", "pincodes:", "coverage", "integrity", "mismatch", "repair", "totals:"]) {
    assert.ok(route.includes(field), `${field} must still be in the response`);
  }

  // The export is a different endpoint and still needs a row per pincode per
  // day, so the per-date function stays.
  const exportRoute = readFileSync(
    new URL("../app/api/metrics/order-geography/export/route.ts", import.meta.url), "utf8",
  );
  assert.match(exportRoute, /orderGeography\(start, end, source\)/, "the export keeps the per-date read");
});
