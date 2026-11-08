/**
 * Reads Shopify and the store side by side, and changes neither.
 *
 * Every safeguard built so far refuses a bad write. None of them can say
 * whether what is already stored is right — the GraphQL comment that broke the
 * Shopify fetch survived three rounds of fixes precisely because nothing ever
 * compared a stored total against its source. This does that comparison, and
 * nothing else.
 *
 * ---------------------------------------------------------------------------
 * Read-only is a property of the code, not a promise in a comment
 *
 * Nothing here writes. It calls the connector's fetch directly rather than the
 * sync, so no clear, no upsert and no lease are involved, and it takes no part
 * in coordination because it has nothing to coordinate. A test asserts the
 * absence of every write helper in this file; the guarantee is worth more than
 * the convenience of reusing syncCommerce.
 *
 * ---------------------------------------------------------------------------
 * It also answers the T-10 question
 *
 * Dates written before the channel column carry `channel = ''` and are counted
 * exactly as they were written, which was under the old ingest-time filter. So
 * the same date can report different revenue depending only on when it was
 * last synced. Working out what a historical correction would do needs the
 * figures a re-sync *would* produce — and that is this same fetch, with the
 * write left out.
 *
 * No customer information is read or returned. Order names like "#17592" are
 * references, not people; nothing here touches a name, email, phone or street.
 */

import { getSql } from "@/lib/db/client";
import * as shopify from "@/lib/connectors/shopify";
import { normaliseChannel, allowedChannelNames } from "@/lib/metrics/sales-channel";
import { netOrderValue } from "@/lib/metrics/revenue";

export type ChannelLine = {
  channel: string;
  /** Whether the current rules count this channel as revenue. */
  counted: boolean;
  shopifyOrders: number;
  shopifyRevenue: number;
  shopifyCancelled: number;
  shopifyRefunded: number;
};

export type DateLine = {
  date: string;
  shopifyOrders: number;
  shopifyRevenue: number;
  storedOrders: number;
  storedRevenue: number;
  /** Positive when Shopify has more than the store does. */
  orderGap: number;
  revenueGap: number;
  /** True when this date's rows pre-date the channel column. */
  legacy: boolean;
};

export type Reconciliation = {
  range: { start: string; end: string };
  /**
   * Shopify's own count, when it could be taken.
   *
   * Conclusive only at EXACT precision over the same window as the fetch.
   * Anything else is a hint: Shopify caps counts and does not guarantee
   * exactness on a filtered query.
   */
  shopifyCount: { count: number; precision: string; conclusive: boolean } | null;
  fetched: { orders: number; countedOrders: number; revenue: number; countedRevenue: number };
  stored: { orders: number; revenue: number; cancelled: number };
  byDate: DateLine[];
  byChannel: ChannelLine[];
  /**
   * Dates whose totals disagree, with the orders Shopify has on them.
   *
   * Candidates, never confirmed, and the distinction is not pedantry. The
   * store holds daily totals per channel — it does not hold order references —
   * so when a date is one order short there is no way to say *which* order is
   * missing. Listing every Shopify order on that date is as far as the stored
   * data supports, and calling that "the missing orders" would be inventing a
   * precision the data cannot carry.
   */
  possibleDiscrepancies: Array<{
    date: string;
    orderGap: number;
    revenueGap: number;
    candidates: string[];
  }>;
  legacy: { dates: number; orders: number; revenue: number };
  /** What applying today's channel rules to this range would change. */
  ifCorrected: { orders: number; revenue: number; orderDelta: number; revenueDelta: number };
  /** Dates whose stored figures came from Shiprocket rather than Shopify. */
  fallbackDates: string[];
  warnings: string[];
};

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Every month's two screens, side by side, from the store alone.
 *
 * The Overview reads commerce_daily and Order Geography reads order_geo_daily.
 * Both are written by the same sync from the same orders, so they are supposed
 * to agree by construction. Where they do not, one of them was written by a
 * version of the code the other no longer matches.
 *
 * No Shopify call and no range limit: this is a survey, and its job is to say
 * which months deserve a fetch rather than to fetch them all.
 */
