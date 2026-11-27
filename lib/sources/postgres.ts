/**
 * Reads the canonical Postgres store.
 *
 * Every query here is a single indexed scan over a bounded date range. None of
 * them touch a platform API, so a dashboard page load costs a few milliseconds
 * regardless of how slow Meta or Shiprocket happen to be that minute.
 */

import { getSql } from "@/lib/db/client";
import { latestSyncRuns, type SyncStatus } from "@/lib/db/client";
import type {
  CampaignRow,
  Day,
  GeoRow,
  GeoSummary,
  NewsItem,
  Realtime,
  SourceStatus,
  TrafficRow,
} from "@/lib/dashboard/types";
import type { OrderGeoRow } from "@/lib/metrics/order-geography";
import type { FunnelDay } from "@/lib/metrics/checkout-funnel";
import type { AirQualityRow } from "@/lib/metrics/air-quality";
import type { LeadLag } from "@/lib/insights/aqi-lead-lag";
import { REPORTING_TIME_ZONE } from "@/lib/metrics/range";

const num = (value: unknown) => Number(value) || 0;

/**
 * The calendar date of a Postgres `date` column.
 *
 * The driver returns these as JS Date objects at *local* midnight. Calling
 * toISOString() on one converts to UTC first, so in any zone ahead of UTC —
 * India among them — every date shifts back a day. The bug hides on Vercel,
 * whose servers run UTC, and appears only on a developer's machine, which is
 * the worst way round: it makes local verification quietly disagree with
 * production.
 *
 * Reading the local components matches how the driver built the object, and is
 * correct in every timezone.
 */
export const dateKey = (value: unknown): string => {
  if (value instanceof Date) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return String(value).slice(0, 10);
};

/**
 * The earliest and latest dates the database actually holds.
 *
 * Deliberately independent of how many days a caller asked for, which is the
 * whole point. The daily response used to report the first and last row of the
 * window it had just fetched under the name `availableRange`, and the All Time
 * preset treated that as the extent of history — so asking for 320 days
 * reported 320 days of history, the widening asked for 327, that fetch
 * reported 327, and the screen crawled eight days per round trip. Measured at
 * 55 requests and still going after eleven seconds.
 *
 * Two aggregates over a few hundred rows, so it costs about as much as the
 * round trip it rides along with, and it does not move when the loaded window
 * grows.
 */
export async function dailyExtent(): Promise<{ from: string; to: string } | null> {
  const sql = getSql();
  if (!sql) return null;
  const rows = await sql`
    SELECT MIN(date)::text AS from_date, MAX(date)::text AS to_date FROM daily_rollup
  `;
  const row = rows[0] as { from_date?: string | null; to_date?: string | null } | undefined;
  if (!row?.from_date || !row?.to_date) return null;
  return { from: String(row.from_date), to: String(row.to_date) };
}

export async function daily(days: number): Promise<Day[]> {
  const sql = getSql();
  if (!sql) return [];

  const rows = await sql`
    SELECT * FROM daily_rollup
    WHERE date >= CURRENT_DATE - ${days}::integer
    ORDER BY date ASC
  `;

  return rows.map((row) => {
    const revenue = num(row.revenue);
    const orders = num(row.orders);
    const sessions = num(row.sessions);
    return {
      date: dateKey(row.date),
      revenue,
      orders,
      // Which system the day's revenue came from. The rollup has always
      // decided this per day and no screen could see it, so a day where
      // Shopify failed and Shiprocket stood in — the two differ by about
      // 2.5% — was indistinguishable from a real movement.
      revenueSource: String(row.revenue_source ?? "none"),
      sessions,
      spend: num(row.spend),
      cancelled: num(row.cancelled),
      cancelledRevenue: num(row.cancelled_revenue),
      returned: num(row.returned),
      returnedRevenue: num(row.returned_revenue),
      cvr: sessions ? (orders / sessions) * 100 : 0,
      aov: orders ? revenue / orders : 0,
      meta: {
        spend: num(row.meta_spend),
        verifiedRevenue: num(row.meta_verified_revenue),
        verifiedOrders: num(row.meta_verified_orders),
        clicks: num(row.meta_clicks),
        impressions: num(row.meta_impressions),
      },
      google: {
        spend: num(row.google_spend),
        verifiedRevenue: num(row.google_verified_revenue),
        verifiedOrders: num(row.google_verified_orders),
        clicks: num(row.google_clicks),
        impressions: num(row.google_impressions),
      },
    };
  });
}

export async function realtime(): Promise<Realtime | undefined> {
  const sql = getSql();
  if (!sql) return undefined;

  const rows = await sql`SELECT payload, captured_at FROM realtime_snapshot WHERE id = 1`;
  if (rows.length === 0) return undefined;

  const row = rows[0];
  const payload = (row.payload ?? {}) as Realtime;
  return { ...payload, generatedAt: new Date(row.captured_at as string).toISOString() };
}

/**
 * The live snapshot and the last successful sync, in one round trip.
 *
 * Both in one query on purpose. This is the ten-second poll, so a second round
 * trip here is paid six times a minute forever — and if the database is on
 * another continent that is most of a second each time.
 *
 * `lastSyncAt` is what tells the browser that fresh figures have landed. The
 * history request no longer waits for a sync before answering, so without this
 * the page would show what was stored when it loaded and never notice the sync
 * that followed.
 */
