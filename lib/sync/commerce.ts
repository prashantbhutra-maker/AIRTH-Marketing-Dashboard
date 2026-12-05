/**
 * Commerce sync — orders, revenue, geography, and UTM attribution.
 *
 * Shiprocket is official for orders and revenue. Shopify supplies the two things
 * Shiprocket cannot: which UTM brought the order, and a reliable shipping city.
 * They are written to different tables and never summed together.
 */

import { requireSql, type SqlClient } from "@/lib/db/client";
import { clearRange, replaceRange, replaceSharedRange } from "@/lib/db/upsert";
import type { WriteFence } from "@/lib/db/upsert";
import * as shiprocket from "@/lib/connectors/shiprocket";
import * as shopify from "@/lib/connectors/shopify";
import { isPaidFrom } from "@/lib/metrics/attribution";
import { settleWithDeadlines } from "./deadline";
import { allowedChannelNames, channelPolicy, normaliseChannel } from "@/lib/metrics/sales-channel";
import { netOrderValue, cancelledOrderValue, revenueAnomaly } from "@/lib/metrics/revenue";
import { salesChannels } from "@/lib/sources/postgres";
import {
  acquireLease, releaseLease, SHARED_ROW_LEASE, LEASE_MINUTES,
} from "./coordination";
import { canonicalCity, canonicalState } from "@/lib/metrics/place";

export type CommerceSyncResult = {
  rowsWritten: number;
  shiprocketOrders: number;
  shopifyOrders: number;
  warnings: string[];
  /**
   * The designated source of truth did not answer.
   *
   * The sync still succeeds — Shopify keeps the dashboard populated, which is
   * the right behaviour — but the run is degraded and must not be recorded as
   * a clean success.
   */
  officialFailed: boolean;
  /**
   * Another run held the lease, so this one did nothing.
   *
   * Reported rather than thrown. A caller that treats it as a failure backs
   * off progressively, so a long backfill would push the dashboard's own
   * refresh out to over an hour — punishing the reader for a sync that was
   * working correctly.
   */
  skipped?: boolean;
  /**
   * Orders whose value this definition is not known to handle.
   *
   * Counted and named, never corrected. `editedAndRefunded` is the shape the
   * 48-order reconciliation could not test, because none of those orders had
   * been edited; `negativeNet` means more was refunded than the order was ever
   * worth, which should be impossible and so is worth seeing at once.
   *
   * Reported so that a total containing one of these is not mistaken for a
   * fully validated total. A run with anomalies still writes -- the figure is
   * the best available -- but it says so.
   */
  revenueAnomalies: {
    negativeNet: number;
    editedAndRefunded: number;
    /** Order names, capped, so a person can look them up in Shopify. */
    orders: string[];
  };
};

/**
 * Attribution by date and platform, derived from Shopify's last-visit UTM.
 *
 * This is the "verified" figure the ads screens show. It is intentionally
 * stricter than what Meta or Google report: an order counts for a platform only
 * if the customer's own last recorded visit carried that platform's paid UTM.
 */
export type VerifiedAttribution = Map<string, { orders: number; revenue: number }>;

const key = (date: string, platform: string) => `${date}|${platform}`;

export function attributionFromOrders(
  orders: shopify.NormalisedOrder[],
  /**
   * The allowlist, when the caller has read it from the database.
   *
   * Verified attribution is a stored figure rather than a view over stored
   * rows — platform_daily keeps one number per day — so unlike every other
   * screen it cannot be re-filtered on read. Passing the list in is what keeps
   * it agreeing with the ones that can.
   */
  allowedChannels?: string[],
): VerifiedAttribution {
  const attribution: VerifiedAttribution = new Map();
  const allowed = allowedChannelNames(allowedChannels);

  for (const order of orders) {
    if (order.cancelled) continue;
    // Offline sales never saw an ad, so they cannot be credited to one.
    //
    // Filtered here rather than at the call site because fetchAttribution
    // reaches Shopify directly for the ads sync and does not pass through the
    // commerce path where the other exclusions happen. A showroom sale to a
    // customer who once clicked an ad still carries that UTM, and would have
    // been counted as verified revenue against Meta.
    if (!allowed.includes(normaliseChannel(order.channel))) continue;
    const net = netOrderValue(order);
    for (const platform of ["meta", "google"] as const) {
      // Campaign is passed for Meta's fallback: incomplete Meta UTMs still
      // count when a real campaign name is present.
      if (!isPaidFrom(platform, order.source, order.medium, order.campaign)) continue;
      const entry = attribution.get(key(order.date, platform)) ?? { orders: 0, revenue: 0 };
      entry.orders += 1;
      entry.revenue += net;
      attribution.set(key(order.date, platform), entry);
    }
  }

  return attribution;
}

/**
 * One name for every writer of the shared rows, so they all queue behind each
 * other. Defined in coordination.ts, because the GA4 sync holds it too.
 */
const COMMERCE_LEASE = SHARED_ROW_LEASE;

