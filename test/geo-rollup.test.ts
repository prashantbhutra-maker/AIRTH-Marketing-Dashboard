/**
 * The SQL rollup must return what the JavaScript rollup returned.
 *
 * `/api/metrics/geo` read one row per date per place and grouped them in
 * JavaScript, throwing the date away. Over a year that is roughly 150,000 rows
 * to produce 911, measured against production at 1,289ms and 193KB.
 *
 * Moving a sum into SQL is only safe if the sum does not change, so this runs
 * both paths over the same rows and compares them place by place. It also
 * times them, which is the point of the change — but against PGlite, so the
 * number to trust is the ratio and not the milliseconds: there is no network
 * here, and the row transfer the old path pays for in production is a function
 * call in WebAssembly.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";
import { summariseGeo } from "../lib/metrics/geo.ts";
import type { GeoRow, GeoSummary } from "../lib/dashboard/types.ts";

const ZONE = process.env.TZ ?? "(unset)";

/**
 * Scale of the fixture, matched to what production holds.
 *
 * 1,500 places over a year at roughly a third density lands near 150,000 rows,
 * which is the order of magnitude the route's own comment recorded for ninety
 * days scaled up. Stated here rather than buried so the timings below can be
 * read as what they are.
 */
const PLACES = 1_500;
const DAYS = 365;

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

    // One statement, not 150,000 round trips. Revenue varies per place so the
    // revenue sort has something to sort, and every twenty-third place-day
    // carries an order so most rows are sessions-only — which is the real
    // shape: a long tail that browses and never buys.
    await instance.query(
      `INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue)
       SELECT d::date,
              'State' || (p % 38),
              'City' || p,
              '',
              1 + (p % 50),
              CASE WHEN (p % 23) = 0 THEN 1 + (p % 3) ELSE 0 END,
              CASE WHEN (p % 23) = 0 THEN ((1 + (p % 3)) * (999 + (p % 17) * 100))::numeric(14,2) ELSE 0 END
         FROM generate_series('2025-10-24'::date, '2026-10-23'::date, '1 day') d,
              generate_series(0, $1::int - 1) p
        WHERE ((p + EXTRACT(DOY FROM d)::int) % 3) = 0`,
      [PLACES],
    );
    const { rows } = await instance.query(`SELECT count(*)::int AS n FROM geo_daily`);
    seeded = Number(rows[0].n);
    db = instance;
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      unavailable = "@electric-sql/pglite is not installed";
      return;
    }
    throw error;
  }
});

/** The query as lib/sources/postgres.ts geo() issues it, plus the JS rollup. */
async function oldPath(instance: Db, start: string, end: string) {
  const { rows } = await instance.query(
    `SELECT date, state, city,
            SUM(sessions)::bigint                                  AS sessions,
            COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int   AS orders,
            COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float8 AS revenue
       FROM geo_daily_counted
      WHERE date BETWEEN $1::date AND $2::date
      GROUP BY date, state, city
      ORDER BY date ASC`,
    [start, end],
  );
  const geoRows: GeoRow[] = rows.map((row) => ({
    date: String(row.date).slice(0, 10),
    state: String(row.state ?? ""),
    city: String(row.city ?? ""),
    sessions: Number(row.sessions) || 0,
    orders: Number(row.orders) || 0,
    revenue: Number(row.revenue) || 0,
  }));
  return {
    transferred: rows.length,
    cities: summariseGeo(geoRows, "city"),
    states: summariseGeo(geoRows, "state"),
  };
}

/** The query as geoByPlace() issues it. */
async function newPath(instance: Db, start: string, end: string) {
  const { rows } = await instance.query(
    `SELECT GROUPING(city)                                          AS state_level,
            state,
            COALESCE(city, '')                                      AS city,
            SUM(sessions)::bigint                                   AS sessions,
            COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int    AS orders,
            COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float8 AS revenue
       FROM geo_daily_counted
      WHERE date BETWEEN $1::date AND $2::date
      GROUP BY GROUPING SETS ((state, city), (state))
      ORDER BY revenue DESC, state, city`,
    [start, end],
  );
  const cities: GeoSummary[] = [];
  const states: GeoSummary[] = [];
  for (const row of rows) {
    const sessions = Number(row.sessions) || 0;
    const orders = Number(row.orders) || 0;
    const revenue = Number(row.revenue) || 0;
    const entry: GeoSummary = {
      state: String(row.state ?? ""),
      city: Number(row.state_level) === 1 ? "" : String(row.city ?? ""),
      sessions, orders, revenue,
      cvr: null,
      aov: orders ? revenue / orders : 0,
    };
    if (Number(row.state_level) === 1) states.push(entry);
    else cities.push(entry);
  }
  return { transferred: rows.length, cities, states };
}

