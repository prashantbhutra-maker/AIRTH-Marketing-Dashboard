/**
 * One query for every spike date must say what N queries said.
 *
 * aqi-evidence measured 227ms of the spike endpoint's 784ms — the largest
 * single phase, seventeen times the 400-day history read that was the
 * hypothesis before the instrumentation landed.
 *
 * The cost was not the per-date lookup. Each call computed two seasonal
 * baselines with PERCENTILE_CONT, one over every row of air_quality_daily and
 * one over every day of geo_daily_counted grouped by date, both filtered on
 * to_char(date, 'MM') so no index can serve them. Two full scans per call,
 * six for three dates — and because the baselines depend only on the calendar
 * month, three dates in one month computed the identical median three times.
 *
 * Moving a median is not like moving a sum: PERCENTILE_CONT over a different
 * population gives a different number with no error to show for it. So this
 * runs the old per-date query and the new batched one over the same rows and
 * compares them row by row, including the month-boundary case where the
 * baselines genuinely differ between the dates asked about.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";

const ZONE = process.env.TZ ?? "(unset)";
const MIN_PM25 = 60;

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
let airRows = 0;
let geoRows = 0;

/** Twelve zones over two years, which is the shape aqiEffectByZone is drawn from. */
const ZONES = 12;

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const instance = (await new PGlite()) as unknown as Db;
    for (const statement of schema) await instance.exec(statement);

    // Air quality: a seasonal signal, so the monthly median is a real
    // baseline rather than noise — winter dirtier than summer, with a spread
    // inside each month and some null readings, which the query filters.
    await instance.query(
      `INSERT INTO air_quality_daily (date, zone, pm25_mean, category)
       SELECT d::date,
              'zone' || z,
              CASE WHEN (EXTRACT(DOY FROM d)::int + z) % 23 = 0 THEN NULL
                   -- A seasonal level, a within-month spread, and real spike
                   -- days on top. Without the spikes nothing clears 1.3x of
                   -- its own month's median: January's median came out at
                   -- 149.5 against a maximum of 173.7, so every comparison in
                   -- this file was between two empty result sets and passed
                   -- for that reason. Doubling the reading on the dates the
                   -- tests ask about is what a bad inversion day looks like,
                   -- and it is what makes these assertions mean anything.
                   ELSE ((40 + 90 * (1 + COS(2 * PI() * EXTRACT(DOY FROM d) / 365.0)) / 2
                         + ((EXTRACT(DOY FROM d)::int * 7 + z * 13) % 45))
                         * CASE WHEN d::date IN (
                                  '2025-11-08', '2025-11-14', '2025-11-22',
                                  '2025-12-03', '2026-01-14', '2026-06-22'
                                ) THEN 2.0 ELSE 1.0 END)::numeric(7,2) END,
              CASE WHEN EXTRACT(MONTH FROM d) IN (11, 12, 1) THEN 'Very Poor' ELSE 'Moderate' END
         FROM generate_series('2024-10-24'::date, '2026-10-23'::date, '1 day') d,
              generate_series(0, $1::int - 1) z`,
      [ZONES],
    );

    // Orders by city-day, which is what the order baseline medians over.
    await instance.query(
      `INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue)
       SELECT d::date, 'State' || (c % 9), 'City' || c, '',
              10 + (c % 30),
              CASE WHEN (c % 4) = 0 THEN 1 + ((EXTRACT(DOY FROM d)::int + c) % 4) ELSE 0 END,
              CASE WHEN (c % 4) = 0
                   THEN ((1 + ((EXTRACT(DOY FROM d)::int + c) % 4)) * 2499)::numeric(14,2)
                   ELSE 0 END
         FROM generate_series('2024-10-24'::date, '2026-10-23'::date, '1 day') d,
              generate_series(0, 59) c
        WHERE ((c + EXTRACT(DOY FROM d)::int) % 3) = 0`,
    );

    airRows = Number((await instance.query(`SELECT count(*)::int AS n FROM air_quality_daily`)).rows[0].n);
    geoRows = Number((await instance.query(`SELECT count(*)::int AS n FROM geo_daily`)).rows[0].n);
    db = instance;
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      unavailable = "@electric-sql/pglite is not installed";
      return;
    }
    throw error;
  }
});