export async function affectedDates(): Promise<Array<{
  date: string; orderGap: number; revenueGap: number; shape: string;
}>> {
  const sql = getSql();
  if (!sql) throw new Error("No database is configured.");

  const rows = await sql`
    WITH ledger AS (
      SELECT date, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM commerce_daily_counted WHERE source = 'shopify' AND counted GROUP BY date
    ), geography AS (
      SELECT date, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM order_geo_daily_counted WHERE source = 'shopify' AND counted GROUP BY date
    )
    SELECT to_char(COALESCE(l.date, g.date), 'YYYY-MM-DD') AS day,
           COALESCE(g.orders, 0) - COALESCE(l.orders, 0)   AS order_gap,
           COALESCE(g.revenue, 0) - COALESCE(l.revenue, 0) AS revenue_gap
    FROM ledger l FULL JOIN geography g ON g.date = l.date
    WHERE COALESCE(g.orders, 0) <> COALESCE(l.orders, 0)
       OR abs(COALESCE(g.revenue, 0) - COALESCE(l.revenue, 0)) > 1
    ORDER BY 1
  `;

  return rows.map((row) => {
    const orderGap = Number(row.order_gap) || 0;
    const revenueGap = round(Number(row.revenue_gap) || 0);
    /*
     * Classified, so a third mechanism cannot hide inside a total.
     *
     * Duplicates move the order count upward and carry revenue with them. The
     * gross-of-refunds era leaves counts exact and only inflates money. Any
     * other combination — geography short of the ledger, or money missing —
     * is neither, and has to be looked at rather than swept into a batch with
     * the two that are understood.
     */
    const shape =
      orderGap > 0 && revenueGap > 0 ? "duplicate rows"
      : orderGap === 0 && revenueGap > 0 ? "revenue gross of refunds"
      : orderGap < 0 ? "geography missing orders"
      : revenueGap < 0 ? "geography missing revenue"
      : "unexplained";
    return { date: String(row.day), orderGap, revenueGap, shape };
  });
}

export async function monthlyScreenAudit(): Promise<Array<{
  month: string;
  ledgerOrders: number; ledgerRevenue: number;
  geoOrders: number; geoRevenue: number;
  orderGap: number; revenueGap: number;
  daysAffected: number; daysInMonth: number;
}>> {
  const sql = getSql();
  if (!sql) throw new Error("No database is configured.");

  const rows = await sql`
    WITH ledger AS (
      SELECT date, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM commerce_daily_counted WHERE source = 'shopify' AND counted GROUP BY date
    ), geography AS (
      SELECT date, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM order_geo_daily_counted WHERE source = 'shopify' AND counted GROUP BY date
    ), joined AS (
      -- FULL JOIN: a date in one table and not the other is the loudest
      -- disagreement there is, and an inner join would hide it entirely.
      SELECT COALESCE(l.date, g.date) AS date,
             COALESCE(l.orders, 0) AS l_orders, COALESCE(l.revenue, 0) AS l_revenue,
             COALESCE(g.orders, 0) AS g_orders, COALESCE(g.revenue, 0) AS g_revenue
      FROM ledger l FULL JOIN geography g ON g.date = l.date
    )
    SELECT to_char(date, 'YYYY-MM') AS month,
           SUM(l_orders)::int AS l_orders, SUM(l_revenue)::float AS l_revenue,
           SUM(g_orders)::int AS g_orders, SUM(g_revenue)::float AS g_revenue,
           COUNT(*) FILTER (WHERE g_orders <> l_orders OR abs(g_revenue - l_revenue) > 1)::int AS affected,
           COUNT(*)::int AS days
    FROM joined GROUP BY 1 ORDER BY 1
  `;

  return rows.map((row) => ({
    month: String(row.month),
    ledgerOrders: Number(row.l_orders) || 0, ledgerRevenue: round(Number(row.l_revenue) || 0),
    geoOrders: Number(row.g_orders) || 0, geoRevenue: round(Number(row.g_revenue) || 0),
    orderGap: (Number(row.g_orders) || 0) - (Number(row.l_orders) || 0),
    revenueGap: round((Number(row.g_revenue) || 0) - (Number(row.l_revenue) || 0)),
    daysAffected: Number(row.affected) || 0, daysInMonth: Number(row.days) || 0,
  }));
}