/** Keyed comparison, so a different tie order is not mistaken for a different sum. */
function byKey(list: GeoSummary[]) {
  return new Map(list.map((e) => [`${e.state}\u0000${e.city}`, e] as const));
}

test(`[${ZONE}] the fixture is the size this change is about`, (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.ok(seeded > 100_000, `expected a production-sized table, seeded ${seeded}`);
});

test(`[${ZONE}] every place totals identically`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const [a, b] = [
    await oldPath(instance, "2025-10-24", "2026-10-23"),
    await newPath(instance, "2025-10-24", "2026-10-23"),
  ];

  for (const [label, oldList, newList] of [
    ["cities", a.cities, b.cities] as const,
    ["states", a.states, b.states] as const,
  ]) {
    assert.equal(newList.length, oldList.length, `${label}: same number of places`);
    const oldBy = byKey(oldList);
    const newBy = byKey(newList);
    assert.deepEqual(
      [...newBy.keys()].sort(), [...oldBy.keys()].sort(),
      `${label}: the same places, named the same way`,
    );
    for (const [key, oldEntry] of oldBy) {
      const newEntry = newBy.get(key)!;
      assert.equal(newEntry.sessions, oldEntry.sessions, `${label} ${key}: sessions`);
      assert.equal(newEntry.orders, oldEntry.orders, `${label} ${key}: orders`);
      // Summed as numeric and cast once, where the old path cast each date's
      // subtotal and added floats. Half a paisa is the tolerance; anything
      // larger is a different sum, not a different rounding.
      assert.ok(
        Math.abs(newEntry.revenue - oldEntry.revenue) < 0.005,
        `${label} ${key}: revenue ${newEntry.revenue} vs ${oldEntry.revenue}`,
      );
      // Both null under T-22. Asserted as equal rather than skipped, so the
      // day one of them starts computing a rate again, this fails.
      assert.equal(newEntry.cvr, oldEntry.cvr, `${label} ${key}: cvr`);
      assert.equal(newEntry.cvr, null, `${label} ${key}: cvr must stay withheld`);
      assert.ok(Math.abs(newEntry.aov - oldEntry.aov) < 0.005, `${label} ${key}: aov`);
    }
  }
});

test(`[${ZONE}] the revenue sort agrees, which is what the screen reads`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const a = await oldPath(instance, "2025-10-24", "2026-10-23");
  const b = await newPath(instance, "2025-10-24", "2026-10-23");

  // The table shows the top twelve by revenue and the trim keeps the top
  // twenty-four, so that prefix is the part whose order is load-bearing.
  const revenues = (list: GeoSummary[]) => list.slice(0, 24).map((e) => e.revenue);
  assert.deepEqual(
    revenues(b.cities), revenues(a.cities),
    "the same revenues in the same order at the head of the city list",
  );
  assert.deepEqual(revenues(b.states), revenues(a.states), "and of the state list");
});

test(`[${ZONE}] the rollup reads far fewer rows, and is faster for it`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const start = "2025-10-24";
  const end = "2026-10-23";

  // Warm both paths, then take the best of three: this is a ratio measurement
  // and the first run pays for plan caching on both sides.
  await oldPath(instance, start, end);
  await newPath(instance, start, end);

  const time = async (run: () => Promise<{ transferred: number }>) => {
    const samples: number[] = [];
    let transferred = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      transferred = (await run()).transferred;
      samples.push(performance.now() - t0);
    }
    return { ms: Math.min(...samples), transferred };
  };

  const before = await time(() => oldPath(instance, start, end));
  const after = await time(() => newPath(instance, start, end));

  const rowsSaved = before.transferred - after.transferred;
  console.log(
    `\n  geo rollup over ${seeded.toLocaleString("en-IN")} stored rows, ${DAYS} days, ${PLACES} places:\n` +
    `    rows out of the database   ${before.transferred.toLocaleString("en-IN")} -> ${after.transferred.toLocaleString("en-IN")}` +
    `  (${(before.transferred / after.transferred).toFixed(0)}x fewer, ${rowsSaved.toLocaleString("en-IN")} saved)\n` +
    `    best of three              ${before.ms.toFixed(0)}ms -> ${after.ms.toFixed(0)}ms` +
    `  (${(before.ms / after.ms).toFixed(2)}x)\n` +
    `    PGlite has no network, so production gains more than this ratio, not less.\n`,
  );

  assert.ok(
    after.transferred < before.transferred / 20,
    `expected at least 20x fewer rows, got ${before.transferred} -> ${after.transferred}`,
  );
  assert.ok(
    after.ms < before.ms,
    `expected the rollup to be faster, got ${before.ms.toFixed(0)}ms -> ${after.ms.toFixed(0)}ms`,
  );
});

