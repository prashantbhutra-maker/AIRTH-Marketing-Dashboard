/**
 * Dropping two dimensions from the traffic GROUP BY must change nothing.
 *
 * /api/metrics/traffic was the slowest endpoint on the dashboard: 1,428ms p50
 * over a year, measured against production. The query grouped by date, source,
 * medium, campaign and landing_page, and nothing read the last two — the
 * route's five outputs use date, source, medium, sessions, orders and revenue,
 * and three of them go through channelOf(source, medium).
 *
 * Grouping by two unread dimensions is what multiplied the rows: each
 * source/medium pair split again by every campaign it ran and every page it
 * landed on. Removing them from a GROUP BY can only combine rows, never alter
 * a total — but "can only" is the kind of claim worth a test, because all five
 * outputs are derived separately and each could have depended on the finer
 * grain without anyone noticing.
 *
 * channelOf() deliberately stays in TypeScript. It is a regex classifier that
 * decides Meta from Google Ads from Google organic, and reimplementing it in
 * SQL would fork a business definition across two languages for no measured
 * gain — the row reduction is what costs the time, not the grouping.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";
import {
  summariseTraffic, compareTraffic, dailyByChannel, channelTrend, unattributedShare,
} from "../lib/metrics/traffic.ts";
import type { TrafficRow } from "../lib/dashboard/types.ts";

const ZONE = process.env.TZ ?? "(unset)";

/** Matched to production's shape: many source/medium pairs, each split finer. */
/*
 * Eighty, and revenue on half of them.
 *
 * The first version had forty pairs with revenue on six. That is fewer than
 * the twenty-four-row head, so a plain top-N trim kept every revenue-bearing
 * channel by accident and the losslessness test passed against the exact
 * truncation it exists to forbid. Production has 142 channels with revenue out
 * of 756, so the fixture needs comfortably more than the head to be a test at
 * all.
 */
const PAIRS = 80;
const CAMPAIGNS = 4;
const PAGES = 3;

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

const START = "2025-10-24";
const END = "2026-10-23";

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const instance = (await new PGlite()) as unknown as Db;
    for (const statement of schema) await instance.exec(statement);

    // Blank source and medium on one slice, so the "(unattributed)" / "(none)"
    // path is exercised rather than assumed. Revenue only on part of the
    // traffic, because most channels browse and never buy — which is the whole
    // reason the payload trim is possible.
    await instance.query(
      `INSERT INTO traffic_daily
         (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue)
       SELECT d::date,
              -- One designated blank pair, not every eleventh.
              -- Several p values hitting the blank branch all collapse to
              -- ('', '') and collide on the primary key once two of them share
              -- a residue in the density filter below.
              CASE WHEN p = 0 THEN '' ELSE 'source' || p END,
              CASE WHEN p = 0 THEN '' ELSE (ARRAY['cpc','organic','referral','email'])[1 + (p % 4)] END,
              'campaign' || (c % $2::int),
              '/landing/' || (g % $3::int),
              '',
              1 + ((p + c + g) % 40),
              CASE WHEN (p % 2) = 0 AND (c % 2) = 0 THEN 1 + (p % 3) ELSE 0 END,
              CASE WHEN (p % 2) = 0 AND (c % 2) = 0
                   THEN ((1 + (p % 3)) * (1199 + (p % 13) * 100))::numeric(14,2) ELSE 0 END
         FROM generate_series('2025-10-24'::date, '2026-10-23'::date, '1 day') d,
              generate_series(0, $1::int - 1) p,
              generate_series(0, $2::int - 1) c,
              generate_series(0, $3::int - 1) g
        WHERE ((p + EXTRACT(DOY FROM d)::int) % 5) = 0`,
      [PAIRS, CAMPAIGNS, PAGES],
    );
    const { rows } = await instance.query(`SELECT count(*)::int AS n FROM traffic_daily`);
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

const toRows = (rows: Record<string, unknown>[]): TrafficRow[] =>
  rows.map((row) => ({
    date: String(row.date).slice(0, 10),
    source: String(row.source ?? ""),
    medium: String(row.medium ?? ""),
    sessions: Number(row.sessions) || 0,
    orders: Number(row.orders) || 0,
    revenue: Number(row.revenue) || 0,
  }));

