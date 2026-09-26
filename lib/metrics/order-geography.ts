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

  for (const row of filtered) {
    const key = level === "state" ? row.state : level === "city" ? `${row.state}\0${row.city}` : `${row.state}\0${row.city}\0${row.pincode}`;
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

  const result = [...groups.values()];
  for (const item of result) {
    item.aov = item.orders ? item.revenue / item.orders : 0;
    item.share = totalOrders ? (item.orders / totalOrders) * 100 : 0;
  }
  return result.sort((a, b) => (b[rank] - a[rank]) || (b.orders - a.orders));
}