/**
 * Syncs commerce, with every writer queued behind one lease.
 *
 * The lease lives here rather than at the call sites because there are four of
 * them — the nightly cron, the dashboard's pull-on-read, the geography
 * self-repair and the manual backfill — and the one that mattered had no
 * coordination at all. Put at the entrance, none of them can forget it, and a
 * fifth added later inherits it.
 *
 * claimSync does not do this and never did. It asks whether a run was
 * *started* recently, which stops a stampede; once its interval passes a
 * second run may begin while the first is still writing, and cron/all claims
 * with an interval of zero. Two runs over the same dates no longer corrupt a
 * row — each date is replaced atomically — but they do fetch twice and can
 * leave one table written from one run and another from the other, which is
 * precisely the drift the geography screen reports.
 *
 * ---------------------------------------------------------------------------
 * The limitation, stated rather than discovered later
 *
 * This lock is global to commerce, not scoped to a date range. A backfill of
 * January blocks a nightly sync of this week even though the two ranges never
 * meet. That is deliberate: range locking needs an overlap predicate, a second
 * table and a story for partial overlap, and the problem it would solve — two
 * writers, disjoint dates, at the same moment — needs a second person running
 * a backfill while the cron fires. Backfills are run by hand from Maintenance,
 * a month at a time, each under a minute. A blocked run says so and is retried.
 *
 * Range scoping is the upgrade if that ever becomes a real cost. It is not one
 * now, and a simple lock that is obviously correct beats a clever one that is
 * only probably correct.
 *
 * Also scoped to commerce alone. syncAnalytics writes the sessions half of
 * geo_daily and traffic_daily, and syncAds writes the platform tables; neither
 * takes this lease. They do not collide — analytics owns channel = '' rows and
 * different columns, ads owns different tables entirely — but if a future
 * change has them write the same rows as commerce, they will need to join this
 * lease rather than rely on that separation holding.
 */
export async function syncCommerce(
  startDate: string,
  endDate: string,
  /**
   * A precondition every write must still satisfy when it commits.
   *
   * Absent for the scheduled syncs, which have no second owner: the commerce
   * lease above already serialises them. The historical rebuild supplies one,
   * because its months are claimed and reclaimed — and a worker whose claim
   * expired must not be able to overwrite rows a newer worker already wrote
   * and verified. See monthWriteFence in lib/sync/rebuild.ts.
   */
  options: {
    fence?: WriteFence;
    /**
     * How long the Shopify fetch may take. Set by the scheduled run, which has
     * sixty seconds for everything; left unset by callers that do not (a
     * rebuild month runs under its own budget).
     */
    fetchBudgetMs?: number;
    /**
     * Publishes Shiprocket's rows, and only Shiprocket's.
     *
     * Passed by lib/sync/shiprocket.ts alone, after it has read every page of
     * the range and proved it complete. Shopify is then read for one purpose —
     * to say which orders are offline — and none of its rows are written.
     *
     * Absent for every other caller: they write Shopify's rows and never call
     * Shiprocket, so a slow Shiprocket has nothing of theirs to hold up.
     */
    shiprocketOrders?: shiprocket.NormalisedShiprocketOrder[];
  } = {},
): Promise<CommerceSyncResult> {
  const { fence, fetchBudgetMs, shiprocketOrders } = options;
  // A database problem throws out of here rather than looking like a skip.
  const lease = await acquireLease(COMMERCE_LEASE, LEASE_MINUTES);
  if (!lease) {
    return {
      rowsWritten: 0, shiprocketOrders: 0, shopifyOrders: 0, officialFailed: false, skipped: true,
      revenueAnomalies: { negativeNet: 0, editedAndRefunded: 0, orders: [] },
      warnings: [
        "Another commerce sync is already running, so this one did nothing. " +
        "Nothing was written and nothing was lost; the data is as the other run leaves it.",
      ],
    };
  }
  try {
    return await runCommerceSync(startDate, endDate, fence, fetchBudgetMs, shiprocketOrders);
  } finally {
    // Always, including on a throw: a lease kept after a failure would block
    // every later run until it expired.
    await releaseLease(lease);
  }
}