/** The query as it was: five dimensions, revenue cast per sub-row. */
async function oldPath(instance: Db) {
  const { rows } = await instance.query(
    `SELECT date, source, medium, campaign, landing_page,
            SUM(sessions)::bigint                                   AS sessions,
            COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int    AS orders,
            COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float  AS revenue
       FROM traffic_daily_counted
      WHERE date BETWEEN $1::date AND $2::date
      GROUP BY date, source, medium, campaign, landing_page
      ORDER BY date ASC`,
    [START, END],
  );
  return { transferred: rows.length, rows: toRows(rows) };
}

/** The query as it is: three dimensions, revenue summed as numeric. */
async function newPath(instance: Db) {
  const { rows } = await instance.query(
    `SELECT date, source, medium,
            SUM(sessions)::bigint                                    AS sessions,
            COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int     AS orders,
            COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float8  AS revenue
       FROM traffic_daily_counted
      WHERE date BETWEEN $1::date AND $2::date
      GROUP BY date, source, medium
      ORDER BY date ASC`,
    [START, END],
  );
  return { transferred: rows.length, rows: toRows(rows) };
}

test(`[${ZONE}] the fixture multiplies rows the way production does`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.ok(seeded > 20_000, `expected a production-shaped table, seeded ${seeded}`);
  // Every campaign x landing-page combination of a present source/medium pair
  // is present, which is the grain the old query grouped by and the shape the
  // reduction depends on.
  const { rows } = await db!.query(
    `SELECT count(DISTINCT (date, source, medium))::int AS groups FROM traffic_daily`,
  );
  const groups = Number(rows[0].groups);
  assert.ok(
    seeded / groups > 8,
    `each source/medium day should carry several campaign/page rows, got ${(seeded / groups).toFixed(1)}`,
  );
});

test(`[${ZONE}] the channel summary is identical`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const a = summariseTraffic((await oldPath(instance)).rows);
  const b = summariseTraffic((await newPath(instance)).rows);

  assert.equal(b.length, a.length, "the same number of source/medium pairs");
  const key = (e: { source: string; medium: string }) => `${e.source}\u0000${e.medium}`;
  const oldBy = new Map(a.map((e) => [key(e), e]));
  for (const entry of b) {
    const was = oldBy.get(key(entry));
    assert.ok(was, `${key(entry)} must exist in both`);
    assert.equal(entry.sessions, was.sessions, `${key(entry)}: sessions`);
    assert.equal(entry.orders, was.orders, `${key(entry)}: orders`);
    // Summed as numeric and cast once, where the old path cast each of up to
    // twelve sub-rows and added floats. Half a paisa, not a different sum.
    assert.ok(
      Math.abs(entry.revenue - was.revenue) < 0.005,
      `${key(entry)}: revenue ${entry.revenue} vs ${was.revenue}`,
    );
    assert.ok(Math.abs(entry.cvr - was.cvr) < 1e-9, `${key(entry)}: cvr`);
    assert.ok(
      Math.abs(entry.revenuePerSession - was.revenuePerSession) < 1e-6,
      `${key(entry)}: revenue per session`,
    );
  }
});

test(`[${ZONE}] blank source and medium stay one explicit bucket`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const a = summariseTraffic((await oldPath(instance)).rows);
  const b = summariseTraffic((await newPath(instance)).rows);

  // Dropping a dimension must not merge the unattributed bucket into anything
  // or split it in two. Silently losing it makes attributed channels look like
  // they cover all revenue.
  const unattr = (list: typeof a) => list.filter((e) => e.source === "(unattributed)");
  assert.equal(unattr(b).length, 1, "exactly one unattributed row");
  assert.equal(unattr(b).length, unattr(a).length);
  assert.equal(unattr(b)[0].medium, "(none)", "and its medium is the explicit placeholder");
  assert.equal(unattr(b)[0].sessions, unattr(a)[0].sessions, "with the same sessions");
  assert.ok(Math.abs(unattributedShare(b) - unattributedShare(a)) < 1e-9, "same share of revenue");
});

