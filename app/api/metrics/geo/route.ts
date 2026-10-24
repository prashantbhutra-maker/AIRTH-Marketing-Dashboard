/**
 * City and state conversion. Answers "which cities are working for us".
 *
 * Sessions come from GA4, orders and revenue from official commerce data. A city
 * with high revenue but low CVR is a traffic-quality problem; high CVR but low
 * sessions is a scaling opportunity. The UI ranks on both.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getGeoByPlace } from "@/lib/sources";
import { resolveRange } from "@/lib/metrics/range";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    // Grouped in SQL, in one round trip for both rollups. This used to read
    // one row per date per place and group them here, which for a year meant
    // ~150,000 rows crossing the wire to produce 911 — a 1.3s response and
    // 193KB of JSON, nearly all of it spent on rows about to be summed away.
    const { cities: allCities, states } = await getGeoByPlace(start, end);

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
        /*
         * Not "at most a few dozen", which is what this comment used to claim.
         *
         * There are 1,072 over a year: geo_daily has no country column — the
         * GA4 sync collapses country away — so every world region GA4 names
         * lands in `state` beside the Indian ones. India has 36 states and
         * union territories; the rest is traffic from everywhere else.
         *
         * They still go in whole, because the screen's state table reads the
         * top ten by revenue and nothing else reads the list, so a trim would
         * save bytes without changing anything a reader sees. Left as is and
         * written down, because the number being two orders of magnitude off
         * the comment is worth someone knowing. Filtering to India needs the
         * country kept at sync time, which is a data-model change and not
         * this task's.
         */
        states,
        omittedCities: allCities.length - cities.length,
        available: allCities.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