/**
 * The slice of Neon's driver this function uses, backed by PGlite.
 *
 * Callable as a tagged template because the real client is, and .query()
 * resolves to the ROWS rather than a result object — a double that returned
 * { rows } here has hidden a real bug in this codebase twice.
 */
function adapt(instance: Db) {
  const tagged = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    const text = strings.reduce(
      (acc, part, i) => acc + part + (i < params.length ? `$${i + 1}` : ""),
      "",
    );
    return (await instance.query(text, params)).rows;
  };
  return Object.assign(tagged, {
    query: async (text: string, params?: unknown[]) =>
      (await instance.query(text, params ?? [])).rows,
    transaction: async () => [],
  });
}

/** The query as aqiEvidenceFor() issued it: one date, two full scans. */
async function oldPath(instance: Db, date: string) {
  const { rows } = await instance.query(
    `WITH today AS (
       SELECT zone, pm25_mean, category FROM air_quality_daily WHERE date = $1::date
     ),
     norm AS (
       SELECT zone, PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY pm25_mean) AS pm_normal
       FROM air_quality_daily
       WHERE pm25_mean IS NOT NULL AND to_char(date, 'MM') = to_char($1::date, 'MM')
       GROUP BY zone
     ),
     orders_today AS (
       SELECT COALESCE(SUM(orders), 0) AS orders
       FROM geo_daily_counted WHERE counted AND date = $1::date
     ),
     orders_normal AS (
       SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY daily) AS typical
       FROM (SELECT date, SUM(orders) AS daily
             FROM geo_daily_counted WHERE counted GROUP BY date) d
       WHERE to_char(d.date, 'MM') = to_char($1::date, 'MM')
     )
     SELECT t.zone, t.pm25_mean, t.category, n.pm_normal,
            (SELECT orders FROM orders_today)   AS orders,
            (SELECT typical FROM orders_normal) AS orders_normal
     FROM today t JOIN norm n ON n.zone = t.zone
     WHERE t.pm25_mean IS NOT NULL AND n.pm_normal > 0
       AND t.pm25_mean >= n.pm_normal * 1.3
       AND t.pm25_mean >= ${MIN_PM25}`,
    [date],
  );
  return rows;
}

/** The query as aqiEvidenceForDates() issues it: every date, one pass. */
async function newPath(instance: Db, dates: string[]) {
  const placeholders = dates.map((_, i) => `($${i + 1}::date)`).join(", ");
  const { rows } = await instance.query(
    `WITH wanted(date) AS (VALUES ${placeholders}),
     months AS (SELECT DISTINCT to_char(date, 'MM') AS mm FROM wanted),
     today AS (
       SELECT w.date, a.zone, a.pm25_mean, a.category
       FROM wanted w JOIN air_quality_daily a ON a.date = w.date
     ),
     norm AS (
       SELECT to_char(date, 'MM') AS mm, zone,
              PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY pm25_mean) AS pm_normal
       FROM air_quality_daily
       WHERE pm25_mean IS NOT NULL
         AND to_char(date, 'MM') IN (SELECT mm FROM months)
       GROUP BY 1, 2
     ),
     orders_today AS (
       SELECT w.date, COALESCE(SUM(g.orders), 0) AS orders
       FROM wanted w
       LEFT JOIN geo_daily_counted g ON g.date = w.date AND g.counted
       GROUP BY w.date
     ),
     by_day AS (
       SELECT date, SUM(orders) AS daily
       FROM geo_daily_counted WHERE counted GROUP BY date
     ),
     orders_normal AS (
       SELECT to_char(date, 'MM') AS mm,
              PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY daily) AS typical
       FROM by_day
       WHERE to_char(date, 'MM') IN (SELECT mm FROM months)
       GROUP BY 1
     )
     SELECT to_char(t.date, 'YYYY-MM-DD') AS date,
            t.zone, t.pm25_mean, t.category, n.pm_normal,
            ot.orders, onm.typical AS orders_normal
     FROM today t
     JOIN norm n ON n.zone = t.zone AND n.mm = to_char(t.date, 'MM')
     JOIN orders_today ot ON ot.date = t.date
     LEFT JOIN orders_normal onm ON onm.mm = to_char(t.date, 'MM')
     WHERE t.pm25_mean IS NOT NULL AND n.pm_normal > 0
       AND t.pm25_mean >= n.pm_normal * 1.3
       AND t.pm25_mean >= ${MIN_PM25}`,
    dates,
  );
  return rows;
}

