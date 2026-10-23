import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { resolveRange } from "@/lib/metrics/range";
import { orderGeography, commerceTotals } from "@/lib/sources/postgres";
import { repairGeography } from "@/lib/sync/repair-geography";
import { summariseOrderGeo, type OrderGeoRank } from "@/lib/metrics/order-geography";

export const dynamic = "force-dynamic";
/** A repair runs a real Shopify crawl; the default ten seconds is too tight. */
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;
  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const rankParam = request.nextUrl.searchParams.get("rank");
    const rank: OrderGeoRank = rankParam === "revenue" || rankParam === "aov" ? rankParam : "orders";
    // Shopify unless asked otherwise: it is the only source with more than two
    // months of pincode history.
    const sourceParam = request.nextUrl.searchParams.get("source");
    const source = sourceParam === "shiprocket" ? "shiprocket" : "shopify";
    const [rows, ledger] = await Promise.all([
      orderGeography(start, end, source),
      // The same range from the commerce ledger, to check this screen against
      // the Overview. They read different tables and can drift apart.
      commerceTotals(start, end).catch(() => null),
    ]);
    const totals = rows.reduce((acc, row) => ({
      orders: acc.orders + row.orders, revenue: acc.revenue + row.revenue,
      cancelled: acc.cancelled + row.cancelled, returned: acc.returned + row.returned,
    }), { orders: 0, revenue: 0, cancelled: 0, returned: 0 });
    // What the data actually covers, as distinct from what was asked for.
    // Pincode history begins when Shiprocket was first synced, so a wider range
    // does not necessarily contain more: ask for six months over a month of
    // stored data and every figure is identical to the month, with nothing on
    // screen to say why.
    const dates = rows.map((row) => row.date).sort();
    const coverage = dates.length
      ? { first: dates[0], last: dates[dates.length - 1], days: new Set(dates).size }
      : null;

    // Flagged, not reconciled. Quietly preferring one number would hide the
    // fault; the screen says the two disagree and by how much, so a stale
    // table is visible rather than inferred from an implausible average.
    const mismatch =
      ledger && totals.orders > 0 && Math.abs(totals.orders - ledger.orders) > 0
        ? {
            here: { orders: totals.orders, revenue: totals.revenue },
            ledger: { orders: ledger.orders, revenue: ledger.revenue },
          }
        : null;

    // Repair on sight rather than asking for a backfill.
    //
    // Every previous fix for this ended in "now go and re-run the backfill",
    // and a re-sync run before the fix deployed looks exactly like one run
    // after. The page can tell it is stale, so it should mend itself.
    const repair = mismatch ? await repairGeography(start, end).catch(() => "unavailable" as const) : null;

    return NextResponse.json({
      ok: true, range: { start, end }, rank, coverage, source, available: rows.length > 0,
      mismatch,
      repair,
      totals: { ...totals, aov: totals.orders ? totals.revenue / totals.orders : 0 },
      states: summariseOrderGeo(rows, "state", rank),
      cities: summariseOrderGeo(rows, "city", rank),
      pincodes: summariseOrderGeo(rows, "pincode", rank),
    }, { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } });
  } catch (error) { return failure(error); }
}
