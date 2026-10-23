/**
 * Commerce sync — orders, revenue, geography, and UTM attribution.
 *
 * Shiprocket is official for orders and revenue. Shopify supplies the two things
 * Shiprocket cannot: which UTM brought the order, and a reliable shipping city.
 * They are written to different tables and never summed together.
 */

import { requireSql } from "@/lib/db/client";
import { upsert, clearRange } from "@/lib/db/upsert";
import * as shiprocket from "@/lib/connectors/shiprocket";
import * as shopify from "@/lib/connectors/shopify";
import { isPaidFrom } from "@/lib/metrics/attribution";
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

export function attributionFromOrders(orders: shopify.NormalisedOrder[]): VerifiedAttribution {
  const attribution: VerifiedAttribution = new Map();

  for (const order of orders) {
    if (order.cancelled) continue;
    // Offline sales never saw an ad, so they cannot be credited to one.
    //
    // Filtered here rather than at the call site because fetchAttribution
    // reaches Shopify directly for the ads sync and does not pass through the
    // commerce path where the other exclusions happen. A showroom sale to a
    // customer who once clicked an ad still carries that UTM, and would have
    // been counted as verified revenue against Meta.
    if (order.offline) continue;
    const net = order.revenue - order.refunded;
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

export async function syncCommerce(startDate: string, endDate: string): Promise<CommerceSyncResult> {
  const sql = requireSql();
  const warnings: string[] = [];
  let rowsWritten = 0;

  // Fetched in parallel: neither depends on the other, and each is the slow part
  // of its own request chain.
  const [shiprocketResult, shopifyResult] = await Promise.allSettled([
    shiprocket.configured() ? shiprocket.fetchOrders(startDate, endDate) : Promise.resolve([]),
    shopify.configured() ? shopify.fetchOrders(startDate, endDate) : Promise.resolve([]),
  ]);

  const shiprocketAll =
    shiprocketResult.status === "fulfilled" ? shiprocketResult.value : [];
  if (shiprocketResult.status === "rejected") {
    warnings.push(`Shiprocket: ${shiprocketResult.reason}`);
  }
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
      `Shopify is the designated source of orders and revenue and it failed, so no channel ` +
      `filtering was applied and the figures below come from Shiprocket, which cannot ` +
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
  const offlineOrders = shopifyAll.filter((order) => order.offline);
  const shopifyOrders = shopifyAll.filter((order) => !order.offline);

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
      entry.revenue += order.revenue;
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
      entry.revenue += order.revenue;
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

  // ---------------------------------------------------- official commerce
  //
  // Cleared on a successful fetch, before anything is written. The ledger
  // keys on (date, source), so a day that still produces a row corrects
  // itself — but a day whose every order turned out to be offline produces no
  // row at all, and the old inflated one would survive untouched. That day is
  // precisely the one this is for.
  if (shiprocketResult.status === "fulfilled") {
    await clearRange(sql, "commerce_daily", startDate, endDate, { column: "source", value: "shiprocket" });
  }
  if (shopifyResult.status === "fulfilled") {
    await clearRange(sql, "commerce_daily", startDate, endDate, { column: "source", value: "shopify" });
  }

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

    rowsWritten += await upsert(sql, {
      table: "commerce_daily",
      columns: [
        "date", "source", "orders", "revenue",
        "cancelled", "cancelled_revenue", "returned", "returned_revenue",
      ],
      conflict: ["date", "source"],
      rows: [...byDate.entries()].map(([date, entry]) => [
        date,
        "shiprocket",
        entry.orders,
        entry.revenue,
        entry.cancelled,
        entry.cancelledRevenue,
        entry.returned,
        entry.returnedRevenue,
      ]),
    });
  }

  // ------------------------------------------------- shopify validation
  if (shopifyOrders.length > 0) {
    const byDate = new Map<string, {
      orders: number; revenue: number; cancelled: number; cancelledRevenue: number;
    }>();
    for (const order of shopifyOrders) {
      const entry = byDate.get(order.date) ?? { orders: 0, revenue: 0, cancelled: 0, cancelledRevenue: 0 };
      if (order.cancelled) {
        entry.cancelled += 1;
        // What the cancellation cost, taken from the total as placed. Shopify
        // zeroes currentTotalPriceSet on cancellation, so using that would
        // report every cancelled order as worth nothing — which is how this
        // figure came to be Shiprocket's alone.
        entry.cancelledRevenue += order.originalRevenue;
      } else {
        entry.orders += 1;
        entry.revenue += order.revenue - order.refunded;
      }
      byDate.set(order.date, entry);
    }

    rowsWritten += await upsert(sql, {
      table: "commerce_daily",
      columns: [
        "date", "source", "orders", "revenue",
        "cancelled", "cancelled_revenue", "returned", "returned_revenue",
      ],
      conflict: ["date", "source"],
      rows: [...byDate.entries()].map(([date, entry]) => [
        date,
        "shopify",
        entry.orders,
        entry.revenue,
        entry.cancelled,
        entry.cancelledRevenue,
        0,
        0,
      ]),
    });
  }

  /**
   * Zeroes the commerce half of a table the GA4 sync also writes to.
   *
   * geo_daily and traffic_daily carry sessions from analytics and orders from
   * here. Deleting the rows would take the sessions with them, so the order
   * columns are zeroed instead and then rewritten — which has the same effect
   * for a place that no longer has orders, without destroying the other half.
   */
  const clearCommerceColumns = async (table: "geo_daily" | "traffic_daily") => {
    await sql.query(
      `UPDATE ${table} SET orders = 0, revenue = 0 WHERE date BETWEEN $1::date AND $2::date`,
      [startDate, endDate],
    );
  };

  // -------------------------------------------------------- geography
  // Orders and revenue by city. Sessions are filled in separately by the GA4
  // sync, which is why this updates only the order columns and leaves sessions
  // untouched on rows that already exist.
  // Shopify first, matching revenue's provenance. It also reaches much further
  // back: Shiprocket's orders endpoint serves only the most recent few hundred.
  const geoSource = shopifyOrders.length > 0 ? shopifyOrders : shiprocketOrders;
  if (shopifyResult.status === "fulfilled" || shiprocketResult.status === "fulfilled") {
    await clearCommerceColumns("geo_daily");
  }
  if (geoSource.length > 0) {
    const byPlace = new Map<string, { date: string; state: string; city: string; orders: number; revenue: number }>();
    for (const order of geoSource) {
      if (order.cancelled) continue;
      // Canonicalised so a shipping address meets GA4 on the same row. Without
      // this, Bengaluru and Bangalore are two cities and neither has both
      // sessions and orders.
      const state = canonicalState(order.state);
      const city = canonicalCity(order.city);
      const placeKey = `${order.date}|${state}|${city}`;
      const entry = byPlace.get(placeKey) ?? { date: order.date, state, city, orders: 0, revenue: 0 };
      entry.orders += 1;
      entry.revenue += "refunded" in order ? order.revenue - order.refunded : order.revenue;
      byPlace.set(placeKey, entry);
    }

    rowsWritten += await upsert(sql, {
      table: "geo_daily",
      columns: ["date", "state", "city", "orders", "revenue"],
      conflict: ["date", "state", "city"],
      // Only the commerce half; sessions belong to the GA4 sync.
      updateColumns: ["orders", "revenue"],
      rows: [...byPlace.values()].map((entry) => [
        entry.date, entry.state, entry.city, entry.orders, entry.revenue,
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
      date: string; state: string; city: string; pincode?: string;
      revenue: number; cancelled: boolean; returned?: boolean;
    }>,
  ) => {
    if (orders.length === 0) return 0;

    const byOrderPlace = new Map<string, {
      date: string; state: string; city: string; pincode: string;
      orders: number; revenue: number; cancelled: number; cancelledRevenue: number;
      returned: number; returnedRevenue: number;
    }>();

    for (const order of orders) {
      const state = canonicalState(order.state);
      const city = canonicalCity(order.city);
      // Digits only: Shopify returns "400 002" and "400002-" in the wild, and
      // those would otherwise become separate pincodes from the same address.
      const pincode = String(order.pincode ?? "").replace(/\D/g, "").slice(0, 6);
      const placeKey = `${order.date}|${state}|${city}|${pincode}`;
      const entry = byOrderPlace.get(placeKey) ?? {
        date: order.date, state, city, pincode, orders: 0, revenue: 0,
        cancelled: 0, cancelledRevenue: 0, returned: 0, returnedRevenue: 0,
      };

      if (order.cancelled) {
        entry.cancelled += 1;
        entry.cancelledRevenue += order.revenue;
      } else {
        entry.orders += 1;
        entry.revenue += order.revenue;
      }
      if (order.returned) {
        entry.returned += 1;
        entry.returnedRevenue += order.revenue;
      }
      byOrderPlace.set(placeKey, entry);
    }

    return upsert(sql, {
      table: "order_geo_daily",
      columns: [
        "date", "source", "state", "city", "pincode", "orders", "revenue",
        "cancelled", "cancelled_revenue", "returned", "returned_revenue",
      ],
      conflict: ["date", "source", "state", "city", "pincode"],
      rows: [...byOrderPlace.values()].map((entry) => [
        entry.date, source, entry.state, entry.city, entry.pincode, entry.orders, entry.revenue,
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
  if (shiprocketResult.status === "fulfilled") {
    await clearRange(sql, "order_geo_daily", startDate, endDate, { column: "source", value: "shiprocket" });
    rowsWritten += await writeOrderGeography("shiprocket", shiprocketOrders);
  }
  if (shopifyResult.status === "fulfilled") {
    await clearRange(sql, "order_geo_daily", startDate, endDate, { column: "source", value: "shopify" });
    rowsWritten += await writeOrderGeography("shopify", shopifyOrders);
  }

  // ------------------------------------------------------- traffic orders
  // Same pattern: orders and revenue by source/medium here, sessions from GA4.
  if (shopifyResult.status === "fulfilled") {
    await clearCommerceColumns("traffic_daily");
  }
  if (shopifyOrders.length > 0) {
    const byChannel = new Map<
      string,
      { date: string; source: string; medium: string; campaign: string; orders: number; revenue: number }
    >();
    for (const order of shopifyOrders) {
      if (order.cancelled) continue;
      const channelKey = `${order.date}|${order.source}|${order.medium}|${order.campaign}`;
      const entry =
        byChannel.get(channelKey) ??
        {
          date: order.date,
          source: order.source,
          medium: order.medium,
          campaign: order.campaign,
          orders: 0,
          revenue: 0,
        };
      entry.orders += 1;
      entry.revenue += order.revenue - order.refunded;
      byChannel.set(channelKey, entry);
    }

    rowsWritten += await upsert(sql, {
      table: "traffic_daily",
      columns: ["date", "source", "medium", "campaign", "landing_page", "orders", "revenue"],
      conflict: ["date", "source", "medium", "campaign", "landing_page"],
      updateColumns: ["orders", "revenue"],
      rows: [...byChannel.values()].map((entry) => [
        entry.date, entry.source, entry.medium, entry.campaign, "", entry.orders, entry.revenue,
      ]),
    });
  }

  return {
    rowsWritten,
    shiprocketOrders: shiprocketOrders.length,
    shopifyOrders: shopifyOrders.length,
    warnings,
    officialFailed,
  };
}

/** Re-exported so the ads sync can attribute spend without re-fetching Shopify. */
export async function fetchAttribution(startDate: string, endDate: string): Promise<VerifiedAttribution> {
  if (!shopify.configured()) return new Map();
  return attributionFromOrders(await shopify.fetchOrders(startDate, endDate));
}

export { clearRange };