const normalise = (rows: Record<string, unknown>[]) =>
  rows
    .map((r) => ({
      zone: String(r.zone),
      pm25: Number(r.pm25_mean),
      category: r.category === null ? null : String(r.category),
      pmNormal: Number(r.pm_normal),
      orders: Number(r.orders) || 0,
      ordersNormal: r.orders_normal === null ? null : Number(r.orders_normal),
    }))
    .sort((a, b) => a.zone.localeCompare(b.zone));

test(`[${ZONE}] the fixture carries two years of both signals`, (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.ok(airRows > 8_000, `air readings: ${airRows}`);
  assert.ok(geoRows > 10_000, `city-days: ${geoRows}`);
});

test(`[${ZONE}] every test date actually produces evidence`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  // The guard this file was missing. Comparing two queries that both return
  // nothing passes forever and proves nothing, which is exactly what happened
  // here: three of the four date patterns below had zero qualifying zones.
  for (const date of ["2025-11-08", "2025-11-14", "2025-11-22", "2025-12-03", "2026-01-14", "2026-06-22"]) {
    const rows = await oldPath(instance, date);
    assert.ok(
      rows.length > 0,
      `${date} must clear 1.3x of its own month's median, or the equivalence tests are vacuous`,
    );
  }
});

for (const [label, dates] of [
  ["three dates in one month", ["2025-11-08", "2025-11-14", "2025-11-22"]],
  // The case that would break a naive batch: the seasonal baseline differs
  // between these, so one shared median would be wrong for at least two.
  ["three dates in three months", ["2025-11-08", "2026-01-14", "2026-06-22"]],
  ["a single date", ["2025-12-03"]],
  ["a date with no air reading at all", ["2024-10-20", "2025-11-08"]],
] as const) {
  test(`[${ZONE}] ${label}: identical to the per-date query`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const instance = db!;

    const batched = await newPath(instance, [...dates]);
    for (const date of dates) {
      const was = normalise(await oldPath(instance, date));
      const now = normalise(batched.filter((r) => String(r.date) === date));
      assert.deepEqual(
        now, was,
        `${date}: the batched query must return exactly the per-date result`,
      );
    }
    // And nothing extra: a date not asked about must not appear.
    assert.deepEqual(
      [...new Set(batched.map((r) => String(r.date)))].sort(),
      [...new Set(dates.filter((d) => batched.some((r) => String(r.date) === d)))].sort(),
      "only requested dates come back",
    );
  });
}

test(`[${ZONE}] the seasonal baseline really does differ by month`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  // Without this the cross-month test above proves nothing: if November and
  // June had the same median, sharing one would pass by luck.
  const { rows } = await instance.query(
    `SELECT to_char(date, 'MM') AS mm,
            PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY pm25_mean) AS pm
       FROM air_quality_daily
      WHERE pm25_mean IS NOT NULL AND to_char(date, 'MM') IN ('11', '01', '06')
      GROUP BY 1 ORDER BY 1`,
  );
  const medians = rows.map((r) => Number(r.pm));
  assert.equal(medians.length, 3);
  assert.ok(
    new Set(medians.map((m) => m.toFixed(2))).size === 3,
    `the three months must have distinct medians, got ${medians.map((m) => m.toFixed(1)).join(", ")}`,
  );
});