/**
 * The same dates broken out by channel in both tables.
 *
 * The instrument for telling the two failure shapes apart. Extra orders in
 * geography with matching revenue per order means rows that should have
 * replaced each other sitting side by side — a key that changed under them.
 * Matching orders with higher revenue means the two tables disagree about what
 * revenue *is*, which is the gross-against-net refund difference.
 *
 * Guessing between those two from totals alone is how a wrong fix gets built.
 */
export async function channelBreakdown(start: string, end: string): Promise<Array<{
  date: string; channel: string;
  ledgerOrders: number; ledgerRevenue: number;
  geoOrders: number; geoRevenue: number;
}>> {
  const sql = getSql();
  if (!sql) throw new Error("No database is configured.");

  const rows = await sql`
    WITH ledger AS (
      SELECT date, channel, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM commerce_daily
      WHERE source = 'shopify' AND date BETWEEN ${start}::date AND ${end}::date
      GROUP BY date, channel
    ), geography AS (
      SELECT date, channel, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM order_geo_daily
      WHERE source = 'shopify' AND date BETWEEN ${start}::date AND ${end}::date
      GROUP BY date, channel
    )
    SELECT to_char(COALESCE(l.date, g.date), 'YYYY-MM-DD') AS day,
           COALESCE(l.channel, g.channel) AS channel,
           COALESCE(l.orders, 0) AS l_orders, COALESCE(l.revenue, 0) AS l_revenue,
           COALESCE(g.orders, 0) AS g_orders, COALESCE(g.revenue, 0) AS g_revenue
    FROM ledger l FULL JOIN geography g ON g.date = l.date AND g.channel = l.channel
    ORDER BY 1, 2
  `;

  return rows.map((row) => ({
    date: String(row.day), channel: String(row.channel ?? ""),
    ledgerOrders: Number(row.l_orders) || 0, ledgerRevenue: round(Number(row.l_revenue) || 0),
    geoOrders: Number(row.g_orders) || 0, geoRevenue: round(Number(row.g_revenue) || 0),
  }));
}

export type CoverageMonth = {
  month: string;
  /** Dates whose rows pre-date the channel column, so the allowlist cannot reach them. */
  legacyDates: number;
  /** Dates already stored with real channels, where the allowlist applies. */
  channelledDates: number;
  legacyOrders: number;
  legacyRevenue: number;
};

/**
 * Which months still hold rows the channel rules cannot reach.
 *
 * One query, no Shopify call, no range limit — the whole point is to find the
 * months worth looking at before spending a fetch on any of them. Surveying
 * two years through the full reconciliation would be a dozen Shopify crawls to
 * learn something the store already knows about itself.
 *
 * A date counts as legacy when every row it has carries an empty channel.
 * Those rows were written under the old ingest-time filter, so they contain
 * only the orders that passed it — and no change to sales_channels can alter
 * what is simply not there. A date with any real channel has been re-synced
 * since and needs nothing.
 */
