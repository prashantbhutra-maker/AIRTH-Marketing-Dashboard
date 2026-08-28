/** Source and medium performance, including the unattributed bucket. */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getTraffic } from "@/lib/sources";
import { compareTraffic, summariseTraffic } from "@/lib/metrics/traffic";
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

    const [rows, priorRows] = await Promise.all([
      getTraffic(start, end),
      getTraffic(priorStart, priorEnd),
    ]);

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        priorRange: { start: priorStart, end: priorEnd },
        channels: summariseTraffic(rows),
        shifts: compareTraffic(rows, priorRows),
        available: rows.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