test(`[${ZONE}] shifts, the daily grid and the trend are identical`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const oldRows = (await oldPath(instance)).rows;
  const newRows = (await newPath(instance)).rows;

  // Split at the same boundary the route splits at, so the comparison window
  // is defined identically on both sides.
  const boundary = "2026-04-24";
  const half = (rows: TrafficRow[]) => [
    rows.filter((r) => r.date >= boundary),
    rows.filter((r) => r.date < boundary),
  ] as const;
  const [oldNow, oldPrior] = half(oldRows);
  const [newNow, newPrior] = half(newRows);

  // channelOf() runs over both, so this is also the check that the classifier
  // sees the same inputs after the grain changed.
  assert.deepEqual(
    compareTraffic(newNow, newPrior).map((s) => [s.channel, s.sessions, s.priorSessions, s.delta, s.orders]),
    compareTraffic(oldNow, oldPrior).map((s) => [s.channel, s.sessions, s.priorSessions, s.delta, s.orders]),
    "channel shifts, including share of move ordering",
  );

  const oldGrid = dailyByChannel(oldRows);
  const newGrid = dailyByChannel(newRows);
  assert.deepEqual(newGrid.channels, oldGrid.channels, "the top channels and their order");
  assert.deepEqual(newGrid.days, oldGrid.days, "sessions per channel per day");

  assert.deepEqual(
    channelTrend(newRows, 3, "2026-10-23"),
    channelTrend(oldRows, 3, "2026-10-23"),
    "the three-day trend",
  );
});

test(`[${ZONE}] the zero-revenue trim changes neither consumer`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const all = summariseTraffic((await newPath(instance)).rows);

  // The filter as app/api/metrics/traffic/route.ts applies it.
  const TABLE_ROWS = 24;
  const kept = all.filter((channel, rank) => rank < TABLE_ROWS || channel.revenue > 0);

  assert.ok(kept.length < all.length, `the trim must remove something, kept ${kept.length} of ${all.length}`);
  // Without this the test is vacuous: with fewer revenue-bearing channels than
  // the head, a plain top-N keeps them all and every assertion below passes
  // against a truncation that would lose revenue in production.
  const earning = all.filter((c) => c.revenue > 0).length;
  assert.ok(
    earning > TABLE_ROWS,
    `the fixture must have more earning channels than the head, got ${earning} vs ${TABLE_ROWS}`,
  );
  // The table takes the top twelve by revenue.
  assert.deepEqual(kept.slice(0, 12), all.slice(0, 12), "the table's rows are untouched");
  // unattributedShare divides unattributed revenue by total revenue over the
  // whole list, in the panel and again in the insight engine. A top-N would
  // have moved it; dropping only zeros cannot.
  assert.equal(
    unattributedShare(kept), unattributedShare(all),
    "the unattributed percentage is a displayed figure and must be identical",
  );
  assert.equal(
    kept.reduce((a, c) => a + c.revenue, 0),
    all.reduce((a, c) => a + c.revenue, 0),
    "and so is total revenue",
  );
});

test(`[${ZONE}] a range where almost nothing sold keeps its table rows`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The edge case the head exists for: fewer channels with revenue than the
  // table shows, so the rest of its rows come from the zero-revenue tail.
  const rows: TrafficRow[] = [
    { date: "2026-10-01", source: "google", medium: "cpc", sessions: 50, orders: 1, revenue: 2999 },
  ];
  for (let i = 0; i < 40; i++) {
    rows.push({ date: "2026-10-01", source: `s${i}`, medium: "referral", sessions: 40 - i, orders: 0, revenue: 0 });
  }
  const all = summariseTraffic(rows);
  const kept = all.filter((channel, rank) => rank < 24 || channel.revenue > 0);
  assert.deepEqual(kept.slice(0, 12), all.slice(0, 12), "twelve rows, the same twelve");
  assert.equal(unattributedShare(kept), unattributedShare(all));
});