export async function channelCoverage(): Promise<{
  months: CoverageMonth[];
  totals: { legacyDates: number; channelledDates: number; legacyOrders: number; legacyRevenue: number };
}> {
  const sql = getSql();
  if (!sql) throw new Error("No database is configured.");

  const rows = await sql`
    WITH per_date AS (
      SELECT date,
             BOOL_AND(channel = '')           AS legacy,
             SUM(orders)::int                 AS orders,
             SUM(revenue)::float              AS revenue
      FROM commerce_daily
      WHERE source = 'shopify'
      GROUP BY date
    )
    SELECT to_char(date, 'YYYY-MM')                                   AS month,
           COUNT(*) FILTER (WHERE legacy)::int                        AS legacy_dates,
           COUNT(*) FILTER (WHERE NOT legacy)::int                    AS channelled_dates,
           COALESCE(SUM(orders)  FILTER (WHERE legacy), 0)::int       AS legacy_orders,
           COALESCE(SUM(revenue) FILTER (WHERE legacy), 0)::float     AS legacy_revenue
    FROM per_date GROUP BY 1 ORDER BY 1
  `;

  const months = rows.map((row) => ({
    month: String(row.month),
    legacyDates: Number(row.legacy_dates) || 0,
    channelledDates: Number(row.channelled_dates) || 0,
    legacyOrders: Number(row.legacy_orders) || 0,
    legacyRevenue: round(Number(row.legacy_revenue) || 0),
  }));

  return {
    months,
    totals: months.reduce(
      (acc, m) => ({
        legacyDates: acc.legacyDates + m.legacyDates,
        channelledDates: acc.channelledDates + m.channelledDates,
        legacyOrders: acc.legacyOrders + m.legacyOrders,
        legacyRevenue: round(acc.legacyRevenue + m.legacyRevenue),
      }),
      { legacyDates: 0, channelledDates: 0, legacyOrders: 0, legacyRevenue: 0 },
    ),
  };
}

export type ScreenAgreement = {
  range: { start: string; end: string };
  ledger: { orders: number; revenue: number };
  geography: { orders: number; revenue: number };
  gap: { orders: number; revenue: number };
  /** Only the dates that disagree, so a clean range reports almost nothing. */
  disagreeing: Array<{ date: string; orderGap: number; revenueGap: number }>;
};

/**
 * Whether two screens agree, asked without calling Shopify at all.
 *
 * The Overview reads commerce_daily and Order Geography reads order_geo_daily.
 * Both are written by the same sync from the same orders, so they are supposed
 * to agree by construction — and when they do not, something wrote one of them
 * under rules the other no longer uses.
 *
 * Separate from reconcile() on purpose, and much cheaper. That one asks whether
 * the store matches Shopify and costs a full fetch; this asks whether the store
 * agrees with itself and costs one query. The first is a truth check to run
 * occasionally; the second is an invariant cheap enough to hold continuously.
 * Together they answer different halves: this says two screens disagree,
 * reconcile() says which of them is wrong.
 */
export async function compareScreens(start: string, end: string): Promise<ScreenAgreement> {
  const sql = getSql();
  if (!sql) throw new Error("No database is configured.");

  const rows = await sql`
    WITH ledger AS (
      SELECT date, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM commerce_daily_counted
      WHERE source = 'shopify' AND counted AND date BETWEEN ${start}::date AND ${end}::date
      GROUP BY date
    ), geography AS (
      SELECT date, SUM(orders)::int AS orders, SUM(revenue)::float AS revenue
      FROM order_geo_daily_counted
      WHERE source = 'shopify' AND counted AND date BETWEEN ${start}::date AND ${end}::date
      GROUP BY date
    )
    -- FULL JOIN so a date present in only one of them is still reported: a
    -- missing date is the loudest kind of disagreement and an inner join
    -- would hide it.
    SELECT to_char(COALESCE(l.date, g.date), 'YYYY-MM-DD') AS day,
           COALESCE(l.orders, 0)  AS l_orders,  COALESCE(l.revenue, 0)  AS l_revenue,
           COALESCE(g.orders, 0)  AS g_orders,  COALESCE(g.revenue, 0)  AS g_revenue
    FROM ledger l FULL JOIN geography g ON g.date = l.date
    ORDER BY 1
  `;

  let lo = 0, lr = 0, go = 0, gr = 0;
  const disagreeing: ScreenAgreement["disagreeing"] = [];
  for (const row of rows) {
    const lOrders = Number(row.l_orders) || 0, lRevenue = Number(row.l_revenue) || 0;
    const gOrders = Number(row.g_orders) || 0, gRevenue = Number(row.g_revenue) || 0;
    lo += lOrders; lr += lRevenue; go += gOrders; gr += gRevenue;
    // A rupee of tolerance: both sides are numeric(14,2) and the float cast
    // can leave a hair of difference that is not a disagreement.
    if (gOrders !== lOrders || Math.abs(gRevenue - lRevenue) > 1) {
      disagreeing.push({
        date: String(row.day),
        orderGap: gOrders - lOrders,
        revenueGap: round(gRevenue - lRevenue),
      });
    }
  }

  return {
    range: { start, end },
    ledger: { orders: lo, revenue: round(lr) },
    geography: { orders: go, revenue: round(gr) },
    gap: { orders: go - lo, revenue: round(gr - lr) },
    disagreeing,
  };
}

