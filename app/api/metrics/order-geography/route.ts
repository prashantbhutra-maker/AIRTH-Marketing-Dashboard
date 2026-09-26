import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { resolveRange } from "@/lib/metrics/range";
import { orderGeography } from "@/lib/sources/postgres";
import { summariseOrderGeo, type OrderGeoRank } from "@/lib/metrics/order-geography";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;
  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const rankParam = request.nextUrl.searchParams.get("rank");
    const rank: OrderGeoRank = rankParam === "revenue" || rankParam === "aov" ? rankParam : "orders";
    const rows = await orderGeography(start, end);
    const totals = rows.reduce((acc, row) => ({
      orders: acc.orders + row.orders, revenue: acc.revenue + row.revenue,
      cancelled: acc.cancelled + row.cancelled, returned: acc.returned + row.returned,
    }), { orders: 0, revenue: 0, cancelled: 0, returned: 0 });
    return NextResponse.json({
      ok: true, range: { start, end }, rank, available: rows.length > 0,
      totals: { ...totals, aov: totals.orders ? totals.revenue / totals.orders : 0 },
      states: summariseOrderGeo(rows, "state", rank),
      cities: summariseOrderGeo(rows, "city", rank),
      pincodes: summariseOrderGeo(rows, "pincode", rank),
    }, { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } });
  } catch (error) { return failure(error); }
}