export async function realtimeWithSyncState(): Promise<{
  snapshot: Realtime | undefined;
  lastSyncAt: string | null;
}> {
  const sql = getSql();
  if (!sql) return { snapshot: undefined, lastSyncAt: null };

  const rows = await sql`
    SELECT r.payload, r.captured_at, s.last_success_at
    FROM (SELECT 1 AS k) one
    LEFT JOIN realtime_snapshot r ON r.id = 1
    LEFT JOIN sync_state s ON s.job = 'freshness'
  `;
  const row = rows[0];
  if (!row) return { snapshot: undefined, lastSyncAt: null };

  const lastSyncAt = row.last_success_at
    ? new Date(row.last_success_at as string).toISOString()
    : null;

  // captured_at is null when no snapshot has ever been written, which is a
  // valid state meaning "nothing live yet" rather than a failure.
  if (!row.captured_at) return { snapshot: undefined, lastSyncAt };

  const payload = (row.payload ?? {}) as Realtime;
  return {
    snapshot: { ...payload, generatedAt: new Date(row.captured_at as string).toISOString() },
    lastSyncAt,
  };
}

/**
 * Turns sync history into the connector list the Data health screen renders.
 * "Available" means the last run succeeded — not merely that the table exists.
 */
/**
 * What one connector's latest run means for a reader. Pure, so a test can hand
 * it a row and read the sentence back. A killed run used to read as "not ok"
 * with nothing else, which is not something anyone can act on.
 */
export function describeSyncRun(run: SyncStatus): { available: boolean; sheet?: string } {
  if (run.terminated) {
    return {
      available: false,
      sheet: `Did not finish: the run started at ${run.startedAt} and never reported a result — ` +
        `the function was stopped before it could, by a timeout or a crash.`,
    };
  }
  if (run.status === "running") return { available: false, sheet: `Running since ${run.startedAt}.` };
  if (run.status !== "ok") {
    return { available: false, sheet: run.error ? `Last error: ${run.error.slice(0, 120)}` : `Last run ${run.status}.` };
  }
  return { available: true, sheet: run.error ? `Last error: ${run.error.slice(0, 120)}` : undefined };
}

export async function sourceStatus(): Promise<SourceStatus[]> {
  const runs = await latestSyncRuns();
  return runs.map((run) => ({
    source: run.connector,
    rowCount: run.rowsWritten,
    lastRefreshed: run.finishedAt ?? run.startedAt,
    ...describeSyncRun(run),
  }));
}

/**
 * Sessions and orders by place.
 *
 * Read through geo_daily_counted, which carries the sales-channel verdict, so
 * excluding a channel changes this screen on the next page load rather than
 * after a re-sync. Sessions come from GA4, which has no channel, so they are
 * summed across every row; orders are summed only over the channels that
 * count.
 *
 * SUM with FILTER rather than a WHERE clause, so a place that had sessions and
 * no qualifying orders still appears with zero. Dropping it would make the
 * conversion-rate column read as if nobody had visited.
 */
/**
 * City and state rollups, aggregated in the database.
 *
 * `geo()` below returns one row per date per place, because the spike screen
 * needs the dates. The geography screen does not: it groups by place and
 * throws the date away. Over ninety days that meant reading ~36,000 rows to
 * render 313, and over a year 193KB of JSON and a 1.3s response, almost all of
 * it spent moving rows that were about to be summed and discarded.
 *
 * One query rather than two. GROUPING SETS gives the city rollup and the state
 * rollup from a single scan, with GROUPING(city) saying which is which — the
 * flag matters because `city` is NOT NULL DEFAULT '', so an empty city is a
 * real value and cannot be told from a grouping NULL by inspection.
 *
 * The arithmetic is deliberately the same arithmetic. sessions, orders and
 * revenue are the same sums over the same filtered rows, and aov is derived by
 * the same expression summariseGeo() used, so there is one definition of it
 * and it is the one that was there before.
 *
 * cvr is null, as it is in summariseGeo. A place's orders are keyed by
 * delivery address and its sessions by visitor location, so the ratio is not a
 * conversion rate — see lib/metrics/geo.ts. This function was written on a
 * branch cut before that landed and computed the rate; the rebase merged
 * cleanly and silently brought it back, because `number` still satisfies
 * `number | null`. A faster query that reintroduces a withdrawn metric is not
 * a faster query, so there is a test pinning this.
 *
 * One difference, declared rather than discovered: revenue is summed as
 * numeric and cast once, where the old path cast each date's subtotal to float
 * and added those in JavaScript. The SQL answer is the more exact of the two.
 * Ties on revenue are now ordered by state then city, where before they kept
 * the order the places first appeared; every tie that this can reorder is
 * between places with equal revenue.
 */
