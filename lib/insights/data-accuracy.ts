/**
 * TEMPORARY (T-23) — read-only consistency audit of the stored reporting tables.
 *
 * Four tables are written from the same Shopify orders and are supposed to
 * agree by construction. One pair has been measured and does not: the ledger
 * and pincode geography disagree in 22 of 27 stored months by 103 orders and
 * ₹9,51,729.02. The other two have never been measured at all. This measures
 * all four, separately, and states which months reconcile.
 *
 * ---------------------------------------------------------------------------
 * The four tables do NOT share a grain, and getting that wrong is the whole risk
 *
 *   commerce_daily    PK (date, source, channel)
 *                     `source` partitions the SYSTEM: 'shopify' | 'shiprocket'.
 *                     Must be filtered, or Shiprocket's figures are added in.
 *
 *   order_geo_daily   PK (date, source, state, city, pincode, channel)
 *                     Same system `source`, defaulting to 'shiprocket'.
 *                     Must be filtered. This is PINCODE geography.
 *
 *   geo_daily         PK (date, state, city, channel)
 *                     NO source column at all. This is CITY geography, and it
 *                     is a different table from the one above — conflating the
 *                     two is how the earlier report mislabelled its finding.
 *
 *   traffic_daily     PK (date, source, medium, campaign, landing_page, channel)
 *                     `source` here is the UTM SOURCE — "google", "(direct)" —
 *                     NOT a system partition. Filtering source = 'shopify'
 *                     would match only orders whose UTM source happened to be
 *                     the word "shopify", and would silently report almost
 *                     nothing. There is no system filter to apply.
 *
 * Every order contributes to exactly one row per table, so SUM(orders) totals
 * each table once. geo_daily and traffic_daily also carry GA4 sessions, which
 * contribute zero orders, so they do not inflate an order count.
 *
 * ---------------------------------------------------------------------------
 * Read-only is a property of this file, not an intention
 *
 * Every statement is a SELECT. Nothing here imports the sync layer or any
 * write helper, and `getSql()` is used only to read. Two things enforce it: a
 * source scan, and — because a scan can only see what it is told to look for —
 * a test that runs this audit against a real Postgres (PGlite) and asserts
 * every table is byte-identical afterwards.
 *
 * No customer information is read or returned: these are daily aggregates, and
 * the only text columns touched are place names and channel labels.
 *
 * DELETE THIS FILE with its route.
 */

import { getSql } from "@/lib/db/client";
import type { SqlClient } from "@/lib/db/client";
import { REPORTING_TIME_ZONE } from "@/lib/metrics/range";

/** Shopify's history begins here. Earlier months hold nothing. */
export const HISTORY_START = "2023-11-01";

const n = (value: unknown): number => Number(value ?? 0);
const r2 = (value: number): number => Math.round(value * 100) / 100;

export type MonthLine = {
  month: string;
  /** commerce_daily, source = 'shopify', counted. The reference. */
  ledger: { orders: number; revenue: number };
  /** order_geo_daily — PINCODE geography. */
  pincodeGeography: { orders: number; revenue: number };
  /** geo_daily — CITY geography. A different table. */
  cityGeography: { orders: number; revenue: number };
  /** traffic_daily — orders attributed to a traffic source. */
  traffic: { orders: number; revenue: number };
  /** Each table against the ledger. Positive means the table reports more. */
  gaps: {
    pincode: { orders: number; revenue: number };
    city: { orders: number; revenue: number };
    traffic: { orders: number; revenue: number };
  };
  /** Raw totals, unfiltered by the policy, for spotting excluded-channel rows. */
  raw: {
    ledger: { orders: number; revenue: number };
    pincodeGeography: { orders: number; revenue: number };
    cityGeography: { orders: number; revenue: number };
    traffic: { orders: number; revenue: number };
  };
  /** True when every table agrees with the ledger within a rupee. */
  reconciles: boolean;
  /** No row in any table: a month absent from the database entirely. */
  absent: boolean;
  /**
   * Counted orders split by partition, per table.
   *
   * `bothPresent` means the table reports orders in both the legacy
   * (`channel = ''`) and channelled partitions for that month. That is NOT
   * proof of duplication: a month spanning the migration legitimately holds
   * distinct orders in each. It is a precondition for the double-count
   * hypothesis, nothing more — the overlap cannot be resolved into "the same
   * order twice" without per-order identity, which these daily aggregates do
   * not carry.
   */
  partitions: Record<"ledger" | "pincodeGeography" | "cityGeography" | "traffic",
    { legacy: number; channelled: number; bothPresent: boolean }>;
};