test(`[${ZONE}] one round trip, both rollups`, () => {
  const source = readFileSync(new URL("../lib/sources/postgres.ts", import.meta.url), "utf8");
  const fn = source.slice(
    source.indexOf("export async function geoByPlace"),
    source.indexOf("export async function geo("),
  );
  // GROUPING SETS is what makes it one scan and one request. Two queries would
  // be two of each, for the same answer.
  assert.match(fn, /GROUPING SETS \(\(state, city\), \(state\)\)/, "both rollups from one scan");
  assert.equal((fn.match(/await sql`/g) ?? []).length, 1, "and from one query");
  // GROUPING(city), not a NULL check: city is NOT NULL DEFAULT '', so an empty
  // city is a real place and cannot be told from a grouping NULL by value.
  assert.match(fn, /GROUPING\(city\)/, "the rollup level must be read from GROUPING, not from a NULL");

  const route = readFileSync(new URL("../app/api/metrics/geo/route.ts", import.meta.url), "utf8");
  assert.ok(!/summariseGeo/.test(route), "the route must not re-group rows it no longer fetches");
  assert.ok(!/getGeo\(/.test(route), "nor fetch the per-date rows");
});

// ------------------------------------------------------------ T-15: polling

test(`[${ZONE}] the realtime poll is not faster than the data it polls for`, () => {
  const hook = readFileSync(new URL("../lib/dashboard/use-dashboard-data.ts", import.meta.url), "utf8");
  const route = readFileSync(new URL("../app/api/metrics/realtime/route.ts", import.meta.url), "utf8");
  const overview = readFileSync(new URL("../app/components/sections/overview.tsx", import.meta.url), "utf8");

  const poll = Number(/const REALTIME_POLL_MS = ([\d_]+)/.exec(hook)?.[1].replace(/_/g, ""));
  const gate = Number(/const STALE_AFTER_MS = ([\d_]+)/.exec(route)?.[1].replace(/_/g, ""));
  assert.ok(Number.isFinite(poll) && Number.isFinite(gate), "both constants must be readable");

  // The server cannot answer with anything new inside the gate, so a poll much
  // shorter than it buys invocations and no freshness. Half the gate keeps a
  // refresh from waiting a whole cycle to be picked up without asking four
  // times per answer.
  assert.ok(
    poll >= gate / 2,
    `polling every ${poll}ms against a ${gate}ms snapshot gate wastes ${Math.round(gate / poll) - 1} of every ${Math.round(gate / poll)} requests`,
  );
  assert.ok(poll <= gate, `polling every ${poll}ms would let a ${gate}ms-old snapshot go unnoticed`);

  // And the screen must not promise a cadence the gate cannot deliver.
  assert.ok(
    !/refreshes every 10 seconds/i.test(overview),
    "the panel must not claim a 10-second refresh when the snapshot is held for 45",
  );
});

test(`[${ZONE}] the SQL rollup must not resurrect the withheld per-place rate`, () => {
  // This branch was cut before T-22 withheld the per-place conversion rate.
  // The rebase onto it merged with no conflict and no warning, because
  // `number` satisfies `number | null` — so geoByPlace carried on computing
  // orders/sessions for a city while lib/metrics/geo.ts was returning null for
  // the same thing. A faster query that quietly reinstates a withdrawn metric
  // is worse than the slow one it replaced.
  const source = readFileSync(new URL("../lib/sources/postgres.ts", import.meta.url), "utf8");
  const fn = source.slice(
    source.indexOf("export async function geoByPlace"),
    source.indexOf("export async function geo("),
  );
  assert.match(fn, /cvr: null/, "geoByPlace must withhold cvr");
  assert.ok(
    !/cvr: sessions \?/.test(fn),
    "and must not derive it from sessions, whatever the type permits",
  );

  // The two paths have to agree, so neither can drift back on its own.
  const rollup = readFileSync(new URL("../lib/metrics/geo.ts", import.meta.url), "utf8");
  assert.match(rollup, /cvr: null/, "summariseGeo must withhold it too");
});