export async function geoByPlace(
  start: string,
  end: string,
): Promise<{ cities: GeoSummary[]; states: GeoSummary[] }> {
  const sql = getSql();
  if (!sql) return { cities: [], states: [] };

  const rows = await sql`
    SELECT GROUPING(city)                                          AS state_level,
           state,
           COALESCE(city, '')                                      AS city,
           SUM(sessions)::bigint                                   AS sessions,
           COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int    AS orders,
           COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float8 AS revenue
    FROM geo_daily_counted
    WHERE date BETWEEN ${start}::date AND ${end}::date
    GROUP BY GROUPING SETS ((state, city), (state))
    ORDER BY revenue DESC, state, city
  `;

  const cities: GeoSummary[] = [];
  const states: GeoSummary[] = [];
  for (const row of rows) {
    const orders = num(row.orders);
    const revenue = num(row.revenue);
    const sessions = num(row.sessions);
    const entry: GeoSummary = {
      state: String(row.state ?? ""),
      city: Number(row.state_level) === 1 ? "" : String(row.city ?? ""),
      sessions,
      orders,
      revenue,
      // Withheld, not computed. The same as summariseGeo, so the definition
      // does not fork between the screen and the endpoint.
      cvr: null,
      aov: orders ? revenue / orders : 0,
    };
    if (Number(row.state_level) === 1) states.push(entry);
    else cities.push(entry);
  }

  return { cities, states };
}

export async function geo(start: string, end: string): Promise<GeoRow[]> {
  const sql = getSql();
  if (!sql) return [];
  const rows = await sql`
    SELECT date, state, city,
           SUM(sessions)::bigint                                   AS sessions,
           COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int    AS orders,
           COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float  AS revenue
    FROM geo_daily_counted
    WHERE date BETWEEN ${start}::date AND ${end}::date
    GROUP BY date, state, city
    ORDER BY date ASC
  `;
  return rows.map((row) => ({
    date: dateKey(row.date),
    state: String(row.state ?? ""),
    city: String(row.city ?? ""),
    sessions: num(row.sessions),
    orders: num(row.orders),
    revenue: num(row.revenue),
  }));
}

export async function campaigns(start: string, end: string): Promise<CampaignRow[]> {
  const sql = getSql();
  if (!sql) return [];
  const rows = await sql`
    SELECT date, platform, account_id, campaign_id, campaign_name,
           adset_id, adset_name, ad_id, ad_name,
           spend, impressions, clicks, verified_orders, verified_revenue
    FROM campaign_daily
    WHERE date BETWEEN ${start}::date AND ${end}::date
    ORDER BY date ASC
  `;
  return rows.map((row) => ({
    date: dateKey(row.date),
    platform: row.platform === "google" ? "google" : "meta",
    accountId: String(row.account_id ?? ""),
    campaignId: String(row.campaign_id ?? ""),
    campaignName: String(row.campaign_name ?? ""),
    adsetId: String(row.adset_id ?? ""),
    adsetName: String(row.adset_name ?? ""),
    adId: String(row.ad_id ?? ""),
    adName: String(row.ad_name ?? ""),
    spend: num(row.spend),
    impressions: num(row.impressions),
    clicks: num(row.clicks),
    verifiedOrders: num(row.verified_orders),
    verifiedRevenue: num(row.verified_revenue),
  }));
}

/** Sessions and orders by UTM, filtered on the sales channel exactly as geo() is. */
export async function traffic(start: string, end: string): Promise<TrafficRow[]> {
  const sql = getSql();
  if (!sql) return [];
  // Grouped to the three dimensions that are read. campaign and landing_page
  // were in the GROUP BY and in no consumer, and they are what multiplied the
  // row count: every source/medium pair split again by each campaign it ran
  // and each page it landed on. The sums are unchanged — dropping a dimension
  // from a GROUP BY can only combine rows, never alter a total.
  //
  // Revenue is summed as numeric and cast once rather than per sub-row and
  // added in JavaScript, so the figure is the more exact of the two.
  const rows = await sql`
    SELECT date, source, medium,
           SUM(sessions)::bigint                                    AS sessions,
           COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int     AS orders,
           COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float8  AS revenue
    FROM traffic_daily_counted
    WHERE date BETWEEN ${start}::date AND ${end}::date
    GROUP BY date, source, medium
    ORDER BY date ASC
  `;
  return rows.map((row) => ({
    date: dateKey(row.date),
    source: String(row.source ?? ""),
    medium: String(row.medium ?? ""),
    sessions: num(row.sessions),
    orders: num(row.orders),
    revenue: num(row.revenue),
  }));
}