async function runCommerceSync(
  startDate: string,
  endDate: string,
  fence?: WriteFence,
  fetchBudgetMs?: number,
  shiprocketRead?: shiprocket.NormalisedShiprocketOrder[],
): Promise<CommerceSyncResult> {
  const sql = requireSql();
  const anomalies = { negativeNet: 0, editedAndRefunded: 0, orders: [] as string[] };
  const warnings: string[] = [];
  let rowsWritten = 0;

  // Shiprocket's orders arrive already read and proved complete, or not at all.
  // Not given is 'rejected', never an empty success: an empty success would
  // clear the range's Shiprocket rows.
  const publishShiprocket = shiprocketRead !== undefined;
  const [shiprocketResult, shopifyResult] = await settleWithDeadlines(
    fetchBudgetMs,
    () => shiprocketRead ? Promise.resolve(shiprocketRead) : Promise.reject(new Error("not part of this sync")),
    (signal) => (shopify.configured() ? shopify.fetchOrders(startDate, endDate, { signal }) : Promise.resolve([])),
  );
  /** Shopify's rows are written by every sync except the one publishing Shiprocket's. */
  const writeShopify = shopifyResult.status === "fulfilled" && !publishShiprocket;

  const shiprocketAll =
    shiprocketResult.status === "fulfilled" ? shiprocketResult.value : [];
  // Recorded apart from the warning list. Shiprocket is the designated source
  // of truth for orders and revenue, so it failing is not the same kind of
  // event as a secondary source hiccuping — the caller needs to be able to
  // tell them apart, and until now it could not. Shiprocket's password stopped
  // being accepted on 4 September, every nightly run went on reporting success
  // because Shopify still answered, and the substitution ran for three weeks
  // with nothing anywhere saying so.
  //
  // Shopify is the designated source of orders and revenue. It is the only
  // system that can see the sales channel, so it is the only one that can tell
  // an online sale from a showroom one — which makes it the only one whose
  // revenue figure is correct. Shiprocket remains for returns and RTO, which
  // Shopify does not track.
  const officialFailed = shopifyResult.status === "rejected";

  const shopifyAll = shopifyResult.status === "fulfilled" ? shopifyResult.value : [];
  if (shopifyResult.status === "rejected") {
    // Named as the designated source, because a reader seeing only "Shopify:
    // error" alongside a plausible revenue total has no reason to think the
    // total is wrong. It is: every channel exclusion lives on this path, and
    // without it the figures fall back to a source that cannot see a channel
    // at all.
    warnings.push(
      `Shopify is the designated source of orders and revenue and it failed, so its stored rows ` +
      `are left as they were. Days it has no figures for show Shiprocket's, which cannot ` +
      `distinguish online sales from offline ones — ${shopifyResult.reason}`,
    );
  }

  // ------------------------------------------- offline sales, removed once
  //
  // An internal admin tool writes offline sales into Shopify. Shopify is the
  // only system that knows: Shiprocket receives the same orders through the
  // integration and records the integration's name, not Shopify's sub-channel,
  // so by itself it cannot tell a showroom sale from a website one.
  //
  // Done here rather than inside the connectors so both fetches stay parallel
  // and one rule governs both sources — a filter in each would drift, and the
  // two would quietly disagree about the day's revenue.
  // Classified against the list in sales_channels, not the one in the code.
  //
  // The connector already set an `offline` flag from the code's copy, and it
  // is deliberately not used here: the reads filter on the stored list, so a
  // sync that reported a different verdict would be describing a figure no
  // screen shows. One list decides, and it is the one a person can edit.
  const policy = channelPolicy(
    (await salesChannels()).filter((row) => row.included).map((row) => row.channel),
  );
  const allowed = policy.allowed;
  const counts = (order: { channel: string }) => allowed.includes(normaliseChannel(order.channel));

  /*
   * The policy's own signals, said out loud.
   *
   * These were being computed and thrown away: `allowedChannelNames` returns
   * only the list, so a channel admitting revenue with no authorised home for
   * it was detected on every sync and reported to nobody. A check whose result
   * is discarded is not a check.
   *
   * `admittedWithoutMapping` is the one that matters. A channel reaches it by
   * being enabled in sales_channels while CANONICAL_CHANNELS says nothing
   * about it — which is exactly the hole that trusting the editable display
   * label would leave open: rename a row's label to "Online Store" and it
   * would look authorised. The label is prose; the mapping is the authority.
   */
  if (policy.unavailable) {
    warnings.push(
      "The sales-channel policy could not be read, so these totals were classified by the " +
      "code's fallback list rather than the configured one. Treat them as provisional.",
    );
  } else if (policy.empty) {
    warnings.push(
      "The sales-channel policy includes no channels at all, so no order counted as online " +
      "revenue. A zero here is the configuration, not a measurement.",
    );
  }
  if (policy.admittedWithoutMapping.length) {
    warnings.push(
      `${policy.admittedWithoutMapping.length} enabled channel(s) count towards revenue with no ` +
      `approved channel to belong to: ${policy.admittedWithoutMapping.join(", ")}. ` +
      `Map each one in CANONICAL_CHANNELS or disable it — an editable label is not authorisation.`,
    );
  }

  const offlineOrders = shopifyAll.filter((order) => !counts(order));
  const shopifyOrders = shopifyAll.filter(counts);

  // Both the display name and its digits, because Shiprocket's channel_order_id
  // format varies with the integration's vintage.
  const excludedIds = new Set<string>();
  for (const order of offlineOrders) {
    if (order.name) {
      excludedIds.add(order.name);
      const digits = order.name.replace(/\D/g, "");
      if (digits) excludedIds.add(digits);
    }
    if (order.orderId) excludedIds.add(order.orderId);
  }

  const shiprocketOrders = excludedIds.size
    ? shiprocketAll.filter((order) => {
        const id = String(order.orderId ?? "").trim();
        if (!id) return true;
        if (excludedIds.has(id)) return false;
        const digits = id.replace(/\D/g, "");
        return !(digits && excludedIds.has(digits));
      })
    : shiprocketAll;

  if (offlineOrders.length) {
    // Named, not merely counted.
    //
    // Revenue is an allowlist now, so anything Shopify reports under a channel
    // this does not recognise is dropped — including, if a field ever comes
    // back empty, orders that were perfectly good. That failure would look
    // exactly like a quiet month. Naming the channels makes it a one-line fix
    // instead of another round of guessing.
    const byChannel = new Map<string, { orders: number; revenue: number }>();
    for (const order of offlineOrders) {
      const entry = byChannel.get(order.channel) ?? { orders: 0, revenue: 0 };
      entry.orders += 1;
      entry.revenue += netOrderValue(order);
      byChannel.set(order.channel, entry);
    }
    const summary = [...byChannel.entries()]
      .sort((a, b) => b[1].revenue - a[1].revenue)
      .map(([channel, totals]) =>
        `${channel}: ${totals.orders} order${totals.orders === 1 ? "" : "s"}, ` +
        `₹${Math.round(totals.revenue).toLocaleString("en-IN")}`)
      .join("; ");

    warnings.push(
      `Excluded ${offlineOrders.length} order${offlineOrders.length === 1 ? "" : "s"} ` +
      `from channels that are not online revenue — ${summary}.`,
    );
  }

  // The included side, reported for the same reason as the excluded one.
  //
  // Without this, an order wrongly counted is invisible: the total is simply
  // higher than it should be and nothing says which channel supplied it. That
  // is exactly how "web" from sourceName came to count five offline orders as
  // Online Store on a day Shopify itself recorded none there.
  if (shopifyOrders.length) {
    const byChannel = new Map<string, { orders: number; revenue: number }>();
    for (const order of shopifyOrders) {
      const entry = byChannel.get(order.channel) ?? { orders: 0, revenue: 0 };
      entry.orders += 1;
      entry.revenue += netOrderValue(order);
      byChannel.set(order.channel, entry);
    }
    warnings.push(
      `Counted as online revenue — ` +
      [...byChannel.entries()]
        .sort((a, b) => b[1].revenue - a[1].revenue)
        .map(([channel, totals]) =>
          `${channel}: ${totals.orders} order${totals.orders === 1 ? "" : "s"}, ` +
          `₹${Math.round(totals.revenue).toLocaleString("en-IN")}`)
        .join("; ") + ".",
    );
  }

  // The guard itself is below; this is where it runs, before anything is
  // cleared, because a refusal after the delete would be no protection at all.
  if (shopifyResult.status === "fulfilled") {
    const held = await sql`
      SELECT COALESCE(SUM(orders), 0)::int + COALESCE(SUM(cancelled), 0)::int AS n
      FROM commerce_daily
      WHERE source = 'shopify' AND date BETWEEN ${startDate}::date AND ${endDate}::date
    `;
    // Counted over the same calendar window as the stored side, which is not
    // the window the orders were fetched over: the Shopify search runs a day
    // early and two days late so a timezone edge cannot drop an order. Left
    // uncounted, those extra days inflated the fetched side and would have
    // hidden the very truncation this looks for.
    const comparable = shopifyAll.filter(
      (order) => order.date >= startDate && order.date <= endDate,
    ).length;

    const drop = suspiciousDrop(comparable, Number(held[0]?.n) || 0);
    if (drop) {
      throw new Error(
        `Shopify returned ${comparable} orders for ${startDate}..${endDate}, against ` +
        `${drop.stored} already stored — a fall of ${Math.round(drop.fraction * 100)}%. The ` +
        `response was well formed, so this is more likely a truncated fetch than a real ` +
        `change. Nothing was written; the stored figures are untouched and the next ` +
        `successful sync will update them.`,
      );
    }
  }

  // ---------------------------------------------------- official commerce
  //
  // Only over the dates it may speak for. Shopify says which orders are offline,
  // so when it did not answer, a day that already has Shopify's figures keeps
  // the filtered Shiprocket row it has: replacing it would put showroom sales
  // back. A day with none is the stand-in Shiprocket exists for.
  const shiprocketDates: Array<[string, string]> = !publishShiprocket ? []
    : shopifyResult.status === "fulfilled" ? [[startDate, endDate]]
      : await datesWithoutShopify(sql, startDate, endDate, shiprocketOrders);
  if (publishShiprocket) await refuseShiprocketShortfall(sql, startDate, endDate, shiprocketAll);

  if (shiprocketOrders.length > 0) {
    const byDate = new Map<string, {
      orders: number; revenue: number;
      cancelled: number; cancelledRevenue: number;
      returned: number; returnedRevenue: number;
    }>();
    for (const order of shiprocketOrders) {
      const entry = byDate.get(order.date) ?? {
        orders: 0, revenue: 0, cancelled: 0, cancelledRevenue: 0, returned: 0, returnedRevenue: 0,
      };
      if (order.cancelled) {
        entry.cancelled += 1;
        // Kept out of revenue, as before, but recorded — a cancellation the
        // team made on a confirmation call is a number they need to see, not
        // just an absence from a total.
        entry.cancelledRevenue += order.revenue;
      } else {
        entry.orders += 1;
        entry.revenue += order.revenue;
      }
      if (order.returned) {
        entry.returned += 1;
        entry.returnedRevenue += order.revenue;
      }
      byDate.set(order.date, entry);
    }

    const rows = [...byDate.entries()].map(([date, entry]) => [
      date,
      "shiprocket",
      // Shiprocket cannot see a channel. It receives Shopify's orders through
      // the integration and records the integration's name, so an empty
      // channel here is the truth rather than a gap — and it means these rows
      // are counted as they stand, which is why the offline order ids are
      // still filtered out above instead of being stored and filtered later.
      "",
      entry.orders,
      entry.revenue,
      entry.cancelled,
      entry.cancelledRevenue,
      entry.returned,
      entry.returnedRevenue,
    ]);
    for (const [from, to] of shiprocketDates) {
      rowsWritten += await replaceRange(sql, {
        table: "commerce_daily",
        startDate: from,
        endDate: to,
        scope: { column: "source", value: "shiprocket" },
        columns: [
          "date", "source", "channel", "orders", "revenue",
          "cancelled", "cancelled_revenue", "returned", "returned_revenue",
        ],
        conflict: ["date", "source", "channel"],
        fence,
        rows: rows.filter((row) => String(row[0]) >= from && String(row[0]) <= to),
      });
    }
  }

  // ------------------------------------------------------- shopify commerce
  //
  // Every order is written, including the ones that are not online revenue,
  // each under its own channel. The reads decide which count.
  //
  // This is the whole point of the change. While the decision was made here,
  // adding a channel to the allowlist meant re-ingesting every affected date,
  // and an order that stopped qualifying left a row behind in one table and
  // not the other. Stored, the exclusion is a predicate the next page load
  // applies — and a mistake in the list costs a row in sales_channels rather
  // than a backfill.
  //
  // Written whenever Shopify answered, not only when it returned rows: a range
  // whose every order stopped qualifying must still have its old rows cleared,
  // and replaceRange's delete covers the whole range for exactly that reason.
  if (writeShopify) {
    const byDateChannel = new Map<string, {
      date: string; channel: string;
      orders: number; revenue: number; cancelled: number; cancelledRevenue: number;
    }>();
    for (const order of shopifyAll) {
      // Normalised on the way in, so the stored value can be compared to
      // sales_channels by equality and the index can be used. The raw label
      // survives in the warnings below.
      const channel = normaliseChannel(order.channel);
      const rowKey = `${order.date}|${channel}`;
      const entry = byDateChannel.get(rowKey) ??
        { date: order.date, channel, orders: 0, revenue: 0, cancelled: 0, cancelledRevenue: 0 };

      // Noted before the value is used, so a figure entering the ledger under
      // an untested shape is never indistinguishable from one the
      // reconciliation fully supports.
      const anomaly = revenueAnomaly(order);
      if (anomaly === "negative-net") anomalies.negativeNet += 1;
      if (anomaly === "edited-and-refunded") anomalies.editedAndRefunded += 1;
      if (anomaly && anomalies.orders.length < 50) anomalies.orders.push(order.name);

      if (order.cancelled) {
        entry.cancelled += 1;
        // What the cancellation cost, taken from the total as placed. Shopify
        // zeroes currentTotalPriceSet on cancellation, so using that would
        // report every cancelled order as worth nothing — which is how this
        // figure came to be Shiprocket's alone.
        entry.cancelledRevenue += cancelledOrderValue(order);
      } else {
        entry.orders += 1;
        entry.revenue += netOrderValue(order);
      }
      byDateChannel.set(rowKey, entry);
    }

    rowsWritten += await replaceRange(sql, {
      table: "commerce_daily",
      startDate,
      endDate,
      scope: { column: "source", value: "shopify" },
      columns: [
        "date", "source", "channel", "orders", "revenue",
        "cancelled", "cancelled_revenue", "returned", "returned_revenue",
      ],
      conflict: ["date", "source", "channel"],
      fence,
      rows: [...byDateChannel.values()].map((entry) => [
        entry.date,
        "shopify",
        entry.channel,
        entry.orders,
        entry.revenue,
        entry.cancelled,
        entry.cancelledRevenue,
        0,
        0,
      ]),
    });
  }

  /*
   * clearCommerceRows() lived here and is gone.
   *
   * It issued a DELETE for this sync's channelled rows and an UPDATE zeroing
   * its columns on the shared legacy ones — two statements, each its own
   * transaction, committed before the insert had been attempted. Both tables
   * that used it now go through replaceSharedRange(), which does the same two
   * things plus the insert and the cleanup in one transaction per date.
   */

  // -------------------------------------------------------- geography
  // Orders and revenue by city. Sessions are filled in separately by the GA4
  // sync, which is why this updates only the order columns and leaves sessions
  // untouched on rows that already exist.
  // Shopify first, matching revenue's provenance. It also reaches much further
  // back: Shiprocket's orders endpoint serves only the most recent few hundred.
  //
  // All of them: the channel goes on the row and the read decides. When
  // Shopify does not answer, the cities stay as they were.
  const geoSource: Array<{
    date: string; state: string; city: string; channel?: string;
    grossTotal: number; refunded?: number; cancelled: boolean;
  }> = shopifyAll;
  if (writeShopify) {
    const byPlace = new Map<string, {
      date: string; state: string; city: string; channel: string; orders: number; revenue: number;
    }>();
    for (const order of geoSource) {
      if (order.cancelled) continue;
      // Canonicalised so a shipping address meets GA4 on the same row. Without
      // this, Bengaluru and Bangalore are two cities and neither has both
      // sessions and orders.
      const state = canonicalState(order.state);
      const city = canonicalCity(order.city);
      const channel = normaliseChannel(order.channel);
      const placeKey = `${order.date}|${state}|${city}|${channel}`;
      const entry = byPlace.get(placeKey) ??
        { date: order.date, state, city, channel, orders: 0, revenue: 0 };
      entry.orders += 1;
      entry.revenue += netOrderValue(order);
      byPlace.set(placeKey, entry);
    }

    // One transaction per date: the legacy rows are stripped of their commerce
    // half, this sync's own channelled rows are deleted, the fresh ones go in,
    // and whatever is left holding nothing goes — together, or not at all.
    //
    // The clear used to be two statements committed before the insert had even
    // been attempted, and it only ever deleted the channelled rows. The legacy
    // rows kept their old orders, which are counted as they stand, so a
    // re-synced date was counted twice. That is the whole of this table's
    // 1,883-order drift, and inverting a scope flag would not have touched it.
    rowsWritten += await replaceSharedRange(sql, {
      table: "geo_daily",
      columns: ["date", "state", "city", "channel", "orders", "revenue"],
      conflict: ["date", "state", "city", "channel"],
      fence,
      // Only the commerce half; sessions belong to the GA4 sync, which writes
      // its own row at channel = ''.
      updateColumns: ["orders", "revenue"],
      startDate,
      endDate,
      // Names sessions as well, so a legacy row stripped of its orders does not
      // stay behind as a city nobody visited and nobody bought from.
      emptyWhenAllZero: ["sessions", "orders", "revenue"],
      rows: [...byPlace.values()].map((entry) => [
        entry.date, entry.state, entry.city, entry.channel, entry.orders, entry.revenue,
      ]),
    });
  }

  // ----------------------------------------------- Shiprocket order geography
  // Separate from geo_daily: this powers the State -> City -> Pincode explorer
  // and deliberately keeps cancelled/RTO demand visible without mixing it into
  // official net sales. No customer name, phone, email, or street address is stored.
  // Written for both sources, tagged, because they reach back different
  // distances. Shiprocket's endpoint serves only its most recent 341 orders,
  // about two months, so it cannot supply the seasons worth studying; Shopify
  // holds the same orders for two years with the pincode in a field of its own.
  const writeOrderGeography = async (
    source: "shiprocket" | "shopify",
    orders: Array<{
      date: string; state: string; city: string; pincode?: string; channel?: string;
      grossTotal: number; refunded?: number; cancelled: boolean; returned?: boolean;
    }>,
    from = startDate,
    to = endDate,
  ) => {
    const byOrderPlace = new Map<string, {
      date: string; state: string; city: string; pincode: string; channel: string;
      orders: number; revenue: number; cancelled: number; cancelledRevenue: number;
      returned: number; returnedRevenue: number;
    }>();

    for (const order of orders) {
      const state = canonicalState(order.state);
      const city = canonicalCity(order.city);
      // Digits only: Shopify returns "400 002" and "400002-" in the wild, and
      // those would otherwise become separate pincodes from the same address.
      const pincode = String(order.pincode ?? "").replace(/\D/g, "").slice(0, 6);
      const channel = normaliseChannel(order.channel);
      const placeKey = `${order.date}|${state}|${city}|${pincode}|${channel}`;
      const entry = byOrderPlace.get(placeKey) ?? {
        date: order.date, state, city, pincode, channel, orders: 0, revenue: 0,
        cancelled: 0, cancelledRevenue: 0, returned: 0, returnedRevenue: 0,
      };

      if (order.cancelled) {
        entry.cancelled += 1;
        entry.cancelledRevenue += cancelledOrderValue(order);
      } else {
        entry.orders += 1;
        // Net of refunds, matching the ledger.
        //
        // It used to be gross here and net there, which made the two screens
        // disagree by exactly the month's refunds — and since the geography
        // screen now checks itself against the ledger, that gap read as drift
        // and set a repair running on every view of a range containing a
        // refund. The repair was working correctly; the two numbers simply
        // meant different things.
        entry.revenue += netOrderValue(order);
      }
      if (order.returned) {
        entry.returned += 1;
        entry.returnedRevenue += order.grossTotal;
      }
      byOrderPlace.set(placeKey, entry);
    }

    /*
     * Atomic per date, exactly as the ledger is.
     *
     * This was clearRange() followed by upsert() — two requests, each its own
     * transaction, with the delete committed before the write began. A failure
     * between them left the range empty: not drifted, gone. That is a worse
     * outcome than the drift Stage B exists to repair, and Stage B would have
     * run twenty-two months through it.
     *
     * replaceRange puts the delete and the inserts for a set of dates in one
     * transaction, so a failed month leaves its dates holding the rows they
     * already had. The empty-replacement guard comes with it, which is why the
     * early return on no orders is gone: a range that legitimately has none
     * still needs its old rows cleared, and the guard is what tells that apart
     * from a fetch that came back short.
     */
    return replaceRange(sql, {
      table: "order_geo_daily",
      startDate: from,
      endDate: to,
      scope: { column: "source", value: source },
      columns: [
        "date", "source", "state", "city", "pincode", "channel", "orders", "revenue",
        "cancelled", "cancelled_revenue", "returned", "returned_revenue",
      ],
      conflict: ["date", "source", "state", "city", "pincode", "channel"],
      fence,
      rows: [...byOrderPlace.values()].map((entry) => [
        entry.date, source, entry.state, entry.city, entry.pincode, entry.channel,
        entry.orders, entry.revenue,
        entry.cancelled, entry.cancelledRevenue, entry.returned, entry.returnedRevenue,
      ]),
    });
  };

  // Cleared before reloading, because an upsert cannot express a deletion.
  //
  // order_geo_daily holds one row per pincode per day, so an order that used
  // to be counted and is now excluded leaves its row behind with nothing to
  // overwrite it. That is exactly what happened: commerce_daily keys on
  // (date, source) and was corrected by the next write, while a single
  // ₹10 lakh offline order sat untouched in the geography table and carried
  // the day's average order value to ₹67,900.
  //
  // Guarded on the fetch having succeeded, not on it having returned rows.
  //
  // Those are different questions and the difference is the whole bug. A range
  // where every order came through the admin tool has no online orders left
  // after filtering, so a row-count guard would skip the clear and leave the
  // excluded orders sitting there — permanently, since no later sync would
  // ever produce a row to overwrite them. Exactly the days this exists to fix.
  //
  // A failed fetch still skips the clear, which is the protection that guard
  // was reaching for: deleting a day and then failing to refill it would turn
  // an outage into data loss.
  for (const [from, to] of shiprocketDates) {
    // The clear happens inside replaceRange, in the same transaction as the
    // write, so there is no window where this range is empty.
    rowsWritten += await writeOrderGeography(
      "shiprocket",
      // Shiprocket's figure is already the order value, with no refunds of its
      // own to deduct, so it enters the one definition as a gross total.
      shiprocketOrders
        .filter((order) => order.date >= from && order.date <= to)
        .map((order) => ({ ...order, grossTotal: order.revenue })),
      from, to,
    );
  }
  if (writeShopify) {
    // All of them, tagged. The exclusion is now the reader's to apply.
    rowsWritten += await writeOrderGeography("shopify", shopifyAll);
  }

  // ------------------------------------------------------- traffic orders
  // Same pattern: orders and revenue by source/medium here, sessions from GA4.
  if (writeShopify) {
    const byUtm = new Map<
      string,
      {
        date: string; source: string; medium: string; campaign: string; channel: string;
        orders: number; revenue: number;
      }
    >();
    for (const order of shopifyAll) {
      if (order.cancelled) continue;
      const channel = normaliseChannel(order.channel);
      const utmKey = `${order.date}|${order.source}|${order.medium}|${order.campaign}|${channel}`;
      const entry =
        byUtm.get(utmKey) ??
        {
          date: order.date,
          source: order.source,
          medium: order.medium,
          campaign: order.campaign,
          channel,
          orders: 0,
          revenue: 0,
        };
      entry.orders += 1;
      entry.revenue += netOrderValue(order);
      byUtm.set(utmKey, entry);
    }

    // Same shared-row shape as geo_daily, so the same call: the legacy rows at
    // channel = '' are stripped of their commerce half, this sync's own rows
    // are deleted, the fresh ones go in, and anything left empty goes — one
    // transaction per date. Measured drift before this: 6 orders and ₹12,854
    // over four months, two orders of magnitude smaller than geo_daily's but
    // the identical mechanism, so it would have kept accruing.
    rowsWritten += await replaceSharedRange(sql, {
      table: "traffic_daily",
      columns: [
        "date", "source", "medium", "campaign", "landing_page", "channel", "orders", "revenue",
      ],
      conflict: ["date", "source", "medium", "campaign", "landing_page", "channel"],
      fence,
      updateColumns: ["orders", "revenue"],
      startDate,
      endDate,
      emptyWhenAllZero: ["sessions", "orders", "revenue"],
      rows: [...byUtm.values()].map((entry) => [
        entry.date, entry.source, entry.medium, entry.campaign, "", entry.channel,
        entry.orders, entry.revenue,
      ]),
    });
  }

  if (anomalies.negativeNet || anomalies.editedAndRefunded) {
    warnings.push(
      `${anomalies.negativeNet + anomalies.editedAndRefunded} order(s) carry a revenue shape this ` +
      `definition is not known to handle: ${anomalies.negativeNet} with more refunded than the ` +
      `order was worth, ${anomalies.editedAndRefunded} edited and refunded. The totals include ` +
      `them and are the best available, but are not fully validated. ` +
      `${anomalies.orders.slice(0, 10).join(", ")}` +
      `${anomalies.orders.length > 10 ? ` and ${anomalies.orders.length - 10} more` : ""}.`,
    );
  }

  return {
    rowsWritten,
    shiprocketOrders: shiprocketOrders.length,
    shopifyOrders: shopifyOrders.length,
    warnings,
    officialFailed,
    revenueAnomalies: anomalies,
  };
}

