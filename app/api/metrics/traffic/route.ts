/** Source and medium performance, including the unattributed bucket. */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getTraffic } from "@/lib/sources";
import { channelTrend, compareTraffic, dailyByChannel, summariseTraffic } from "@/lib/metrics/traffic";
import { resolveRange, shiftDays, daysBetween } from "@/lib/metrics/range";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);

    // The immediately preceding window of equal length, so "which channel
    // dropped" has something to be measured against.
    const span = daysBetween(start, end);
    const priorEnd = shiftDays(start, -1);
    const priorStart = shiftDays(priorEnd, -(span - 1));

    /**
     * One query for both windows, not two.
     *
     * The comparison window ends the day before this one starts, so the two
     * are contiguous and a single scan covers them. Fetched separately they
     * were two grouped scans over the same table — measured at about 260ms of
     * server time between them, which was the largest piece of this endpoint
     * after the round trip itself.
     *
     * Split by date afterwards rather than in SQL: the boundary is one string
     * comparison per row, and keeping it here means the two halves cannot end
     * up defined differently from each other.
     */
    const all = await getTraffic(priorStart, end);
    const rows = all.filter((row) => row.date >= start);
    const priorRows = all.filter((row) => row.date < start);

    const byDay = dailyByChannel(rows);

    /**
     * Channels that cannot change anything on screen are not sent.
     *
     * A year produces 756 source/medium pairs and 614 of them have no revenue
     * at all — 70KB of an 88KB array, for a table that shows twelve rows.
     *
     * The cut is lossless rather than a top-N, which would not have been. Two
     * things read this list: the table, which takes the top twelve by revenue,
     * and unattributedShare(), which divides the unattributed revenue by the
     * total revenue across every row — in the Traffic panel and again in the
     * insight engine. A top-N would have changed that percentage, which is a
     * data-quality figure on screen.
     *
     * Dropping only rows at zero revenue cannot: zero adds nothing to either
     * sum, and a zero-revenue row sorts below every row that has any, so it
     * cannot reach the top twelve. Verified against the live response for 90
     * days and a year — identical percentage, identical first twelve.
     */
    const allChannels = summariseTraffic(rows);
    /**
     * The head is kept whatever it contains.
     *
     * On a range where fewer than this many channels sold anything, the rest
     * of the table's rows are zero-revenue channels from the tail, and the
     * filter alone would drop rows the table is showing. Twenty-four, not
     * twelve, so the table can grow without this quietly becoming wrong.
     */
    const TABLE_ROWS = 24;
    const channels = allChannels.filter(
      // Sorted by revenue already, so index is rank.
      (channel, rank) => rank < TABLE_ROWS || channel.revenue > 0,
    );

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        priorRange: { start: priorStart, end: priorEnd },
        channels,
        // Counted rather than hidden, the same as the geography endpoint does.
        omittedChannels: allChannels.length - channels.length,
        // Not trimmed. Only 7 of 297 shifts carry a zero delta over a year,
        // 0.9KB of 45KB, and SessionShift sums the delta across all of them —
        // so the saving is nothing and the risk is a changed total.
        shifts: compareTraffic(rows, priorRows),
        days: byDay.days,
        // Named apart from `channels`, which is the source/medium summary.
        channelNames: byDay.channels,
        trend: channelTrend(rows),
        available: rows.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