test(`[${ZONE}] one pass costs less than three`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const dates = ["2025-11-08", "2025-11-14", "2025-11-22"];

  await Promise.all(dates.map((d) => oldPath(instance, d)));
  await newPath(instance, dates);

  const median = (samples: number[]) => {
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  };
  const timeOld = [];
  const timeNew = [];
  for (let i = 0; i < 5; i++) {
    let t0 = performance.now();
    for (const d of dates) await oldPath(instance, d);   // sequential, as the route was
    timeOld.push(performance.now() - t0);
    t0 = performance.now();
    await newPath(instance, dates);
    timeNew.push(performance.now() - t0);
  }

  const before = median(timeOld);
  const after = median(timeNew);
  console.log(
    `\n  aqi-evidence over ${airRows.toLocaleString("en-IN")} air readings and ` +
    `${geoRows.toLocaleString("en-IN")} city-days, 3 dates:\n` +
    `    round trips   3 -> 1\n` +
    `    median        ${before.toFixed(0)}ms -> ${after.toFixed(0)}ms  (${(before / after).toFixed(2)}x)\n` +
    `    PGlite, no network. The production saving is the three round trips plus this.\n`,
  );
  assert.ok(after < before, `expected one pass to be cheaper, got ${before} -> ${after}`);
});