export async function news(limit: number): Promise<NewsItem[]> {
  const sql = getSql();
  if (!sql) return [];
  const rows = await sql`
    -- At most three stories per topic. Without this a single busy category —
    -- a competitor launch covered by twenty outlets — fills the whole panel and
    -- buries the AQI and policy news the business actually reacts to.
    SELECT url, title, source, summary, topic, state, relevance, coverage, published_at
    FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY topic ORDER BY relevance DESC, coverage DESC, published_at DESC NULLS LAST
      ) AS rank
      FROM news_items
      WHERE topic <> 'other'
    ) ranked
    WHERE rank <= 3
    ORDER BY relevance DESC, coverage DESC, published_at DESC NULLS LAST
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    url: String(row.url),
    title: String(row.title),
    source: String(row.source ?? ""),
    summary: String(row.summary ?? ""),
    topic: String(row.topic ?? ""),
    state: row.state ? String(row.state) : null,
    relevance: Number(row.relevance) || 0,
    coverage: Number(row.coverage) || 1,
    publishedAt: row.published_at ? new Date(row.published_at as string).toISOString() : null,
  }));
}

/**
 * State -> City -> Pincode order geography, from one commerce source.
 *
 * Shopify by default: Shiprocket's endpoint serves only its most recent 341
 * orders, so it cannot reach the seasons worth studying, while Shopify holds
 * the same orders for two years. The two disagree by around 2.5% over the
 * window they share, so a range is answered from one source throughout rather
 * than stitched — a seam mid-chart with nothing explaining it is worse than
 * the shorter history.
 */
export type OrderGeoRollup = {
  /** What the place rows add up to, which is not the authoritative total. */
  distributed: { orders: number; revenue: number; cancelled: number; returned: number };
  /** What the stored data covers, as distinct from what was asked for. */
  coverage: { first: string; last: string; days: number } | null;
  /**
   * The three headline counts, each with the blank handling the screen had.
   *
   * They are not the same rule, and the differences were accidents of how the
   * component wrote them — but they are the shipped definitions, so they are
   * reproduced rather than tidied:
   *
   *   states   distinct state, blanks excluded. The component mapped to
   *            x.state and called .filter(Boolean).
   *   cities   distinct (state, city) pairs, blanks INCLUDED. It filtered a
   *            template string `${state}|${city}`, which always contains the
   *            pipe and is therefore never falsy, so nothing was ever dropped.
   *   pincodes distinct pincode, blanks excluded.
   */
  counts: { states: number; cities: number; pincodes: number };
  levels: OrderGeoLevelRow[];
};

export type OrderGeoLevelRow = {
  level: "state" | "city";
  state: string;
  city: string;
  /** This place's earliest date in range, for reproducing the old tie order. */
  firstSeen: string;
  orders: number;
  revenue: number;
  cancelled: number;
  cancelledRevenue: number;
  returned: number;
  returnedRevenue: number;
};

/**
 * State and city rollups, the totals, the coverage and the headline counts,
 * from one scan.
 *
 * orderGeography() groups by date as well as place, because the CSV export
 * writes a row per pincode per day and counts the days a pincode sold on. The
 * screen does not: it sums every date away and then groups three times in
 * JavaScript. Over a year that is one row per pincode per day read out of the
 * database to produce 678 cities and 36 states, and it measured 713ms with a
 * 576KB response.
 *
 * GROUPING SETS gives both levels and the grand total in one pass. The
 * grand-total row carries the coverage and the counts too, since COUNT(DISTINCT
 * date) and the three distinct-place counts are aggregates over the same
 * filtered rows — asking for them separately would be three more scans.
 *
 * The sums are the same sums. Dropping date from the grouping can only combine
 * rows. Revenue is summed as numeric and cast once rather than per date and
 * added in JavaScript, so the figure is the more exact of the two.
 */
export async function orderGeoRollup(
  start: string,
  end: string,
  source: "shopify" | "shiprocket" = "shopify",
): Promise<OrderGeoRollup | null> {
  const sql = getSql();
  if (!sql) return null;

  const rows = await sql`
    SELECT GROUPING(state) AS g_state,
           GROUPING(city)  AS g_city,
           COALESCE(state, '') AS state,
           COALESCE(city, '')  AS city,
           SUM(orders)::int                       AS orders,
           SUM(revenue)::float8                   AS revenue,
           SUM(cancelled)::int                    AS cancelled,
           SUM(cancelled_revenue)::float8         AS cancelled_revenue,
           SUM(returned)::int                     AS returned,
           SUM(returned_revenue)::float8          AS returned_revenue,
           -- Only meaningful on the grand-total row, where they describe the
           -- whole filtered set rather than one place.
           -- On a place row this is that place's first appearance, which is
           -- what the old JavaScript rollup broke ties by: it iterated rows
           -- ordered by date and inserted into a Map, and a stable sort then
           -- left equal-ranked places in first-seen order. On the grand-total
           -- row it is the coverage start.
           MIN(date)::text                        AS first_date,
           MAX(date)::text                        AS last_date,
           COUNT(DISTINCT date)::int              AS days,
           COUNT(DISTINCT state) FILTER (WHERE state <> '')::int     AS n_states,
           COUNT(DISTINCT (state, city))::int                        AS n_cities,
           COUNT(DISTINCT pincode) FILTER (WHERE pincode <> '')::int AS n_pincodes
    FROM order_geo_daily_counted
    WHERE date BETWEEN ${start}::date AND ${end}::date
      AND source = ${source}
      AND counted
    GROUP BY GROUPING SETS ((state, city), (state), ())
  `;

  const levels: OrderGeoLevelRow[] = [];
  let distributed = { orders: 0, revenue: 0, cancelled: 0, returned: 0 };
  let coverage: OrderGeoRollup["coverage"] = null;
  let counts = { states: 0, cities: 0, pincodes: 0 };

  for (const row of rows) {
    const atState = Number(row.g_state) === 1;
    const atCity = Number(row.g_city) === 1;

    if (atState) {
      // The grand total: no state, no city. Carries coverage and counts.
      distributed = {
        orders: num(row.orders), revenue: num(row.revenue),
        cancelled: num(row.cancelled), returned: num(row.returned),
      };
      counts = {
        states: num(row.n_states), cities: num(row.n_cities), pincodes: num(row.n_pincodes),
      };
      coverage = row.first_date
        ? { first: String(row.first_date), last: String(row.last_date), days: num(row.days) }
        : null;
      continue;
    }

    levels.push({
      level: atCity ? "state" : "city",
      state: String(row.state ?? ""),
      city: atCity ? "" : String(row.city ?? ""),
      firstSeen: String(row.first_date ?? ""),
      orders: num(row.orders), revenue: num(row.revenue),
      cancelled: num(row.cancelled), cancelledRevenue: num(row.cancelled_revenue),
      returned: num(row.returned), returnedRevenue: num(row.returned_revenue),
    });
  }

  return { distributed, coverage, counts, levels };
}

export type OrderGeoPincodeRow = {
  pincode: string;
  /** This pincode's earliest date in range, for reproducing the old tie order. */
  firstSeen: string;
  /** The spelling most of this pincode's orders used. */
  state: string;
  city: string;
  orders: number;
  revenue: number;
  cancelled: number;
  cancelledRevenue: number;
  returned: number;
  returnedRevenue: number;
};

/**
 * Every pincode in the range, summed and labelled, grouped in the database.
 *
 * A pincode is grouped by itself and never by the name beside it. Shopify's
 * city field is typed by the customer, so 201301 arrives as Gautam Buddha
 * Nagar, Greater Noida West, Noida and "Noda"; keyed on the name too, 462
 * pincodes split into separate rows and 5,522 orders spread across them. The
 * label shown is whichever spelling most of the orders used, which is an
 * argmax rather than a sum — so it is a window function here rather than a
 * tally built in JavaScript.
 *
 * Deliberately returns every pincode rather than a ranked page. The screen
 * takes the top twenty and the drill-down filters by place, but the count of
 * distinct pincodes is a headline figure and the CSV export is a separate
 * endpoint that must keep working. Grouping is what costs the time; 2,294 rows
 * of output do not.
 *
 * One declared difference. Ordering, share and AOV are still derived in
 * TypeScript by the same expressions, so a tie on the ranked field resolves
 * identically — except for a tie on *both* the ranked field and orders, which
 * the old path broke by whichever pincode appeared first by date. That order
 * cannot be reconstructed from a date-less grouping, so exact ties now resolve
 * by pincode ascending. The same applies to a pincode whose two spellings
 * carry exactly equal orders: the label is the alphabetically first rather
 * than the earliest seen.
 */
export async function orderGeoPincodes(
  start: string,
  end: string,
  source: "shopify" | "shiprocket" = "shopify",
): Promise<OrderGeoPincodeRow[]> {
  const sql = getSql();
  if (!sql) return [];

  const rows = await sql`
    WITH per_label AS (
      SELECT pincode, state, city,
             SUM(orders)::int               AS orders,
             SUM(revenue)::numeric          AS revenue,
             SUM(cancelled)::int            AS cancelled,
             SUM(cancelled_revenue)::numeric AS cancelled_revenue,
             SUM(returned)::int             AS returned,
             SUM(returned_revenue)::numeric AS returned_revenue,
             MIN(date)                      AS first_seen
      FROM order_geo_daily_counted
      WHERE date BETWEEN ${start}::date AND ${end}::date
        AND source = ${source}
        AND counted
      GROUP BY pincode, state, city
    ),
    totals AS (
      SELECT pincode,
             SUM(orders)::int              AS orders,
             SUM(revenue)::float8          AS revenue,
             SUM(cancelled)::int           AS cancelled,
             SUM(cancelled_revenue)::float8 AS cancelled_revenue,
             SUM(returned)::int            AS returned,
             SUM(returned_revenue)::float8 AS returned_revenue,
             MIN(first_seen)::text         AS first_seen
      FROM per_label GROUP BY pincode
    ),
    label AS (
      SELECT pincode, state, city,
             -- first_seen before the alphabet: two spellings with exactly
             -- equal orders resolve to the one seen first, which is what the
             -- JavaScript tally did — it iterated date-ordered rows and a
             -- stable sort left the earliest-seen label on top. Comparing the
             -- live response before and after caught this: 641028 flipped from
             -- "Coimbatore," to "Coimbatore" on equal orders.
             ROW_NUMBER() OVER (
               PARTITION BY pincode ORDER BY orders DESC, first_seen, state, city
             ) AS rn
      FROM per_label
    )
    SELECT t.pincode, l.state, l.city,
           t.orders, t.revenue, t.cancelled, t.cancelled_revenue,
           t.returned, t.returned_revenue, t.first_seen
    FROM totals t JOIN label l ON l.pincode = t.pincode AND l.rn = 1
  `;

  return rows.map((row) => ({
    pincode: String(row.pincode ?? ""),
    firstSeen: String(row.first_seen ?? ""),
    state: String(row.state ?? ""),
    city: String(row.city ?? ""),
    orders: num(row.orders),
    revenue: num(row.revenue),
    cancelled: num(row.cancelled),
    cancelledRevenue: num(row.cancelled_revenue),
    returned: num(row.returned),
    returnedRevenue: num(row.returned_revenue),
  }));
}

export async function orderGeography(
  start: string,
  end: string,
  source: "shopify" | "shiprocket" = "shopify",
): Promise<OrderGeoRow[]> {
  const sql = getSql();
  if (!sql) return [];
  const rows = await sql`
    SELECT date, state, city, pincode,
           SUM(orders)::int                     AS orders,
           SUM(revenue)::float                  AS revenue,
           SUM(cancelled)::int                  AS cancelled,
           SUM(cancelled_revenue)::float        AS cancelled_revenue,
           SUM(returned)::int                   AS returned,
           SUM(returned_revenue)::float         AS returned_revenue
    FROM order_geo_daily_counted
    WHERE date BETWEEN ${start}::date AND ${end}::date
      AND source = ${source}
      AND counted
    GROUP BY date, state, city, pincode
    ORDER BY date ASC
  `;
  return rows.map((row) => ({
    date: dateKey(row.date), state: String(row.state ?? ""), city: String(row.city ?? ""),
    pincode: String(row.pincode ?? ""), orders: num(row.orders), revenue: num(row.revenue),
    cancelled: num(row.cancelled), cancelledRevenue: num(row.cancelled_revenue),
    returned: num(row.returned), returnedRevenue: num(row.returned_revenue),
  }));
}

/**
 * Checkout funnel counts per calendar day, grouped in the reporting timezone.
 *
 * `checkout_events` is bucketed by minute in UTC, so the day boundary has to be
 * applied explicitly. Grouping on the raw timestamp would file everything from
 * 00:00–05:29 IST under the previous day — five and a half hours of every
 * morning's carts landing on yesterday's row.
 *
 * The wide `bucket` bounds are a pre-filter so `checkout_events_bucket_idx` can
 * be used: wrapping the column in AT TIME ZONE makes the predicate
 * unindexable, which means a full scan on every page load. The bounds are
 * deliberately a day loose either side, and the exact IST predicate that
 * follows does the real trimming.
 *
 * Also returns the window actually covered, because the webhook has only been
 * live since it was wired up: asking for a year and receiving three weeks is
 * correct, and indistinguishable from a broken filter without it.
 */
export async function checkoutFunnel(
  start: string,
  end: string,
): Promise<{ rows: FunnelDay[]; coverage: { first: string; last: string } | null }> {
  const sql = getSql();
  if (!sql) return { rows: [], coverage: null };

  const rows = await sql`
    SELECT to_char((bucket AT TIME ZONE ${REPORTING_TIME_ZONE})::date, 'YYYY-MM-DD') AS day,
           SUM(CASE WHEN stage = 'cart_initiated'    THEN count ELSE 0 END)::int AS carts,
           SUM(CASE WHEN stage = 'phone_received'    THEN count ELSE 0 END)::int AS phone,
           SUM(CASE WHEN stage = 'payment_initiated' THEN count ELSE 0 END)::int AS payment,
           SUM(CASE WHEN stage = 'order_placed'      THEN count ELSE 0 END)::int AS orders,
           SUM(CASE WHEN stage = 'abandoned'         THEN count ELSE 0 END)::int AS abandoned,
           SUM(CASE WHEN stage = 'other'             THEN count ELSE 0 END)::int AS other
    FROM checkout_events
    WHERE bucket >= ${start}::date - interval '1 day'
      AND bucket <  ${end}::date + interval '2 days'
      AND (bucket AT TIME ZONE ${REPORTING_TIME_ZONE})::date
            BETWEEN ${start}::date AND ${end}::date
    GROUP BY 1
    ORDER BY 1 ASC
  `;

  // The extent of stored history, independent of what was asked for.
  const span = await sql`
    SELECT to_char(MIN((bucket AT TIME ZONE ${REPORTING_TIME_ZONE})::date), 'YYYY-MM-DD') AS first,
           to_char(MAX((bucket AT TIME ZONE ${REPORTING_TIME_ZONE})::date), 'YYYY-MM-DD') AS last
    FROM checkout_events
  `;

  return {
    rows: rows.map((row) => ({
      date: String(row.day),
      carts: num(row.carts), phone: num(row.phone), payment: num(row.payment),
      orders: num(row.orders), abandoned: num(row.abandoned), other: num(row.other),
    })),
    coverage: span[0]?.first ? { first: String(span[0].first), last: String(span[0].last) } : null,
  };
}

/**
 * Stored air-quality readings for a range, plus how far the history reaches.
 *
 * Coverage is returned for the same reason the order-geography read returns
 * it: readings begin when the backfill was first run, so asking for two years
 * and receiving eight months is correct and otherwise indistinguishable from
 * a broken filter.
 */
export async function airQuality(
  start: string,
  end: string,
): Promise<{ rows: AirQualityRow[]; coverage: { first: string; last: string; days: number } | null }> {
  const sql = getSql();
  if (!sql) return { rows: [], coverage: null };

  const rows = await sql`
    SELECT to_char(date, 'YYYY-MM-DD') AS day, zone, state,
           pm25_mean, pm25_peak, pm10_mean, category
    FROM air_quality_daily
    WHERE date BETWEEN ${start}::date AND ${end}::date
    ORDER BY date ASC, zone ASC
  `;

  const span = await sql`
    SELECT to_char(MIN(date), 'YYYY-MM-DD') AS first,
           to_char(MAX(date), 'YYYY-MM-DD') AS last,
           COUNT(DISTINCT date)::int AS days
    FROM air_quality_daily
  `;

  return {
    rows: rows.map((row) => ({
      date: String(row.day),
      zone: String(row.zone ?? ""),
      state: String(row.state ?? ""),
      pm25Mean: row.pm25_mean === null ? null : num(row.pm25_mean),
      pm25Peak: row.pm25_peak === null ? null : num(row.pm25_peak),
      pm10Mean: row.pm10_mean === null ? null : num(row.pm10_mean),
      category: row.category === null ? null : String(row.category),
    })),
    coverage: span[0]?.first
      ? { first: String(span[0].first), last: String(span[0].last), days: Number(span[0].days) }
      : null,
  };
}

/**
 * Orders per zone per day, for setting sales beside the air that week.
 *
 * Joined on the zone's city list rather than on state: an order from Gurugram
 * belongs to the Gurugram–Noida–Faridabad reading, not to Haryana at large,
 * and a Delhi NCR zone spans three states by design.
 */
export async function ordersByZone(
  start: string,
  end: string,
  zoneCities: Array<{ zone: string; cities: string[] }>,
): Promise<Array<{ date: string; zone: string; orders: number; revenue: number }>> {
  const sql = getSql();
  if (!sql || !zoneCities.length) return [];

  // One flat lookup table, built in TypeScript and passed as two arrays. A
  // query assembled by string concatenation per zone would be both slower and
  // an injection surface for data that ultimately comes from customers.
  const cityNames: string[] = [];
  const zoneNames: string[] = [];
  for (const entry of zoneCities) {
    for (const city of entry.cities) {
      cityNames.push(city.toLowerCase());
      zoneNames.push(entry.zone);
    }
  }

  const rows = await sql`
    SELECT to_char(o.date, 'YYYY-MM-DD') AS day, m.zone,
           SUM(o.orders)::int AS orders, SUM(o.revenue)::float AS revenue
    FROM order_geo_daily_counted o
    JOIN unnest(${cityNames}::text[], ${zoneNames}::text[]) AS m(city, zone)
      ON lower(o.city) = m.city
    WHERE o.date BETWEEN ${start}::date AND ${end}::date
      AND o.counted
    GROUP BY 1, 2
    ORDER BY 1 ASC
  `;

  return rows.map((row) => ({
    date: String(row.day),
    zone: String(row.zone),
    orders: num(row.orders),
    revenue: num(row.revenue),
  }));
}

/**
 * News for one topic, or everything, newest and most relevant first.
 *
 * Separate from `news()` above, which caps each topic at three so one busy
 * category cannot fill the Insights panel. A screen devoted to news wants the
 * opposite: everything in the chosen topic, because the reader has already
 * said which topic they care about.
 */
export async function newsByTopic(
  topic: string,
  limit: number,
  sinceDays: number,
  /**
   * Relevance ranks the most consequential story first, which is right for
   * deciding what to read and wrong for answering "is this current". Sorted by
   * relevance, a story from this morning sits below yesterday's heavily
   * covered one, and the screen reads as a stale crawler.
   */
  sort: "relevance" | "newest" = "relevance",
): Promise<NewsItem[]> {
  const sql = getSql();
  if (!sql) return [];

  const newest = sort === "newest";

  // Written out rather than interpolated: an ORDER BY built from a string is
  // the one place a tagged template cannot protect the query.
  const rows = topic
    ? newest
      ? await sql`
          SELECT url, title, source, summary, topic, state, relevance, coverage, published_at
          FROM news_items
          WHERE topic = ${topic}
            AND (published_at IS NULL OR published_at >= now() - make_interval(days => ${sinceDays}))
          ORDER BY published_at DESC NULLS LAST, relevance DESC
          LIMIT ${limit}
        `
      : await sql`
          SELECT url, title, source, summary, topic, state, relevance, coverage, published_at
          FROM news_items
          WHERE topic = ${topic}
            AND (published_at IS NULL OR published_at >= now() - make_interval(days => ${sinceDays}))
          ORDER BY relevance DESC, coverage DESC, published_at DESC NULLS LAST
          LIMIT ${limit}
        `
    : newest
      ? await sql`
          SELECT url, title, source, summary, topic, state, relevance, coverage, published_at
          FROM news_items
          WHERE topic <> 'other'
            AND (published_at IS NULL OR published_at >= now() - make_interval(days => ${sinceDays}))
          ORDER BY published_at DESC NULLS LAST, relevance DESC
          LIMIT ${limit}
        `
      : await sql`
          SELECT url, title, source, summary, topic, state, relevance, coverage, published_at
          FROM news_items
          WHERE topic <> 'other'
            AND (published_at IS NULL OR published_at >= now() - make_interval(days => ${sinceDays}))
          ORDER BY relevance DESC, coverage DESC, published_at DESC NULLS LAST
          LIMIT ${limit}
        `;

  return rows.map((row) => ({
    url: String(row.url),
    title: String(row.title),
    source: String(row.source ?? ""),
    summary: String(row.summary ?? ""),
    topic: String(row.topic ?? ""),
    state: row.state === null ? null : String(row.state),
    relevance: num(row.relevance),
    coverage: num(row.coverage) || 1,
    publishedAt: row.published_at ? new Date(row.published_at as string).toISOString() : null,
  }));
}

/** How many stories sit under each topic, for the tab counts. */
export async function newsCounts(sinceDays: number): Promise<Record<string, number>> {
  const sql = getSql();
  if (!sql) return {};
  const rows = await sql`
    SELECT topic, COUNT(*)::int AS n
    FROM news_items
    WHERE topic <> 'other'
      AND (published_at IS NULL OR published_at >= now() - make_interval(days => ${sinceDays}))
    GROUP BY topic
  `;
  return Object.fromEntries(rows.map((row) => [String(row.topic), num(row.n)]));
}

/** The newest story's publication time — the real answer to "is this current". */
export async function newestStoryAt(): Promise<string | null> {
  const sql = getSql();
  if (!sql) return null;
  const rows = await sql`SELECT MAX(published_at) AS newest FROM news_items`;
  return rows[0]?.newest ? new Date(rows[0].newest as string).toISOString() : null;
}

/** When the crawler last wrote anything, so the screen can say how old it is. */
export async function newsFreshness(): Promise<string | null> {
  const sql = getSql();
  if (!sql) return null;
  const rows = await sql`SELECT MAX(fetched_at) AS last FROM news_items`;
  return rows[0]?.last ? new Date(rows[0].last as string).toISOString() : null;
}

/**
 * Each zone's measured lead between bad air and orders, as last computed.
 *
 * Read rather than measured. The measurement loads every air reading and every
 * zone-day of orders stored — deliberately unbounded, because a lead is a
 * property of a zone over years — and then runs four statistical tests per
 * zone. Doing that on the request path put the whole of it in front of the
 * spike tracker's first row, for every reader, to produce the same answer each
 * time.
 *
 * Returns an empty map when nothing has been computed yet, which is the signal
 * for the caller to measure it the slow way rather than claim no zone leads.
 */
export async function zoneLeads(): Promise<Map<string, LeadLag>> {
  const sql = getSql();
  if (!sql) return new Map();
  try {
    const rows = await sql`
      SELECT zone, lag, lag_gap_points, lag_z, lag_observations, lags_searched
      FROM zone_air_response
      WHERE lag IS NOT NULL
    `;
    return new Map(
      rows.map((row) => [
        String(row.zone),
        {
          zone: String(row.zone),
          lag: Number(row.lag) || 0,
          gapPoints: Number(row.lag_gap_points) || 0,
          z: Number(row.lag_z) || 0,
          observations: Number(row.lag_observations) || 0,
          lagsSearched: Number(row.lags_searched) || 0,
        },
      ]),
    );
  } catch {
    return new Map();
  }
}

/**
 * The sales-channel allowlist as the database holds it.
 *
 * The reads do not need this — they filter inside the views, where the rule is
 * written once — so it exists for the two places that have to *say* what is
 * being counted: the Data health screen, and the sync's own warnings. A screen
 * that states the rule from a second copy of it will eventually state it
 * wrongly.
 *
 * Returns an empty list when the table is missing, which is how the callers
 * know to fall back to the list the code carries.
 */
export async function salesChannels(): Promise<
  Array<{ channel: string; label: string; included: boolean; note: string }>
> {
  const sql = getSql();
  if (!sql) return [];
  try {
    const rows = await sql`
      SELECT channel, label, included, note
      FROM sales_channels ORDER BY included DESC, label ASC, channel ASC
    `;
    return rows.map((row) => ({
      channel: String(row.channel ?? ""),
      label: String(row.label ?? "") || String(row.channel ?? ""),
      included: row.included === true,
      note: String(row.note ?? ""),
    }));
  } catch {
    // The table arrives with a migration that runs at build time. A deploy that
    // reaches the app before the migration finishes should show the code's list
    // rather than an error.
    return [];
  }
}

/**
 * Orders and revenue for a range straight from the commerce ledger.
 *
 * Exists so a screen built on a different table can check itself against the
 * number the Overview shows. Order Geography reported ₹10.86L for a day the
 * Overview reported ₹60.6K, and nothing anywhere noticed: the two read
 * different tables, and only one of them could correct itself when an order
 * stopped qualifying. Two screens disagreeing about the same day is always a
 * bug, and it should not need a person to spot it.
 */
export async function commerceTotals(
  start: string,
  end: string,
): Promise<{ orders: number; revenue: number } | null> {
  const sql = getSql();
  if (!sql) return null;
  const rows = await sql`
    SELECT SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
    FROM commerce_daily_counted
    WHERE date BETWEEN ${start}::date AND ${end}::date
      AND source = 'shopify'
      AND counted
  `;
  if (!rows[0] || rows[0].orders === null) return null;
  return { orders: num(rows[0].orders), revenue: num(rows[0].revenue) };
}