/**
 * Whether a fetch came back implausibly smaller than what is already stored.
 *
 * The case neither other guard catches. The connector refuses a page it cannot
 * interpret, and replaceRange refuses to put nothing where something was; this
 * is the one in between — three hundred orders exist, three come back,
 * correctly shaped, no errors. Only the volume says so.
 *
 * Deliberately loose, and deliberately one-directional:
 *
 *   - A truncated fetch loses whole pages of 250, so realistic loss is far
 *     past a fifth. A tighter bar would fire on an order genuinely deleted in
 *     Shopify and block the sync over a real, if unusual, change.
 *   - It looks for a fall and never a rise. Dates written before the channel
 *     column hold only the orders that passed the old ingest filter, so a
 *     fetch legitimately returns more than is stored there.
 *   - Below twenty stored orders it does not compare at all, because the
 *     arithmetic is noise: two orders against three is a 33% fall and means
 *     nothing.
 *
 * A cancellation cannot trigger it. Cancelled orders are still fetched and
 * still counted in the stored total, which sums orders and cancelled together
 * — a cancellation moves one between those columns and changes neither side.
 * Nor can a channel change: every order is stored whatever its channel, so
 * inclusion affects what is read, never what is counted here.
 */
export function suspiciousDrop(
  fetched: number,
  stored: number,
): { stored: number; fraction: number } | null {
  const SUSPICIOUS_DROP = 0.2;
  const ENOUGH_TO_COMPARE = 20;
  if (stored < ENOUGH_TO_COMPARE) return null;
  if (fetched >= stored * (1 - SUSPICIOUS_DROP)) return null;
  return { stored, fraction: 1 - fetched / stored };
}