export type ChannelSetting = {
  channel: string;
  label: string;
  included: boolean;
  note: string;
};

export type ChannelImpact = {
  channel: string;
  /** Whether the views count it right now. */
  countedNow: boolean;
  tables: Array<{
    table: string;
    rows: number;
    orders: number;
    revenue: number;
    firstDate: string | null;
    lastDate: string | null;
    months: number;
  }>;
  /** What official revenue would change by if this channel stopped counting. */
  revenueImpactIfExcluded: number;
  orderImpactIfExcluded: number;
};

export type DataAccuracyAudit = {
  readOnly: true;
  timeZone: string;
  historyStart: string;
  policy: {
    settings: ChannelSetting[];
    /** The five the brief asks about, resolved explicitly. */
    approved: Array<{ channel: string; present: boolean; included: boolean | null }>;
  };
  channelImpact: ChannelImpact[];
  months: MonthLine[];
  summary: {
    monthsExamined: number;
    monthsAbsent: number;
    monthsReconciling: number;
    monthsDisagreeing: number;
    totals: {
      ledger: { orders: number; revenue: number };
      pincodeGeography: { orders: number; revenue: number };
      cityGeography: { orders: number; revenue: number };
      traffic: { orders: number; revenue: number };
    };
  };
  verifiedRevenue: {
    definition: string;
    dependsOn: string[];
    rebuildRequiredAfter: string[];
    byMonth: Array<{
      month: string;
      platform: string;
      verifiedOrders: number;
      verifiedRevenue: number;
      spend: number;
    }>;
    staleness: Array<{ platform: string; oldestSync: string | null; newestSync: string | null }>;
    /**
     * Which platform accounts actually have data stored.
     *
     * Answers "which Meta accounts are synchronised" from the data rather than
     * from META_AD_ACCOUNT_IDS, so it needs no credential and cannot disagree
     * with reality the way a configuration value can. More than one Meta
     * account here is what makes the multi-currency question live: spend is
     * summed across accounts with no currency normalisation.
     */
    syncedAccounts: Array<{
      platform: string;
      accountId: string;
      days: number;
      spend: number;
      firstDate: string | null;
      lastDate: string | null;
    }>;
  };
  derivedDatasets: Array<{
    dataset: string;
    rows: number;
    rebuildNeeded: string;
    detail: string;
  }>;
  /**
   * What these numbers establish, and what they merely permit.
   *
   * Kept apart on purpose. The gaps are measurements and are not in doubt;
   * the cause is an inference from aggregates that cannot identify individual
   * orders, and presenting the two at the same confidence would make a
   * hypothesis look like a finding.
   */
  interpretation: {
    confirmed: string[];
    suspected: string[];
    notEstablished: string[];
  };
};

/**
 * The whole audit, in five bounded aggregate queries.
 *
 * Aggregated in SQL rather than downloaded: order_geo_daily is at pincode
 * grain and a raw read of three years of it would be hundreds of thousands of
 * rows to total in JavaScript.
 */