test(`[${ZONE}] far fewer rows leave the database, and it is faster`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await oldPath(instance);
  await newPath(instance);

  // Median of five rather than best of three: a best-case number flatters
  // whichever path warms up better, and the tail is what a reader feels.
  const time = async (run: () => Promise<{ transferred: number }>) => {
    const samples: number[] = [];
    let transferred = 0;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      transferred = (await run()).transferred;
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return { p50: samples[2], p95: samples[4], transferred };
  };

  const before = await time(() => oldPath(instance));
  const after = await time(() => newPath(instance));

  console.log(
    `\n  traffic rollup over ${seeded.toLocaleString("en-IN")} stored rows, ${START}..${END}:\n` +
    `    rows out of the database  ${before.transferred.toLocaleString("en-IN")} -> ${after.transferred.toLocaleString("en-IN")}` +
    `  (${(before.transferred / after.transferred).toFixed(1)}x fewer)\n` +
    `    p50                       ${before.p50.toFixed(0)}ms -> ${after.p50.toFixed(0)}ms  (${(before.p50 / after.p50).toFixed(2)}x)\n` +
    `    p95                       ${before.p95.toFixed(0)}ms -> ${after.p95.toFixed(0)}ms\n` +
    `    PGlite, no network. Production is measured separately and is not this number.\n`,
  );

  assert.ok(
    after.transferred < before.transferred,
    `expected fewer rows, got ${before.transferred} -> ${after.transferred}`,
  );
  assert.ok(after.p50 < before.p50, `expected faster, got ${before.p50} -> ${after.p50}`);
});

test(`[${ZONE}] the classifier stays in one language`, () => {
  const source = readFileSync(new URL("../lib/sources/postgres.ts", import.meta.url), "utf8");
  const from = source.indexOf("export async function traffic(");
  const fn = source.slice(from, source.indexOf("\n}", from));

  /*
   * The SQL only, not the prose around it.
   *
   * Asserting over the whole function matched the word "campaign" in the
   * comment explaining why campaign was removed — a test failing on its own
   * subject matter. Two earlier assertions in this codebase have gone wrong
   * the same way: /ratio/ matching maxDuration, and a privacy check matching
   * the word "email" in a comment. Pull out the template literal and the
   * question becomes what the query says.
   */
  const query = /await sql`([\s\S]*?)`/.exec(fn)?.[1] ?? "";
  assert.ok(query.length > 0, "the query must be findable");
  assert.match(query, /GROUP BY date, source, medium\b/, "grouped to the three dimensions that are read");
  assert.ok(!/campaign/.test(query), "campaign must not be in the query");
  assert.ok(!/landing_page/.test(query), "nor landing_page");

  // channelOf is a regex classifier deciding Meta from Google Ads from Google
  // organic. A SQL copy would be a second definition of the same business
  // rule, free to drift from the first.
  for (const brand of ["Google Ads", "Google organic", "whatsapp", "Unattributed"]) {
    assert.ok(
      !new RegExp(brand, "i").test(query),
      `the traffic query must not classify channels: found ${brand}`,
    );
  }
  const classifier = readFileSync(new URL("../lib/metrics/traffic.ts", import.meta.url), "utf8");
  assert.match(classifier, /export function channelOf/, "the classifier stays in TypeScript");
});

// ---------------------------------------------- spikes: measure before fixing

test(`[${ZONE}] the spike pipeline reports where its time goes`, () => {
  const route = readFileSync(new URL("../app/api/insights/spikes/route.ts", import.meta.url), "utf8");

  // ~670ms p50 and the same at every range, which says fixed work rather than
  // work that scales with the range. Two guesses at this endpoint have already
  // been wrong — 1,383ms that was a cold function, and a payload blamed on
  // /api/metrics/daily that no client requests — so the next statement about it
  // comes from a measurement.
  assert.match(route, /Server-Timing/, "the route must report phase timings");
  for (const phase of ["history", "detail", "funnel", "aqi-evidence", "zone-leads"]) {
    assert.ok(
      new RegExp(`timed\\("${phase}"`).test(route),
      `the ${phase} phase must be timed`,
    );
  }

  // The 400-day read is the suspect: this route never looks at start or end,
  // which is exactly why its cost does not move with the range.
  assert.match(
    route, /timed\("history", \(\) => getDaily\(400\)\)/,
    "the history read is the phase most likely to dominate and must be measured",
  );
  assert.ok(
    !/searchParams\.get\("start"\)|searchParams\.get\("end"\)/.test(route),
    "and the route genuinely ignores the range, which is the finding",
  );
});
