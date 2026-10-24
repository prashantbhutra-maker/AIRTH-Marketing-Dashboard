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

    /*
     * The whole channel list is sent, deliberately.
     *
     * An earlier version of this dropped every channel at zero revenue — 614
     * of 756 over a year — on the grounds that the table shows twelve rows
     * sorted by revenue, so a zero-revenue row is already invisible. The
     * arithmetic was right and the conclusion was wrong.
     *
     * Those rows are google/organic with 60,502 sessions, (direct)/(none) with
     * 49,819, and named creatives like ig/Sai_Video with 8,734. They read as
     * zero revenue because attribution is last-click UTM and organic and
     * direct orders carry no UTM, so their revenue sits in the unattributed
     * bucket. The sessions are real, and "which traffic does not convert" is
     * one of the questions this endpoint exists to answer.
     *
     * The saving was 6.4KB gzipped out of a 27.9KB response. The payload
     * analysis that motivated it measured JSON.stringify().length and so
     * overstated every figure by about ten times.
     *
     * The row reduction that mattered is in the query, not here: grouping to
     * the three dimensions anything reads takes 70,080 rows down to 5,840
     * without dropping a single channel.
     */

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        priorRange: { start: priorStart, end: priorEnd },
        channels: summariseTraffic(rows),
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
