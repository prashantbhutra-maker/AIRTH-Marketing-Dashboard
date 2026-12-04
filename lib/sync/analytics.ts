/**
 * Analytics sync — GA4 sessions, plus the session half of geography and traffic.
 *
 * The commerce sync writes orders and revenue into geo_daily and traffic_daily;
 * this writes the sessions. They no longer share a row: a sales channel is
 * part of the key on those tables and GA4 cannot see one, so these rows sit at
 * channel = '' and the commerce rows sit beside them. The two jobs can run in
 * either order, at different cadences, and neither has to be told which of the
 * other's columns to leave alone.
 */

import { requireSql } from "@/lib/db/client";
import { insertStatements, commitInOneTransaction, type Statement, type WriteFence } from "@/lib/db/upsert";
import { acquireLease, releaseLease, SHARED_ROW_LEASE, LEASE_MINUTES } from "./coordination";
import { canonicalCity, canonicalState } from "@/lib/metrics/place";
import { REPORTING_TIME_ZONE } from "@/lib/metrics/range";
import { RepairRefusedError } from "./repair-guard";
import * as ga4 from "@/lib/connectors/ga4";

export type AnalyticsSyncResult = {
  rowsWritten: number;
  days: number;
  geoRows: number;
  trafficRows: number;
  /** Another writer held the lease, so nothing ran. Not a success, not a failure. */
  skipped?: boolean;
  warnings: string[];
  /** Per date, the sessions written to each table. Strict runs only, for the caller to verify. */
  written?: Array<{ date: string; daily: number; geography: number; traffic: number }>;
};

export type AnalyticsSyncOptions = {
  /**
   * A repair: all three reports, every date present, the reporting timezone
   * confirmed, nothing sampled, thresholded or folded into "(other)" — or
   * nothing is written. The scheduled run never sets this.
   */
  strict?: boolean;
  /** Ties the write to an exact-row backup (see repair-guard.ts). */
  fence?: WriteFence;
};

/**
 * GA4 reports region as a full name ("Maharashtra"); Shiprocket and Shopify
 * often use the same, but casing and spacing vary. Normalising both sides on the
 * way in is what lets sessions and orders land on the same geo_daily row.
 */
// GA4 and shipping addresses disagree on city names, so both sides are put
// through the same canonicaliser before they become a key.

/**
 * Syncs GA4, queued behind the same lease the commerce sync holds.
 *
 * Both write geo_daily and traffic_daily, and each retires its own columns on
 * the legacy rows they share. Running at once, one can zero a column the other
 * is partway through rewriting, and the cleanup that removes emptied rows can
 * take a row the other had not yet refilled. Commerce has been queued since
 * T-04; this side was not, which left the lock protecting one writer from
 * itself.
 */
export async function syncAnalytics(
  startDate: string,
  endDate: string,
  options: AnalyticsSyncOptions = {},
): Promise<AnalyticsSyncResult> {
  const lease = await acquireLease(SHARED_ROW_LEASE, LEASE_MINUTES);
  if (!lease) {
    return {
      rowsWritten: 0, days: 0, geoRows: 0, trafficRows: 0, skipped: true,
      warnings: ["Another sync is writing the shared rows; GA4 was not fetched."],
    };
  }
  try {
    return await runAnalyticsSync(startDate, endDate, options);
  } finally {
    await releaseLease(lease);
  }
}