export async function reconcile(start: string, end: string): Promise<Reconciliation> {
  const sql = getSql();
  if (!sql) throw new Error("No database is configured, so there is nothing to reconcile against.");

  const warnings: string[] = [];

  // Shopify's own count first, and never fatal: it is corroboration, and a
  // reconciliation that refuses to run without it would be less useful than
  // one that runs and says the count was unavailable.
  let shopifyCount: Reconciliation["shopifyCount"] = null;
  try {
    const counted = await shopify.fetchOrderCount(start, end);
    shopifyCount = {
      count: counted.count,
      precision: counted.precision,
      conclusive: counted.precision === "EXACT",
    };
    if (!shopifyCount.conclusive) {
      warnings.push(
        `Shopify reported ${counted.count} orders at ${counted.precision} precision, which is ` +
        `not exact — treat it as corroboration rather than a verdict.`,
      );
    }
  } catch (error) {
    warnings.push(`Shopify's order count was unavailable: ${error instanceof Error ? error.message : error}`);
  }

  const orders = await shopify.fetchOrders(start, end);
  // The same window the stored side uses. The fetch runs wider on purpose, and
  // counting that wider span against a narrower one would invent a gap.
  const inRange = orders.filter((order) => order.date >= start && order.date <= end);

  const allowed = allowedChannelNames(
    (await sql`SELECT channel FROM sales_channels WHERE included`).map((row) => String(row.channel)),
  );
  const counts = (order: { channel: string }) => allowed.includes(normaliseChannel(order.channel));

  // ----------------------------------------------------------- by channel
  const channels = new Map<string, ChannelLine>();
  for (const order of inRange) {
    const channel = normaliseChannel(order.channel) || "(none reported)";
    const line = channels.get(channel) ?? {
      channel, counted: counts(order),
      shopifyOrders: 0, shopifyRevenue: 0, shopifyCancelled: 0, shopifyRefunded: 0,
    };
    if (order.cancelled) line.shopifyCancelled += 1;
    else {
      line.shopifyOrders += 1;
      line.shopifyRevenue += netOrderValue(order);
    }
    line.shopifyRefunded += order.refunded;
    channels.set(channel, line);
  }

  // -------------------------------------------------------------- stored
  const storedRows = await sql`
    SELECT to_char(date, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(orders), 0)::int             AS orders,
           COALESCE(SUM(revenue), 0)::float          AS revenue,
           COALESCE(SUM(cancelled), 0)::int          AS cancelled,
           BOOL_AND(channel = '')                    AS legacy
    FROM commerce_daily
    WHERE source = 'shopify' AND date BETWEEN ${start}::date AND ${end}::date
    GROUP BY 1 ORDER BY 1
  `;
  const storedByDate = new Map(storedRows.map((row) => [String(row.day), row]));

  // Which dates the dashboard is showing from Shiprocket instead. A gap there
  // is not a Shopify discrepancy and must not be read as one.
  const fallback = await sql`
    SELECT to_char(date, 'YYYY-MM-DD') AS day FROM daily_rollup
    WHERE date BETWEEN ${start}::date AND ${end}::date AND revenue_source = 'shiprocket'
    ORDER BY 1
  `;
  const fallbackDates = fallback.map((row) => String(row.day));
  if (fallbackDates.length) {
    warnings.push(
      `${fallbackDates.length} date(s) are showing Shiprocket's figures because Shopify had no ` +
      `row: ${fallbackDates.slice(0, 5).join(", ")}${fallbackDates.length > 5 ? "…" : ""}. ` +
      `Differences on those dates are a source difference, not a Shopify discrepancy.`,
    );
  }

  // --------------------------------------------------------------- by date
  const dates = [...new Set([...inRange.map((o) => o.date), ...storedByDate.keys()])].sort();
  const byDate: DateLine[] = dates.map((date) => {
    const mine = inRange.filter((o) => o.date === date && counts(o) && !o.cancelled);
    const shopifyRevenue = round(mine.reduce((sum, o) => sum + netOrderValue(o), 0));
    const row = storedByDate.get(date);
    const storedOrders = Number(row?.orders) || 0;
    const storedRevenue = round(Number(row?.revenue) || 0);
    return {
      date,
      shopifyOrders: mine.length, shopifyRevenue, storedOrders, storedRevenue,
      orderGap: mine.length - storedOrders,
      revenueGap: round(shopifyRevenue - storedRevenue),
      legacy: row?.legacy === true,
    };
  });

  // Somewhere to start looking, not an answer. A reference, not a person.
  const possibleDiscrepancies = byDate
    .filter((line) => line.orderGap !== 0 || Math.abs(line.revenueGap) > 1)
    .slice(0, 40)
    .map((line) => ({
      date: line.date,
      orderGap: line.orderGap,
      revenueGap: line.revenueGap,
      candidates: inRange
        .filter((o) => o.date === line.date && counts(o) && !o.cancelled)
        .map((o) => o.name),
    }));

  const legacyDates = byDate.filter((line) => line.legacy);
  const countedOrders = inRange.filter((o) => counts(o) && !o.cancelled);
  const fetchedRevenue = round(inRange.reduce((s, o) => s + (o.cancelled ? 0 : netOrderValue(o)), 0));
  const countedRevenue = round(countedOrders.reduce((s, o) => s + netOrderValue(o), 0));
  const storedTotals = storedRows.reduce<{ orders: number; revenue: number; cancelled: number }>(
    (acc, row) => ({
      orders: acc.orders + (Number(row.orders) || 0),
      revenue: acc.revenue + (Number(row.revenue) || 0),
      cancelled: acc.cancelled + (Number(row.cancelled) || 0),
    }),
    { orders: 0, revenue: 0, cancelled: 0 },
  );

  return {
    range: { start, end },
    shopifyCount,
    fetched: {
      orders: inRange.length, countedOrders: countedOrders.length,
      revenue: fetchedRevenue, countedRevenue,
    },
    stored: { ...storedTotals, revenue: round(storedTotals.revenue) },
    byDate,
    byChannel: [...channels.values()].sort((a, b) => b.shopifyRevenue - a.shopifyRevenue),
    possibleDiscrepancies,
    legacy: {
      dates: legacyDates.length,
      orders: legacyDates.reduce((s, l) => s + l.storedOrders, 0),
      revenue: round(legacyDates.reduce((s, l) => s + l.storedRevenue, 0)),
    },
    // The T-10 preview: what the store would hold if this range were re-synced
    // under today's rules, against what it holds now. No write is implied.
    ifCorrected: {
      orders: countedOrders.length,
      revenue: countedRevenue,
      orderDelta: countedOrders.length - storedTotals.orders,
      revenueDelta: round(countedRevenue - storedTotals.revenue),
    },
    fallbackDates,
    warnings,
  };
}