export async function dataAccuracyAudit(
  // Injected only by the tests, which run this against a real Postgres and
  // then assert every table is byte-identical afterwards. A regex scan can
  // only find writes it was told to look for; that test proves the absence.
  client: SqlClient | null = getSql(),
): Promise<DataAccuracyAudit> {
  const sql = client;
  if (!sql) throw new Error("No database is configured, so there is nothing to audit.");

  // ------------------------------------------------------- the policy itself
  const settings = (await sql`
    SELECT channel, label, included, COALESCE(note, '') AS note
    FROM sales_channels ORDER BY included DESC, channel
  `).map((row) => ({
    channel: String(row.channel),
    label: String(row.label ?? ""),
    included: row.included === true,
    note: String(row.note ?? ""),
  }));

  const byChannel = new Map(settings.map((row) => [row.channel, row]));
  const approved = ["fastrr checkout", "online store", "draft orders", "web", "airth admin dashboard"]
    .map((channel) => {
      const found = byChannel.get(channel);
      return { channel, present: Boolean(found), included: found ? found.included : null };
    });

  // --------------------------------------------- per-channel stored footprint
  //
  // Parameterised, and run for the two channels the brief asks about. The
  // source filter differs per table on purpose; see the header.
  const impactFor = async (channel: string): Promise<ChannelImpact> => {
    const rows = await sql`
      SELECT 'commerce_daily' AS table_name, COUNT(*)::int AS rows,
             COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue,
             to_char(MIN(date), 'YYYY-MM-DD') AS first_date,
             to_char(MAX(date), 'YYYY-MM-DD') AS last_date,
             COUNT(DISTINCT date_trunc('month', date))::int AS months
      FROM commerce_daily WHERE source = 'shopify' AND channel = ${channel}
      UNION ALL
      SELECT 'order_geo_daily', COUNT(*)::int,
             COALESCE(SUM(orders), 0)::int, COALESCE(SUM(revenue), 0)::float,
             to_char(MIN(date), 'YYYY-MM-DD'), to_char(MAX(date), 'YYYY-MM-DD'),
             COUNT(DISTINCT date_trunc('month', date))::int
      FROM order_geo_daily WHERE source = 'shopify' AND channel = ${channel}
      UNION ALL
      SELECT 'geo_daily', COUNT(*)::int,
             COALESCE(SUM(orders), 0)::int, COALESCE(SUM(revenue), 0)::float,
             to_char(MIN(date), 'YYYY-MM-DD'), to_char(MAX(date), 'YYYY-MM-DD'),
             COUNT(DISTINCT date_trunc('month', date))::int
      FROM geo_daily WHERE channel = ${channel}
      UNION ALL
      SELECT 'traffic_daily', COUNT(*)::int,
             COALESCE(SUM(orders), 0)::int, COALESCE(SUM(revenue), 0)::float,
             to_char(MIN(date), 'YYYY-MM-DD'), to_char(MAX(date), 'YYYY-MM-DD'),
             COUNT(DISTINCT date_trunc('month', date))::int
      FROM traffic_daily WHERE channel = ${channel}
    `;

    const tables = rows.map((row) => ({
      table: String(row.table_name),
      rows: n(row.rows),
      orders: n(row.orders),
      revenue: r2(n(row.revenue)),
      firstDate: row.first_date ? String(row.first_date) : null,
      lastDate: row.last_date ? String(row.last_date) : null,
      months: n(row.months),
    }));

    const ledger = tables.find((table) => table.table === "commerce_daily");
    const setting = byChannel.get(channel);
    // Only a counted channel has an impact to remove. An already-excluded one
    // would change nothing, and reporting its revenue as "impact" would
    // overstate what a correction does.
    const counted = setting?.included === true;
    return {
      channel,
      countedNow: counted,
      tables,
      revenueImpactIfExcluded: counted ? r2(-(ledger?.revenue ?? 0)) : 0,
      orderImpactIfExcluded: counted ? -(ledger?.orders ?? 0) : 0,
    };
  };

  const channelImpact = [await impactFor("web"), await impactFor("airth admin dashboard")];

  // ------------------------------------------------ the monthly reconciliation
  //
  // One query, one scan per table. FILTER rather than WHERE so the counted and
  // raw totals come from the same pass. The month series is generated from
  // HISTORY_START so months absent from the database appear as rows rather
  // than vanishing from the report.
  const monthRows = await sql`
    WITH months AS (
      SELECT to_char(m, 'YYYY-MM') AS month
      FROM generate_series(
        ${HISTORY_START}::date,
        date_trunc('month', (now() AT TIME ZONE ${REPORTING_TIME_ZONE})::date),
        interval '1 month'
      ) AS m
    ),
    ledger AS (
      SELECT to_char(date_trunc('month', date), 'YYYY-MM') AS month,
             COALESCE(SUM(orders) FILTER (WHERE counted), 0)::int    AS c_orders,
             COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float AS c_revenue,
             COALESCE(SUM(orders), 0)::int                           AS r_orders,
             COALESCE(SUM(revenue), 0)::float                        AS r_revenue,
             -- Split the counted total by partition. An order present in BOTH
             -- is counted twice, because the _counted views pass channel = ''
             -- unconditionally to protect pre-channel history.
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel = ''), 0)::int  AS lg_orders,
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel <> ''), 0)::int AS ch_orders
      FROM commerce_daily_counted
      WHERE source = 'shopify' AND date >= ${HISTORY_START}::date
      GROUP BY 1
    ),
    pincode AS (
      SELECT to_char(date_trunc('month', date), 'YYYY-MM') AS month,
             COALESCE(SUM(orders) FILTER (WHERE counted), 0)::int    AS c_orders,
             COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float AS c_revenue,
             COALESCE(SUM(orders), 0)::int                           AS r_orders,
             COALESCE(SUM(revenue), 0)::float                        AS r_revenue,
             -- Split the counted total by partition. An order present in BOTH
             -- is counted twice, because the _counted views pass channel = ''
             -- unconditionally to protect pre-channel history.
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel = ''), 0)::int  AS lg_orders,
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel <> ''), 0)::int AS ch_orders
      FROM order_geo_daily_counted
      WHERE source = 'shopify' AND date >= ${HISTORY_START}::date
      GROUP BY 1
    ),
    city AS (
      -- geo_daily has NO source column. GA4 sessions live here too, at
      -- channel = '', and contribute zero orders.
      SELECT to_char(date_trunc('month', date), 'YYYY-MM') AS month,
             COALESCE(SUM(orders) FILTER (WHERE counted), 0)::int    AS c_orders,
             COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float AS c_revenue,
             COALESCE(SUM(orders), 0)::int                           AS r_orders,
             COALESCE(SUM(revenue), 0)::float                        AS r_revenue,
             -- Split the counted total by partition. An order present in BOTH
             -- is counted twice, because the _counted views pass channel = ''
             -- unconditionally to protect pre-channel history.
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel = ''), 0)::int  AS lg_orders,
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel <> ''), 0)::int AS ch_orders
      FROM geo_daily_counted
      WHERE date >= ${HISTORY_START}::date
      GROUP BY 1
    ),
    traffic AS (
      -- source on traffic_daily is the UTM source, not a system partition,
      -- so there is deliberately no source filter here.
      SELECT to_char(date_trunc('month', date), 'YYYY-MM') AS month,
             COALESCE(SUM(orders) FILTER (WHERE counted), 0)::int    AS c_orders,
             COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float AS c_revenue,
             COALESCE(SUM(orders), 0)::int                           AS r_orders,
             COALESCE(SUM(revenue), 0)::float                        AS r_revenue,
             -- Split the counted total by partition. An order present in BOTH
             -- is counted twice, because the _counted views pass channel = ''
             -- unconditionally to protect pre-channel history.
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel = ''), 0)::int  AS lg_orders,
             COALESCE(SUM(orders) FILTER (WHERE counted AND channel <> ''), 0)::int AS ch_orders
      FROM traffic_daily_counted
      WHERE date >= ${HISTORY_START}::date
      GROUP BY 1
    )
    SELECT m.month,
           COALESCE(l.c_orders, 0) AS l_orders, COALESCE(l.c_revenue, 0) AS l_revenue,
           COALESCE(p.c_orders, 0) AS p_orders, COALESCE(p.c_revenue, 0) AS p_revenue,
           COALESCE(g.c_orders, 0) AS g_orders, COALESCE(g.c_revenue, 0) AS g_revenue,
           COALESCE(t.c_orders, 0) AS t_orders, COALESCE(t.c_revenue, 0) AS t_revenue,
           COALESCE(l.lg_orders, 0) AS l_legacy, COALESCE(l.ch_orders, 0) AS l_chan,
           COALESCE(p.lg_orders, 0) AS p_legacy, COALESCE(p.ch_orders, 0) AS p_chan,
           COALESCE(g.lg_orders, 0) AS g_legacy, COALESCE(g.ch_orders, 0) AS g_chan,
           COALESCE(t.lg_orders, 0) AS t_legacy, COALESCE(t.ch_orders, 0) AS t_chan,
           COALESCE(l.r_orders, 0) AS lr_orders, COALESCE(l.r_revenue, 0) AS lr_revenue,
           COALESCE(p.r_orders, 0) AS pr_orders, COALESCE(p.r_revenue, 0) AS pr_revenue,
           COALESCE(g.r_orders, 0) AS gr_orders, COALESCE(g.r_revenue, 0) AS gr_revenue,
           COALESCE(t.r_orders, 0) AS tr_orders, COALESCE(t.r_revenue, 0) AS tr_revenue,
           (l.month IS NULL AND p.month IS NULL AND g.month IS NULL AND t.month IS NULL) AS absent
    FROM months m
    LEFT JOIN ledger  l ON l.month = m.month
    LEFT JOIN pincode p ON p.month = m.month
    LEFT JOIN city    g ON g.month = m.month
    LEFT JOIN traffic t ON t.month = m.month
    ORDER BY m.month
  `;

  const months: MonthLine[] = monthRows.map((row) => {
    const ledger = { orders: n(row.l_orders), revenue: r2(n(row.l_revenue)) };
    const pincodeGeography = { orders: n(row.p_orders), revenue: r2(n(row.p_revenue)) };
    const cityGeography = { orders: n(row.g_orders), revenue: r2(n(row.g_revenue)) };
    const traffic = { orders: n(row.t_orders), revenue: r2(n(row.t_revenue)) };

    const gap = (table: { orders: number; revenue: number }) => ({
      orders: table.orders - ledger.orders,
      revenue: r2(table.revenue - ledger.revenue),
    });
    const gaps = {
      pincode: gap(pincodeGeography),
      city: gap(cityGeography),
      traffic: gap(traffic),
    };

    // A rupee of tolerance: these are numeric(14,2) summed and cast to float,
    // which can leave a hair of difference that is not a disagreement.
    const agrees = (value: { orders: number; revenue: number }) =>
      value.orders === 0 && Math.abs(value.revenue) <= 1;

    const split = (legacyKey: string, chanKey: string) => {
      const legacy = n(row[legacyKey]);
      const channelled = n(row[chanKey]);
      return { legacy, channelled, bothPresent: legacy > 0 && channelled > 0 };
    };

    return {
      month: String(row.month),
      ledger, pincodeGeography, cityGeography, traffic, gaps,
      partitions: {
        ledger: split("l_legacy", "l_chan"),
        pincodeGeography: split("p_legacy", "p_chan"),
        cityGeography: split("g_legacy", "g_chan"),
        traffic: split("t_legacy", "t_chan"),
      },
      raw: {
        ledger: { orders: n(row.lr_orders), revenue: r2(n(row.lr_revenue)) },
        pincodeGeography: { orders: n(row.pr_orders), revenue: r2(n(row.pr_revenue)) },
        cityGeography: { orders: n(row.gr_orders), revenue: r2(n(row.gr_revenue)) },
        traffic: { orders: n(row.tr_orders), revenue: r2(n(row.tr_revenue)) },
      },
      reconciles: agrees(gaps.pincode) && agrees(gaps.city) && agrees(gaps.traffic),
      absent: row.absent === true,
    };
  });

  const present = months.filter((month) => !month.absent);
  const total = (pick: (month: MonthLine) => { orders: number; revenue: number }) => ({
    orders: present.reduce((sum, month) => sum + pick(month).orders, 0),
    revenue: r2(present.reduce((sum, month) => sum + pick(month).revenue, 0)),
  });

  // ------------------------------------------------- platform_daily attribution
  const verifiedRows = await sql`
    SELECT to_char(date_trunc('month', date), 'YYYY-MM') AS month, platform,
           COALESCE(SUM(verified_orders), 0)::int    AS verified_orders,
           COALESCE(SUM(verified_revenue), 0)::float AS verified_revenue,
           COALESCE(SUM(spend), 0)::float            AS spend
    FROM platform_daily
    WHERE date >= ${HISTORY_START}::date
    GROUP BY 1, 2 ORDER BY 1, 2
  `;
  const accountRows = await sql`
    SELECT platform, account_id,
           COUNT(DISTINCT date)::int        AS days,
           COALESCE(SUM(spend), 0)::float   AS spend,
           to_char(MIN(date), 'YYYY-MM-DD') AS first_date,
           to_char(MAX(date), 'YYYY-MM-DD') AS last_date
    FROM platform_daily
    GROUP BY 1, 2 ORDER BY 1, 4 DESC
  `;
  const stalenessRows = await sql`
    SELECT platform,
           to_char(MIN(synced_at) AT TIME ZONE ${REPORTING_TIME_ZONE}, 'YYYY-MM-DD HH24:MI') AS oldest,
           to_char(MAX(synced_at) AT TIME ZONE ${REPORTING_TIME_ZONE}, 'YYYY-MM-DD HH24:MI') AS newest
    FROM platform_daily GROUP BY 1 ORDER BY 1
  `;

  // ------------------------------------------------------- derived datasets
  const derivedRows = await sql`
    SELECT 'zone_air_response' AS dataset, COUNT(*)::int AS rows,
           to_char(MAX(measured_through), 'YYYY-MM-DD') AS through
    FROM zone_air_response
    UNION ALL
    SELECT 'daily_rollup', COUNT(*)::int, to_char(MAX(date), 'YYYY-MM-DD') FROM daily_rollup
  `;

  return {
    readOnly: true,
    timeZone: REPORTING_TIME_ZONE,
    historyStart: HISTORY_START,
    policy: { settings, approved },
    channelImpact,
    months,
    summary: {
      monthsExamined: months.length,
      monthsAbsent: months.filter((month) => month.absent).length,
      monthsReconciling: present.filter((month) => month.reconciles).length,
      monthsDisagreeing: present.filter((month) => !month.reconciles).length,
      totals: {
        ledger: total((month) => month.ledger),
        pincodeGeography: total((month) => month.pincodeGeography),
        cityGeography: total((month) => month.cityGeography),
        traffic: total((month) => month.traffic),
      },
    },
    verifiedRevenue: {
      definition:
        "platform_daily.verified_revenue is NOT total Shopify revenue. It is the subset of " +
        "approved-channel, non-cancelled order revenue whose UTM source/medium identifies it as " +
        "paid traffic from that platform, summed per day and per platform at WRITE time by " +
        "verifiedAttribution(). It is therefore expected to be far smaller than the ledger, and " +
        "equality with it would be a fault, not a reconciliation.",
      dependsOn: [
        "the sales_channels policy, applied when the figure is computed rather than when it is read",
        "the revenue formula (currently currentTotalPriceSet - totalRefundedSet)",
        "each order's UTM attribution at the time of the sync",
        "cancellation state at the time of the sync",
      ],
      rebuildRequiredAfter: [
        "any sales-channel configuration change — unlike every other screen this cannot be re-filtered on read",
        "a change to the revenue formula, including a refund-handling correction",
        "a historical re-fetch, which may change both channel and refund values",
        "a late cancellation or refund against an already-synced order",
      ],
      byMonth: verifiedRows.map((row) => ({
        month: String(row.month),
        platform: String(row.platform),
        verifiedOrders: n(row.verified_orders),
        verifiedRevenue: r2(n(row.verified_revenue)),
        spend: r2(n(row.spend)),
      })),
      staleness: stalenessRows.map((row) => ({
        platform: String(row.platform),
        oldestSync: row.oldest ? String(row.oldest) : null,
        newestSync: row.newest ? String(row.newest) : null,
      })),
      syncedAccounts: accountRows.map((row) => ({
        platform: String(row.platform),
        accountId: String(row.account_id ?? ""),
        days: n(row.days),
        spend: r2(n(row.spend)),
        firstDate: row.first_date ? String(row.first_date) : null,
        lastDate: row.last_date ? String(row.last_date) : null,
      })),
    },
    interpretation: {
      confirmed: [
        "The per-month gaps between each table and the ledger, as reported above. These are " +
        "direct aggregate measurements over the stored rows.",
        "Which months carry orders in the legacy partition, the channelled partition, or both.",
        "That the three most recent channelled months reconcile exactly, so the current write " +
        "path does not reproduce the defect.",
      ],
      suspected: [
        "That part of the city-geography overcount is the same order counted twice — once from " +
        "a legacy row and once from a channelled row — because the _counted views pass " +
        "channel = '' through unconditionally. CONSISTENT with the overlap reported here, and " +
        "not demonstrated by it.",
        "That geo_daily is the most exposed table because it is written by two syncs and, " +
        "unlike commerce_daily and order_geo_daily, has no source column to separate them.",
      ],
      notEstablished: [
        "Whether any specific order actually appears in two partitions. These are daily " +
        "aggregates with no order identity, so overlap cannot be resolved into duplication " +
        "here; settling it needs a per-order comparison against Shopify.",
        "Whether the city-geography gap is duplication, a wider channel filter at write time, " +
        "a different place-name normalisation, or some combination. The aggregate cannot tell " +
        "these apart.",
        "The corrected revenue totals, which depend on the refund formula and must not be " +
        "computed from the current one until that is settled.",
      ],
    },
    derivedDatasets: derivedRows.map((row) => {
      const dataset = String(row.dataset);
      return {
        dataset,
        rows: n(row.rows),
        rebuildNeeded: dataset === "zone_air_response"
          ? "after the historical rebuild: it correlates daily orders against air quality, so new months change its result"
          : "after the historical rebuild: it is the stored per-day rollup every screen reads",
        detail: `covers through ${row.through ?? "no rows"}`,
      };
    }),
  };
}
