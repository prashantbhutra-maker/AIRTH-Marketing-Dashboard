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
     * revenue, and the two ranking panels, which both ignored anything under
     * 250 sessions. A city with no orders has no revenue and so sorts below
     * every city that has any, and a city under the session floor was excluded
     * from both panels by their own filter. So a city with neither is
     * invisible to all three.
     *
     * The ranking panels are gone under T-22 — they divided delivery
     * addresses by visitor locations — so today only the table and the
     * visitor list read this. The floor stays where it is: it is what keeps
     * the payload at a few kilobytes instead of 297.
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

    /*
     * The head is kept by BOTH orderings, because there are now two lists.
     *
     * allCities arrives sorted by revenue, so for the delivery table the index
     * is the rank. The visitor list ranks by sessions instead, and a city with
     * a handful of sessions and no revenue sorts last by revenue — so on a
     * thin range, where fewer than TABLE_ROWS cities clear the session floor,
     * a city belonging in the visitor top twelve would have been dropped.
     * Keeping the head of each ordering closes that without lowering the
     * floor, which is what keeps the payload at a few kilobytes.
     */
    const headBySessions = new Set(
      [...allCities].sort((a, b) => b.sessions - a.sessions).slice(0, TABLE_ROWS),
    );
    const cities = allCities.filter(
      (city, rank) =>
        rank < TABLE_ROWS ||
        headBySessions.has(city) ||
        city.sessions >= CARRIES_NOTHING ||
        city.orders > 0,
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