export function datesBetween(startDate: string, endDate: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${startDate}T00:00:00Z`); d <= new Date(`${endDate}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** GA4 names India's zone by its older IANA spelling; the clock is the same. */
const SAME_CLOCK = new Set<string | null>([REPORTING_TIME_ZONE, "Asia/Calcutta"]);

type Fetched = {
  daily: PromiseSettledResult<ga4.SessionsDailyRow[]>;
  geo: PromiseSettledResult<ga4.GeoSessionRow[]>;
  traffic: PromiseSettledResult<ga4.TrafficSessionRow[]>;
  quality: ga4.ReportQuality[];
};

/**
 * Everything that stops a GA4 repair, as sentences. Empty means the three
 * reports are complete for every requested date and nothing else came back.
 *
 * Exported so the rules can be tested without a database or a network.
 */
export function ga4RepairProblems(fetched: Fetched, startDate: string, endDate: string): string[] {
  const problems: string[] = [];
  const dates = datesBetween(startDate, endDate);
  const inRange = (date: string) => date >= startDate && date <= endDate && /^\d{4}-\d{2}-\d{2}$/.test(date);

  for (const [name, result] of [["daily sessions", fetched.daily], ["geography", fetched.geo], ["traffic", fetched.traffic]] as const) {
    if (result.status === "rejected") {
      problems.push(`the ${name} report failed — ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
    }
  }
  for (const report of ["daily", "geography", "traffic"]) {
    const q = fetched.quality.find((entry) => entry.report === report);
    const ok = (report === "daily" ? fetched.daily : report === "geography" ? fetched.geo : fetched.traffic).status === "fulfilled";
    if (!ok) continue;
    if (!q) { problems.push(`no response metadata for the ${report} report`); continue; }
    if (!SAME_CLOCK.has(q.timeZone)) {
      problems.push(`the ${report} report is in timezone ${q.timeZone ?? "(not stated)"}, not ${REPORTING_TIME_ZONE}, so its dates are not the dashboard's dates`);
    }
    if (q.dataLossFromOtherRow) problems.push(`the ${report} report folded rows into "(other)"`);
    if (q.subjectToThresholding) problems.push(`the ${report} report is subject to GA4 thresholding`);
    if (q.sampled) problems.push(`the ${report} report is sampled`);
    if (q.rowsReceived !== q.rowCount) problems.push(`the ${report} report returned ${q.rowsReceived} of ${q.rowCount} rows`);
  }

  const daily = fetched.daily.status === "fulfilled" ? fetched.daily.value : [];
  const byDate = new Map<string, number>();
  for (const row of daily) {
    if (!inRange(row.date)) { problems.push(`daily sessions returned ${row.date || "(no date)"}, outside the range`); continue; }
    if (byDate.has(row.date)) problems.push(`daily sessions returned ${row.date} twice`);
    byDate.set(row.date, row.sessions);
  }
  const totals = (rows: Array<{ date: string; sessions: number }>, name: string) => {
    const sum = new Map<string, number>();
    for (const row of rows) {
      if (!inRange(row.date)) { problems.push(`${name} returned ${row.date || "(no date)"}, outside the range`); continue; }
      sum.set(row.date, (sum.get(row.date) ?? 0) + row.sessions);
    }
    return sum;
  };
  const geo = fetched.geo.status === "fulfilled" ? totals(fetched.geo.value, "geography") : null;
  const traffic = fetched.traffic.status === "fulfilled" ? totals(fetched.traffic.value, "traffic") : null;

  for (const date of dates) {
    const sessions = byDate.get(date);
    if (fetched.daily.status === "fulfilled" && !(Number.isFinite(sessions) && (sessions ?? 0) > 0)) {
      problems.push(`${date}: no daily sessions returned`);
      continue;
    }
    for (const [name, sums] of [["geography", geo], ["traffic", traffic]] as const) {
      if (!sums) continue;
      const total = sums.get(date) ?? 0;
      if (total <= 0) problems.push(`${date}: no ${name} rows returned`);
      // These sum to within a few per cent of the daily total on every normal
      // day; under half is a truncated report, not traffic.
      else if (sessions && total < sessions * 0.5) {
        problems.push(`${date}: ${name} sums to ${total} sessions against ${sessions} daily — a truncated report`);
      }
    }
  }
  return problems;
}

/** The SQL that replaces GA4's half of one shared table for a range, as statements. */
function ga4HalfStatements(
  table: "geo_daily" | "traffic_daily",
  startDate: string,
  endDate: string,
  insert: Omit<Parameters<typeof insertStatements>[0], "table">,
): Statement[] {
  return [
    // GA4's own rows sit at channel = ''. Its sessions there are zeroed, the
    // fresh ones written over them, and whatever is left holding nothing at
    // all is removed — all in the caller's one transaction.
    {
      text: `UPDATE ${table} SET sessions = 0 WHERE channel = '' AND sessions <> 0 AND date BETWEEN $1::date AND $2::date`,
      values: [startDate, endDate],
    },
    ...insertStatements({ table, ...insert }),
    {
      text: `DELETE FROM ${table} WHERE channel = '' AND sessions = 0 AND orders = 0 AND revenue = 0 AND date BETWEEN $1::date AND $2::date`,
      values: [startDate, endDate],
    },
  ];
}

async function storedGa4Rows(sql: ReturnType<typeof requireSql>, table: string, startDate: string, endDate: string): Promise<number> {
  const where = table === "sessions_daily" ? "" : "channel = '' AND sessions <> 0 AND ";
  const answer = (await sql.query(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${where}date BETWEEN $1::date AND $2::date`,
    [startDate, endDate],
  )) as Array<{ n?: unknown }>;
  const n = Number(answer?.[0]?.n);
  if (!Number.isFinite(n)) throw new Error(`Could not read the stored ${table} rows for ${startDate}..${endDate}.`);
  return n;
}

async function runAnalyticsSync(
  startDate: string,
  endDate: string,
  options: AnalyticsSyncOptions,
): Promise<AnalyticsSyncResult> {
  const sql = requireSql();
  const warnings: string[] = [];
  const strict = options.strict === true;
  const what = `GA4 ${startDate} to ${endDate}`;

  if (!ga4.configured()) {
    if (strict) throw new RepairRefusedError(`${what} repair`, ["GA4 is not configured"]);
    return { rowsWritten: 0, days: 0, geoRows: 0, trafficRows: 0, warnings: ["GA4 is not configured."] };
  }

  // Settled independently: the geo report is by far the largest and most likely
  // to fail, and losing it should not cost the daily session totals — except in
  // a repair, where all three are required.
  const quality: ga4.ReportQuality[] = [];
  const [daily, geo, traffic] = await Promise.allSettled([
    ga4.fetchSessionsDaily(startDate, endDate, quality),
    ga4.fetchGeoSessions(startDate, endDate, quality),
    ga4.fetchTrafficSessions(startDate, endDate, quality),
  ]);

  if (strict) {
    const problems = ga4RepairProblems({ daily, geo, traffic, quality }, startDate, endDate);
    if (problems.length) throw new RepairRefusedError(`${what} repair`, problems);
  }

  // Everything is validated and built BEFORE any statement is sent, and then
  // sent as one transaction: the three tables change together or not at all.
  // Until 28 Nov 2026 this was eight separate requests — a clear, an upsert and
  // a cleanup per table — and a failure after a clear left that range's
  // sessions zeroed with nothing to put back.
  const write: Statement[] = [];
  let days = 0;
  let geoRows = 0;
  let trafficRows = 0;

  // ------------------------------------------------------ daily sessions
  if (daily.status === "fulfilled") {
    days = daily.value.length;
    write.push(...insertStatements({
      table: "sessions_daily",
      columns: ["date", "sessions", "users", "new_users", "views", "engaged"],
      conflict: ["date"],
      rows: daily.value.map((row) => [
        row.date, row.sessions, row.users, row.newUsers, row.views, row.engaged,
      ]),
    }));
  } else {
    warnings.push(`GA4 daily sessions: ${daily.reason}`);
  }

  // ----------------------------------------------------------- geography
  if (geo.status === "fulfilled") {
    // Collapse to one row per date/state/city; GA4 splits by country as well.
    const byPlace = new Map<string, { date: string; state: string; city: string; sessions: number }>();
    for (const row of geo.value) {
      const state = canonicalState(row.state);
      const city = canonicalCity(row.city);
      const key = `${row.date}|${state}|${city}`;
      const entry = byPlace.get(key) ?? { date: row.date, state, city, sessions: 0 };
      entry.sessions += row.sessions;
      byPlace.set(key, entry);
    }
    // An empty answer over a range that holds GA4 rows is far more often a
    // truncated response than a real absence of visitors. Before, it zeroed
    // the range; now it leaves the range as it is and says so.
    if (byPlace.size === 0 && (await storedGa4Rows(sql, "geo_daily", startDate, endDate)) > 0) {
      warnings.push(`GA4 geography returned nothing for ${startDate}..${endDate}, which holds sessions; left unchanged.`);
    } else {
      geoRows = byPlace.size;
      write.push(...ga4HalfStatements("geo_daily", startDate, endDate, {
        columns: ["date", "state", "city", "channel", "sessions"],
        conflict: ["date", "state", "city", "channel"],
        // Only sessions: orders and revenue belong to the commerce sync, on its
        // own rows. GA4 reports no sales channel, hence the empty one.
        updateColumns: ["sessions"],
        rows: [...byPlace.values()].map((entry) => [entry.date, entry.state, entry.city, "", entry.sessions]),
      }));
    }
  } else {
    warnings.push(`GA4 geography: ${geo.reason}`);
  }

  // -------------------------------------------------------------- traffic
  if (traffic.status === "fulfilled") {
    const byChannel = new Map<
      string,
      { date: string; source: string; medium: string; campaign: string; landingPage: string; sessions: number }
    >();
    for (const row of traffic.value) {
      const key = `${row.date}|${row.source}|${row.medium}|${row.campaign}|${row.landingPage}`;
      const entry =
        byChannel.get(key) ??
        { date: row.date, source: row.source, medium: row.medium, campaign: row.campaign, landingPage: row.landingPage, sessions: 0 };
      entry.sessions += row.sessions;
      byChannel.set(key, entry);
    }
    if (byChannel.size === 0 && (await storedGa4Rows(sql, "traffic_daily", startDate, endDate)) > 0) {
      warnings.push(`GA4 traffic returned nothing for ${startDate}..${endDate}, which holds sessions; left unchanged.`);
    } else {
      trafficRows = byChannel.size;
      write.push(...ga4HalfStatements("traffic_daily", startDate, endDate, {
        columns: ["date", "source", "medium", "campaign", "landing_page", "channel", "sessions"],
        conflict: ["date", "source", "medium", "campaign", "landing_page", "channel"],
        updateColumns: ["sessions"],
        rows: [...byChannel.values()].map((entry) => [
          entry.date, entry.source, entry.medium, entry.campaign, entry.landingPage, "", entry.sessions,
        ]),
      }));
    }
  } else {
    warnings.push(`GA4 traffic: ${traffic.reason}`);
  }

  if (write.length) {
    await commitInOneTransaction(sql, write, { what, fence: options.fence });
  }

  const result: AnalyticsSyncResult = {
    rowsWritten: days + geoRows + trafficRows,
    days,
    geoRows,
    trafficRows,
    warnings,
  };
  if (strict && daily.status === "fulfilled" && geo.status === "fulfilled" && traffic.status === "fulfilled") {
    const sum = (rows: Array<{ date: string; sessions: number }>, date: string) =>
      rows.filter((row) => row.date === date).reduce((s, row) => s + row.sessions, 0);
    result.written = datesBetween(startDate, endDate).map((date) => ({
      date,
      daily: sum(daily.value, date),
      geography: sum(geo.value, date),
      traffic: sum(traffic.value, date),
    }));
  }
  return result;
}

/**
 * Reads back what a strict GA4 write left, per date, without writing anything.
 * The caller compares it with `written`; any difference is investigated, not retried.
 */
export async function readGa4Range(
  sql: ReturnType<typeof requireSql>,
  startDate: string,
  endDate: string,
): Promise<Array<{ date: string; daily: number; geography: number; traffic: number }>> {
  const rows = (await sql.query(
    `SELECT to_char(d.date, 'YYYY-MM-DD') AS date,
            COALESCE((SELECT sessions FROM sessions_daily s WHERE s.date = d.date), 0)::float AS daily,
            COALESCE((SELECT SUM(sessions) FROM geo_daily g WHERE g.date = d.date AND g.channel = ''), 0)::float AS geography,
            COALESCE((SELECT SUM(sessions) FROM traffic_daily t WHERE t.date = d.date AND t.channel = ''), 0)::float AS traffic
       FROM generate_series($1::date, $2::date, interval '1 day') AS d(date)
      ORDER BY 1`,
    [startDate, endDate],
  )) as Array<{ date: string; daily: number; geography: number; traffic: number }>;
  return rows.map((row) => ({ date: row.date, daily: Number(row.daily), geography: Number(row.geography), traffic: Number(row.traffic) }));
}

/**
 * Live snapshot — GA4 realtime plus the checkout funnel.
 *
 * Writes a single row that the dashboard's 10-second poll reads. The poll never
 * touches GA4 directly, which is what keeps it cheap enough to run continuously.
 */
export async function syncRealtime(): Promise<{ rowsWritten: number; warnings: string[] }> {
  const sql = requireSql();
  const warnings: string[] = [];

  let realtimeGa4 = null;
  if (ga4.configured()) {
    try {
      realtimeGa4 = await ga4.fetchRealtime();
    } catch (error) {
      warnings.push(`GA4 realtime: ${error instanceof Error ? error.message : error}`);
    }
  }

  // Two windows, because they answer different questions.
  //
  // The 30-minute window matches GA4's realtime view and shows what is
  // happening right now. On a store doing tens of orders a day it reads zero
  // for most of the day, which looks like a broken feed rather than a quiet
  // hour — so today's running total is carried alongside it.
  const recentRows = await sql`
    SELECT stage, SUM(count)::int AS total
    FROM checkout_events
    WHERE bucket >= now() - interval '30 minutes'
    GROUP BY stage
  `;

  const todayRows = await sql`
    SELECT stage, SUM(count)::int AS total
    FROM checkout_events
    WHERE (bucket AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date
    GROUP BY stage
  `;

  const lastEvent = await sql`SELECT MAX(bucket) AS last FROM checkout_events`;

  const asFunnel = (rows: Array<Record<string, unknown>>) => {
    const stages = new Map(rows.map((row) => [String(row.stage), Number(row.total) || 0]));
    const cartInitiated = stages.get("cart_initiated") ?? 0;
    const paymentInitiated = stages.get("payment_initiated") ?? 0;
    const orderPlaced = stages.get("order_placed") ?? 0;
    return {
      stages,
      funnel: {
        cartInitiated,
        phoneReceived: stages.get("phone_received") ?? 0,
        paymentInitiated,
        orderPlaced,
      },
      checkoutConversionRate: cartInitiated ? (orderPlaced / cartInitiated) * 100 : 0,
      paymentConversionRate: paymentInitiated ? (orderPlaced / paymentInitiated) * 100 : 0,
    };
  };

  const recent = asFunnel(recentRows);
  const todayTotals = asFunnel(todayRows);
  const stages = recent.stages;

  const payload = {
    ga4: realtimeGa4 ?? { available: false },
    fastrr: {
      // "Available" means the webhook has ever delivered, not that something
      // happened in the last half hour. A quiet hour is not a broken connector.
      available: todayTotals.stages.size > 0 || recent.stages.size > 0,
      funnel: recent.funnel,
      checkoutConversionRate: recent.checkoutConversionRate,
      paymentConversionRate: recent.paymentConversionRate,
      today: todayTotals.funnel,
      todayCheckoutConversionRate: todayTotals.checkoutConversionRate,
      lastEventAt: lastEvent[0]?.last ? new Date(lastEvent[0].last as string).toISOString() : null,
      recentStages: [...stages.entries()].map(([stage, count]) => ({ stage, count })),
    },
  };

  await sql`
    INSERT INTO realtime_snapshot (id, payload, captured_at)
    VALUES (1, ${JSON.stringify(payload)}::jsonb, now())
    ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, captured_at = EXCLUDED.captured_at
  `;

  return { rowsWritten: 1, warnings };
}