export type StoredDimensions = {
  range: { start: string; end: string };
  ledger: { orders: number; revenue: number };
  pincodeGeography: { orders: number; revenue: number };
  cityGeography: { orders: number; revenue: number };
  traffic: { orders: number; revenue: number };
  /**
   * Counted orders Shopify gave no city for, and none it gave no UTM for.
   *
   * These are NOT a disagreement. An order with no shipping address is written
   * to the ('', '') city bucket rather than dropped — which is precisely why
   * the geography tables can be compared to the ledger by equality — and the
   * same holds for attribution. If such orders were dropped instead, every
   * month containing one would disagree forever and the check would be
   * measuring the address data rather than the rebuild.
   *
   * Reported because a month can reconcile to the paise and still have most
   * of its geography in one unnamed row, and that is worth seeing without
   * going to look for it.
   */
  unplaced: { orders: number; revenue: number };
  unattributed: { orders: number; revenue: number };
};

/**
 * The counted totals of all four reporting tables over one window.
 *
 * `compareScreens` above compares two of them. This takes all four, because a
 * month is not rebuilt when `commerce_daily` matches Shopify — the Overview
 * reads that table, and Geography and Traffic read three others written by the
 * same sync at their own grains. Twenty-five of twenty-eight stored months
 * currently disagree across these tables, and the city-level gap is +1,883
 * orders, so "the ledger matches" has already been shown to be the wrong
 * question to stop on.
 *
 * One query, no Shopify call. Each table's own partitioning is respected and
 * the differences are not incidental:
 *
 *   commerce_daily    date, source, channel      — source = 'shopify'
 *   order_geo_daily   + state, city, pincode     — source = 'shopify'
 *   geo_daily         date, state, city, channel — NO source column at all
 *   traffic_daily     + medium, campaign, page   — `source` is the UTM source
 *
 * Filtering geo_daily or traffic_daily by `source = 'shopify'` is the mistake
 * this comment exists to prevent: geo_daily has no such column, and on
 * traffic_daily that filter would select only the UTM source literally named
 * "shopify" and silently report almost nothing.
 */
