export type OrderGeoRow = {
  date: string;
  state: string;
  city: string;
  pincode: string;
  orders: number;
  revenue: number;
  cancelled: number;
  cancelledRevenue: number;
  returned: number;
  returnedRevenue: number;
};

export type OrderGeoSummary = Omit<OrderGeoRow, "date"> & { aov: number; share: number };
export type OrderGeoRank = "orders" | "revenue" | "aov";

/**
 * Derives AOV, share and ordering for rows already grouped by the database.
 *
 * The last four lines of summariseOrderGeo(), kept apart so the grouping can
 * move into SQL without the arithmetic moving with it. One definition of AOV,
 * one of share, one sort — and the sort is the same expression, so a tie on
 * the ranked field still resolves by orders.
 *
 * `totalOrders` is the whole selected range, never the filtered subset. Share
 * is a share of everything the range sold, which is what the screen has always
 * shown even when a state is selected.
 *
 * `tiebreak` resolves a tie on both the ranked field and orders. The old path
 * left those to insertion order, which was first-appearance by date and cannot
 * be reconstructed once the date is grouped away, so the caller names a stable
 * field instead.
 */
export function rankOrderGeo<T extends {
  state: string; city: string; pincode?: string;
  orders: number; revenue: number;
  cancelled: number; cancelledRevenue: number;
  returned: number; returnedRevenue: number;
}>(
  rows: T[],
  totalOrders: number,
  rank: OrderGeoRank,
  tiebreak: (a: T, b: T) => number,
): OrderGeoSummary[] {
  const summaries: OrderGeoSummary[] = rows.map((row) => ({
    state: row.state,
    city: row.city,
    pincode: row.pincode ?? "",
    orders: row.orders,
    revenue: row.revenue,
    cancelled: row.cancelled,
    cancelledRevenue: row.cancelledRevenue,
    returned: row.returned,
    returnedRevenue: row.returnedRevenue,
    aov: row.orders ? row.revenue / row.orders : 0,
    share: totalOrders ? (row.orders / totalOrders) * 100 : 0,
  }));
  const original = new Map(summaries.map((s, i) => [s, rows[i]]));
  return summaries.sort(
    (a, b) =>
      (b[rank] - a[rank])
      || (b.orders - a.orders)
      || tiebreak(original.get(a)!, original.get(b)!),
  );
}

export function summariseOrderGeo(
  rows: OrderGeoRow[],
  level: "state" | "city" | "pincode",
  rank: OrderGeoRank = "orders",
  selectedState = "",
  selectedCity = "",
): OrderGeoSummary[] {
  const filtered = rows.filter((row) =>
    (!selectedState || row.state === selectedState) && (!selectedCity || row.city === selectedCity));
  const totalOrders = filtered.reduce((sum, row) => sum + row.orders, 0);
  const groups = new Map<string, OrderGeoSummary>();

  // A pincode is grouped by itself, not by the name written beside it.
  //
  // Shopify's city field is typed by the customer, so one pincode arrives under
  // many spellings — 201301 as Gautam Buddha Nagar, Greater Noida West, Noida
  // and "Noda"; 122002 as Gurugram and "Gurgoan". Keyed on the name too, 462
  // pincodes split into separate rows and 5,522 orders were spread across them,
  // which pushed the largest place off the top of a table built for choosing
  // where to buy media. The pincode is authoritative; the label is not.
  const labels = new Map<string, Map<string, number>>();

  for (const row of filtered) {
    const key = level === "state" ? row.state : level === "city" ? `${row.state}\0${row.city}` : row.pincode;

    if (level === "pincode") {
      // The name shown is whichever spelling most of the orders used.
      const tally = labels.get(key) ?? new Map<string, number>();
      const label = `${row.state}\0${row.city}`;
      tally.set(label, (tally.get(label) ?? 0) + row.orders);
      labels.set(key, tally);
    }
    const current = groups.get(key) ?? {
      state: row.state,
      city: level === "state" ? "" : row.city,
      pincode: level === "pincode" ? row.pincode : "",
      orders: 0, revenue: 0, cancelled: 0, cancelledRevenue: 0,
      returned: 0, returnedRevenue: 0, aov: 0, share: 0,
    };
    current.orders += row.orders;
    current.revenue += row.revenue;
    current.cancelled += row.cancelled;
    current.cancelledRevenue += row.cancelledRevenue;
    current.returned += row.returned;
    current.returnedRevenue += row.returnedRevenue;
    groups.set(key, current);
  }

  // Apply the dominant label now that every row has been counted.
  if (level === "pincode") {
    for (const [pincode, tally] of labels) {
      const item = groups.get(pincode);
      if (!item) continue;
      const [best] = [...tally.entries()].sort((a, b) => b[1] - a[1]);
      if (!best) continue;
      const [state, city] = best[0].split("\0");
      item.state = state;
      item.city = city;
    }
  }

  const result = [...groups.values()];
  for (const item of result) {
    item.aov = item.orders ? item.revenue / item.orders : 0;
    item.share = totalOrders ? (item.orders / totalOrders) * 100 : 0;
  }
  return result.sort((a, b) => (b[rank] - a[rank]) || (b.orders - a.orders));
}
