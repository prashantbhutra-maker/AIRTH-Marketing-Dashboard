/**
 * City and state conversion. Answers "which cities are working for us".
 *
 * Sessions come from GA4, orders and revenue from official commerce data. A city
 * with high revenue but low CVR is a traffic-quality problem; high CVR but low
 * sessions is a scaling opportunity. The UI ranks on both.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getGeo } from "@/lib/sources";
import { summariseGeo } from "@/lib/metrics/geo";
import { resolveRange } from "@/lib/metrics/range";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const rows = await getGeo(start, end);

    const allCities = summariseGeo(rows, "city");

    /**
     * Cities that cannot change anything on screen are not sent.
     *
     * GA4 names roughly 2,400 Indian towns over ninety days, and all of them
     * were being serialised and shipped: 297KB for a screen that shows twelve
     * rows. Measured from India that was 376ms of downloading on top of a
     * 390ms round trip — more than the query itself cost.
     *
     * The cut is lossless rather than a top-N, which would have been wrong.
     * This screen uses the list three ways: a table of the top twelve by
     * revenue, and scalingCandidates/underperformers, which both ignore
     * anything under 250 sessions. A city with no orders has no revenue and so
     * sorts below every city that has any, and a city under the session floor
     * is excluded from both panels by their own filter. So a city with neither
     * is invisible to all three.
     *
     * The floor here is 100, not 250, deliberately: those callers may lower
     * their threshold, and a margin costs a few kilobytes where getting it
     * wrong would silently empty a panel.
     *
     * Anything dropped is counted rather than hidden, because a number that
     * quietly stops matching Shopify is how this dashboard loses trust.
     */
    const CARRIES_NOTHING = 100;

    /**
     * The head of the list is kept whatever it contains.
     *
     * Without this the claim above is very nearly true instead of true. The
     * table shows the top twelve by revenue, and on a range where fewer than
     * twelve cities sold anything the rest of those rows are zero-revenue
     * cities from the tail — which the filter would drop, so the table would
     * show different rows than it does today. They are all zeros either way,
     * but "nearly lossless" is not a thing worth shipping when the fix is one
     * comparison. Twenty-four, not twelve, so the screen can show more rows
     * later without this quietly becoming wrong again.
     */
    const TABLE_ROWS = 24;
    const cities = allCities.filter(
      // Sorted by revenue already, so index is rank.
      (city, rank) => rank < TABLE_ROWS || city.sessions >= CARRIES_NOTHING || city.orders > 0,
    );

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        cities,
        // States are at most a few dozen, so they go in whole.
        states: summariseGeo(rows, "state"),
        omittedCities: allCities.length - cities.length,
        available: rows.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