export async function storedDimensions(
  start: string,
  end: string,
  client = getSql(),
): Promise<StoredDimensions> {
  const sql = client;
  if (!sql) throw new Error("No database is configured.");

  const rows = await sql`
    WITH ledger AS (
      SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
      FROM commerce_daily_counted
      WHERE source = 'shopify' AND counted AND date BETWEEN ${start}::date AND ${end}::date
    ), pincode AS (
      SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
      FROM order_geo_daily_counted
      WHERE source = 'shopify' AND counted AND date BETWEEN ${start}::date AND ${end}::date
    ), city AS (
      -- No source filter: this table has no source column. GA4 sessions share
      -- it at channel = '' and contribute zero orders, so they do not disturb
      -- an order comparison.
      SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
      FROM geo_daily_counted
      WHERE counted AND date BETWEEN ${start}::date AND ${end}::date
    ), traffic AS (
      -- Also no source filter, for the opposite reason: the source column
      -- here is the UTM source, so filtering it would select one acquisition
      -- channel rather than one system.
      SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
      FROM traffic_daily_counted
      WHERE counted AND date BETWEEN ${start}::date AND ${end}::date
    ), unplaced AS (
      -- The ('', '') bucket: an order Shopify gave no shipping city for. Read
      -- from the city table, which is the one a person looks at.
      SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
      FROM geo_daily_counted
      WHERE counted AND date BETWEEN ${start}::date AND ${end}::date AND city = ''
    ), unattributed AS (
      -- No UTM source and no medium. Both, because a medium with no source is
      -- still something, and calling it unattributed would overstate the gap.
      SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
      FROM traffic_daily_counted
      WHERE counted AND date BETWEEN ${start}::date AND ${end}::date
        AND source = '' AND medium = ''
    )
    SELECT l.orders AS l_orders, l.revenue AS l_revenue,
           p.orders AS p_orders, p.revenue AS p_revenue,
           g.orders AS g_orders, g.revenue AS g_revenue,
           t.orders AS t_orders, t.revenue AS t_revenue,
           u.orders AS u_orders, u.revenue AS u_revenue,
           n.orders AS n_orders, n.revenue AS n_revenue
    FROM ledger l, pincode p, city g, traffic t, unplaced u, unattributed n
  `;

  const row = rows[0] ?? {};
  const pair = (orders: unknown, revenue: unknown) => ({
    orders: Number(orders) || 0,
    revenue: round(Number(revenue) || 0),
  });
  return {
    range: { start, end },
    ledger: pair(row.l_orders, row.l_revenue),
    pincodeGeography: pair(row.p_orders, row.p_revenue),
    cityGeography: pair(row.g_orders, row.g_revenue),
    traffic: pair(row.t_orders, row.t_revenue),
    unplaced: pair(row.u_orders, row.u_revenue),
    unattributed: pair(row.n_orders, row.n_revenue),
  };
}