test(`[${ZONE}] the route asks once and the helper is gone`, () => {
  const route = readFileSync(new URL("../app/api/insights/spikes/route.ts", import.meta.url), "utf8");
  const signals = readFileSync(new URL("../lib/insights/external-signals.ts", import.meta.url), "utf8");

  assert.match(route, /aqiEvidenceForDates\(/, "the route must batch");
  assert.ok(!/aqiEvidenceFor\(date/.test(route), "no per-date call may remain");
  assert.ok(
    !/export async function aqiEvidenceFor\(/.test(signals),
    "and the per-date version is removed rather than left for someone to reach for",
  );

  // Dates go in as placeholders, not a bound array. This function returns an
  // empty map on any error, so a driver that serialised an array differently
  // would delete every AQI explanation and report nothing.
  const fn = signals.slice(signals.indexOf("export async function aqiEvidenceForDates"));
  assert.ok(
    fn.includes("::date)`).join(\", \")"),
    "dates must go in as one placeholder each",
  );
  assert.ok(!/::date\[\]/.test(fn), "and not as a bound array cast");

  // The thresholds are the statistics and must not have moved.
  assert.match(fn, /pm25_mean >= n\.pm_normal \* 1\.3/, "1.3x of seasonal normal");
  assert.match(fn, /PERCENTILE_CONT\(0\.5\)/, "median, not mean");
  assert.match(fn, /item\.effect\.z < MIN_Z/, "and the effect filter still applies");
});

test(`[${ZONE}] a failed lookup is not an absence of evidence`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { aqiEvidenceForDates } = await import("../lib/insights/external-signals.ts");
  const effects = new Map([["zone0", { zone: "zone0", gapPoints: 5, z: 3, observations: 40 }]]);

  // A client whose query throws, injected rather than arranged through the
  // environment — an earlier version of this test set DATABASE_URL to a dummy
  // string, which neon() rejects at construction and which leaked into every
  // other test in the process.
  const broken = Object.assign(
    async () => { throw new Error("connection refused"); },
    {
      query: async () => { throw new Error("connection refused"); },
      transaction: async () => { throw new Error("connection refused"); },
    },
  ) as unknown as Parameters<typeof aqiEvidenceForDates>[2];

  const failed = await aqiEvidenceForDates(["2025-11-08"], effects, broken);
  assert.equal(
    failed, null,
    "a database failure must be null, not an empty map — a spike would otherwise be " +
    "explained without its strongest factor and nothing would say why",
  );

  // And the cases that genuinely have no evidence are still a map, through the
  // same working client the other tests use.
  const working = adapt(db!) as unknown as Parameters<typeof aqiEvidenceForDates>[2];
  const noDates = await aqiEvidenceForDates([], effects, working);
  assert.ok(noDates instanceof Map && noDates.size === 0, "nothing asked for is an answer");

  const noEffects = await aqiEvidenceForDates(["2025-11-08"], new Map(), working);
  assert.ok(noEffects instanceof Map && noEffects.size === 0, "no measured zone effect is an answer");

  // A real date with real effects, where no zone clears the threshold: also a
  // map, also empty, and not a failure.
  const quiet = await aqiEvidenceForDates(["2026-03-15"], effects, working);
  assert.ok(quiet instanceof Map, "a quiet day is an answer too");
});

test(`[${ZONE}] the route reports unavailable evidence separately from none`, () => {
  const signals = readFileSync(new URL("../lib/insights/external-signals.ts", import.meta.url), "utf8");
  const route = readFileSync(new URL("../app/api/insights/spikes/route.ts", import.meta.url), "utf8");

  // The return type is what carries the distinction: a map is a computed
  // answer, null is a failure to compute one.
  assert.match(
    signals, /Promise<Map<string, AqiEvidence\[\]> \| null>/,
    "the helper must be able to say it could not compute",
  );
  assert.match(signals, /return null;/, "and return null on error rather than an empty map");
  assert.ok(
    !/catch \{\s*return empty;/.test(signals),
    "the old swallow-to-empty path must be gone",
  );
  // Empty is still returned for the cases that genuinely have no evidence.
  assert.match(signals, /wanted\.length === 0\) return empty;/, "no dates asked for is still empty");

  assert.match(route, /const aqiUnavailable = aqiEvidence === null;/, "the route tells them apart");
  assert.match(
    route, /\.\.\.\(aqiUnavailable \? \{ aqiUnavailable: true \} : \{\}\)/,
    "and says so in the response, present only when true",
  );
  // The spike explanations must still be produced either way: losing the air
  // factor is not a reason to drop the spike.
  assert.match(route, /aqiEvidence \?\? new Map<string, AqiEvidence\[\]>\(\)/,
    "explanations continue with no AQI factor rather than failing");
});

test(`[${ZONE}] every consumer carries the unavailable flag through to the screen`, () => {
  const sectionData = readFileSync(new URL("../lib/dashboard/use-section-data.ts", import.meta.url), "utf8");
  const clientFile = readFileSync(new URL("../app/dashboard-client.tsx", import.meta.url), "utf8");
  const screen = readFileSync(new URL("../app/components/sections/spikes-screen.tsx", import.meta.url), "utf8");

  // The flag existed on the response and stopped there, which met the letter
  // of "distinguish them" and none of the point: a spike's factor list has no
  // air factor whether the air was ordinary or the join failed, so the screen
  // read a failure as a finding.
  assert.match(sectionData, /aqiUnavailable: boolean;/, "the section data must carry it");
  assert.match(
    sectionData, /aqiUnavailable: Boolean\(body\.aqiUnavailable\)/,
    "read from the response, where it is present only when true",
  );
  assert.match(sectionData, /aqiUnavailable: false,/, "with a default");
  assert.match(clientFile, /aqiUnavailable=\{detail\.aqiUnavailable\}/, "passed to the screen");
  assert.match(screen, /aqiUnavailable && <div className="notice warn">/, "and shown");

  // The wording must not let a reader take it as a finding about air quality.
  assert.match(screen, /not the same as finding/, "it says what it is not");
  assert.match(screen, /it was not measured/, "and why");
  // Nor may it claim causation when the evidence IS available.
  assert.ok(
    !/air quality caused|because of air quality/i.test(screen),
    "no causal claim about air quality",
  );
});