/** The fetched dates Shopify holds nothing for: the only ones Shiprocket may write alone. */
async function datesWithoutShopify(
  sql: SqlClient, startDate: string, endDate: string, orders: Array<{ date: string }>,
): Promise<Array<[string, string]>> {
  const held = await sql`
    SELECT DISTINCT to_char(date, 'YYYY-MM-DD') AS d FROM commerce_daily
    WHERE source = 'shopify' AND date BETWEEN ${startDate}::date AND ${endDate}::date`;
  const shopifyHas = new Set(held.map((row) => String(row.d)));
  return [...new Set(orders.map((order) => order.date))]
    .filter((date) => !shopifyHas.has(date)).sort()
    .map((date) => [date, date]);
}

/**
 * The last check before Shiprocket's stored rows are replaced.
 *
 * The walk has already proved it reached the start of the range, so this is for
 * a list that was well formed and still short. Every order read is compared
 * with what is stored, before the offline ones are removed: removing a channel
 * from the online list is a decision, and must not look like lost orders.
 */
async function refuseShiprocketShortfall(
  sql: SqlClient, startDate: string, endDate: string, orders: Array<{ date: string }>,
): Promise<void> {
  const rows = await sql`
    SELECT to_char(date, 'YYYY-MM-DD') AS d, SUM(orders + cancelled)::int AS n FROM commerce_daily
    WHERE source = 'shiprocket' AND date BETWEEN ${startDate}::date AND ${endDate}::date
    GROUP BY date ORDER BY date`;
  const read = new Set(orders.map((order) => order.date));
  const stored = rows.reduce((sum, row) => sum + Number(row.n), 0);
  // A handful can be deleted in Shiprocket; a day of them does not vanish.
  const vanished = rows.filter((row) => Number(row.n) >= 5 && !read.has(String(row.d))).map((row) => String(row.d));
  if (suspiciousDrop(orders.length, stored) || vanished.length) {
    throw new Error(
      `Shiprocket returned ${orders.length} orders for ${startDate}..${endDate}, against ${stored} already stored` +
      `${vanished.length ? `, and none at all for ${vanished.join(", ")}` : ""}. That is more likely a short ` +
      `answer than a real change, so nothing was replaced.`,
    );
  }
}

/** Re-exported so the ads sync can attribute spend without re-fetching Shopify. */
export async function fetchAttribution(startDate: string, endDate: string): Promise<VerifiedAttribution> {
  if (!shopify.configured()) return new Map();
  const [orders, channels] = await Promise.all([
    shopify.fetchOrders(startDate, endDate),
    salesChannels(),
  ]);
  return attributionFromOrders(
    orders,
    channels.filter((row) => row.included).map((row) => row.channel),
  );
}

export { clearRange };
