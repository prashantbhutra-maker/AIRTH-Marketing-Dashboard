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
import { upsert, clearSharedColumns, dropEmptyRows } from "@/lib/db/upsert";
import { acquireLease, releaseLease, SHARED_ROW_LEASE, LEASE_MINUTES } from "./coordination";
import { canonicalCity, canonicalState } from "@/lib/metrics/place";
import * as ga4 from "@/lib/connectors/ga4";

export type AnalyticsSyncResult = {
  rowsWritten: number;
  days: number;
  geoRows: number;
  trafficRows: number;
  /** Another writer held the lease, so nothing ran. Not a success, not a failure. */
  skipped?: boolean;
  warnings: string[];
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
export async function syncAnalytics(startDate: string, endDate: string): Promise<AnalyticsSyncResult> {
  const lease = await acquireLease(SHARED_ROW_LEASE, LEASE_MINUTES);
  if (!lease) {
    return {
      rowsWritten: 0, days: 0, geoRows: 0, trafficRows: 0, skipped: true,
      warnings: ["Another sync is writing the shared rows; GA4 was not fetched."],
    };
  }
  try {
    return await runAnalyticsSync(startDate, endDate);
  } finally {
    await releaseLease(lease);
  }
}

async function runAnalyticsSync(startDate: string, endDate: string): Promise<AnalyticsSyncResult> {
  const sql = requireSql();
  const warnings: string[] = [];
  let rowsWritten = 0;

  if (!ga4.configured()) {
    return { rowsWritten: 0, days: 0, geoRows: 0, trafficRows: 0, warnings: ["GA4 is not configured."] };
  }

  // Settled independently: the geo report is by far the largest and most likely
  // to fail, and losing it should not cost the daily session totals.
  const [dailyResult, geoResult, trafficResult] = await Promise.allSettled([
    ga4.fetchSessionsDaily(startDate, endDate),
    ga4.fetchGeoSessions(startDate, endDate),
    ga4.fetchTrafficSessions(startDate, endDate),
  ]);

  // ------------------------------------------------------ daily sessions
  if (dailyResult.status === "fulfilled") {
    rowsWritten += await upsert(sql, {
      table: "sessions_daily",
      columns: ["date", "sessions", "users", "new_users", "views", "engaged"],
      conflict: ["date"],
      rows: dailyResult.value.map((row) => [
        row.date, row.sessions, row.users, row.newUsers, row.views, row.engaged,
      ]),
    });
  } else {
    warnings.push(`GA4 daily sessions: ${dailyResult.reason}`);
  }

  // ----------------------------------------------------------- geography
  let geoRows = 0;
  if (geoResult.status === "fulfilled") {
    // Collapse to one row per date/state/city; GA4 splits by country as well.
    const byPlace = new Map<string, { date: string; state: string; city: string; sessions: number }>();
    for (const row of geoResult.value) {
      const state = canonicalState(row.state);
      const city = canonicalCity(row.city);
      const key = `${row.date}|${state}|${city}`;
      const entry = byPlace.get(key) ?? { date: row.date, state, city, sessions: 0 };
      entry.sessions += row.sessions;
      byPlace.set(key, entry);
    }

    // Cleared before the reload, because an upsert cannot express a deletion.
    //
    // Three upserts here and, until now, no clears: a city that stopped having
    // sessions kept the count it had when it last did, for good. GA4's own
    // geography shifts constantly — it reassigns a city, or drops one below its
    // reporting threshold — so these rows do not merely go stale, they
    // accumulate. Guarded on the fetch having succeeded rather than on it
    // having returned rows, the same way the commerce clears are: a range
    // zeroed and then not refilled turns an outage into data loss.
    await clearSharedColumns(sql, "geo_daily", startDate, endDate, ["sessions"]);

    // One statement, not one per row. At ~3,600 rows the per-row version made
    // ~3,600 round trips and could not finish inside a function timeout.
    geoRows = await upsert(sql, {
      table: "geo_daily",
      columns: ["date", "state", "city", "channel", "sessions"],
      conflict: ["date", "state", "city", "channel"],
      // Only sessions: orders and revenue belong to the commerce sync, on its
      // own rows. GA4 reports no sales channel, hence the empty one.
      updateColumns: ["sessions"],
      rows: [...byPlace.values()].map((entry) => [
        entry.date, entry.state, entry.city, "", entry.sessions,
      ]),
    });
    rowsWritten += geoRows;
    await dropEmptyRows(sql, "geo_daily", startDate, endDate, ["sessions", "orders", "revenue"]);
  } else {
    warnings.push(`GA4 geography: ${geoResult.reason}`);
  }

  // -------------------------------------------------------------- traffic
  let trafficRows = 0;
  if (trafficResult.status === "fulfilled") {
    const byChannel = new Map<
      string,
      { date: string; source: string; medium: string; campaign: string; landingPage: string; sessions: number }
    >();
    for (const row of trafficResult.value) {
      const key = `${row.date}|${row.source}|${row.medium}|${row.campaign}|${row.landingPage}`;
      const entry =
        byChannel.get(key) ??
        {
          date: row.date,
          source: row.source,
          medium: row.medium,
          campaign: row.campaign,
          landingPage: row.landingPage,
          sessions: 0,
        };
      entry.sessions += row.sessions;
      byChannel.set(key, entry);
    }

    await clearSharedColumns(sql, "traffic_daily", startDate, endDate, ["sessions"]);

    trafficRows = await upsert(sql, {
      table: "traffic_daily",
      columns: ["date", "source", "medium", "campaign", "landing_page", "channel", "sessions"],
      conflict: ["date", "source", "medium", "campaign", "landing_page", "channel"],
      updateColumns: ["sessions"],
      rows: [...byChannel.values()].map((entry) => [
        entry.date, entry.source, entry.medium, entry.campaign, entry.landingPage, "",
        entry.sessions,
      ]),
    });
    rowsWritten += trafficRows;
    await dropEmptyRows(sql, "traffic_daily", startDate, endDate, ["sessions", "orders", "revenue"]);
  } else {
    warnings.push(`GA4 traffic: ${trafficResult.reason}`);
  }

  return {
    rowsWritten,
    days: dailyResult.status === "fulfilled" ? dailyResult.value.length : 0,
    geoRows,
    trafficRows,
    warnings,
  };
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
