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
    /*
     * Two totals, deliberately both computed and both reported.
     *
     * `distributed` is what the place rows actually add up to. `totals` is the
     * authoritative figure from the commerce ledger — the same one the Overview
     * shows — because one business quantity should be calculated in one place,
     * and the ledger is the side that matches Shopify exactly.
     *
     * The gap between them is not smoothed away. order_geo_daily was upserted
     * for most of its life with no clear, so when canonicalCity landed in
     * 9fd1e63 every re-synced date gained a second row for each renamed city
     * while the old row survived. Those duplicates are inside the city
     * breakdown, not merely in its sum — so a headline corrected to the ledger
     * while the cities still carry phantoms would make the screen disagree
     * with itself, which is worse than disagreeing with another screen.
     *
     * So the gap is surfaced and the distribution is marked unreliable for the
     * affected range. Scaling the cities to fit the correct total would invent
     * a per-city figure nobody measured.
     */
    const distributed = rows.reduce((acc, row) => ({
      orders: acc.orders + row.orders, revenue: acc.revenue + row.revenue,
      cancelled: acc.cancelled + row.cancelled, returned: acc.returned + row.returned,
    }), { orders: 0, revenue: 0, cancelled: 0, returned: 0 });

    const totals = ledger
      ? { ...distributed, orders: ledger.orders, revenue: ledger.revenue }
      : distributed;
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
      ledger && distributed.orders > 0 && Math.abs(distributed.orders - ledger.orders) > 0
        ? {
            here: { orders: distributed.orders, revenue: distributed.revenue },
            ledger: { orders: ledger.orders, revenue: ledger.revenue },
          }
        : null;

    /*
     * Whether the breakdown beneath the headline can be trusted.
     *
     * Reported per range rather than inferred from the totals, because the two
     * failures look different: duplicate rows inflate both orders and revenue,
     * while the old gross-of-refunds revenue inflates only revenue. A reader
     * ranking cities needs to know which of those is in front of them.
     */
    const integrity = ledger
      ? {
          authoritative: { orders: ledger.orders, revenue: ledger.revenue },
          distributed: { orders: distributed.orders, revenue: distributed.revenue },
          orderGap: distributed.orders - ledger.orders,
          revenueGap: Math.round((distributed.revenue - ledger.revenue) * 100) / 100,
          // Duplicates move the order count; the refund difference never does.
          likelyDuplicates: distributed.orders > ledger.orders,
          reliable: distributed.orders === ledger.orders
            && Math.abs(distributed.revenue - ledger.revenue) <= 1,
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
      integrity,
      repair,
      totals: { ...totals, aov: totals.orders ? totals.revenue / totals.orders : 0 },
      states: summariseOrderGeo(rows, "state", rank),
      cities: summariseOrderGeo(rows, "city", rank),
      pincodes: summariseOrderGeo(rows, "pincode", rank),
    }, { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } });
  } catch (error) { return failure(error); }
}
