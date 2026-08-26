/**
 * DEPRECATED — kept only so anything still pointing here keeps working.
 *
 * This is the endpoint that caused the original performance problem: it returned
 * two years of daily history plus live counters in one response, and the browser
 * polled it every ten seconds. Use the split endpoints instead:
 *
 *   /api/metrics/daily?days=400   history, cached, fetched once
 *   /api/metrics/realtime         live counters, ~2KB, polled
 *
 * Remove this route once nothing requests it — check the Vercel logs for hits.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getDaily, getRealtime, getSourceStatus } from "@/lib/sources";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const requested = Number(request.nextUrl.searchParams.get("days") || 400);
    // Capped lower than the old 730: this route exists for compatibility, and
    // serving the payload that caused the problem would defeat the exercise.
    const days = Math.min(730, Math.max(7, Number.isFinite(requested) ? requested : 400));

    const [daily, realtime, status] = await Promise.all([
      getDaily(days),
      getRealtime(),
      getSourceStatus(),
    ]);

    return NextResponse.json(
      {
        ok: true,
        generatedAt: new Date().toISOString(),
        daily: daily.value,
        realtime: realtime.value,
        sourceStatus: status.value,
        deprecated: "Use /api/metrics/daily and /api/metrics/realtime instead.",
        availableRange: daily.value.length
          ? { from: daily.value[0].date, to: daily.value.at(-1)!.date }
          : undefined,
      },
      { headers: { "Cache-Control": "private, max-age=30", "X-Deprecated": "true" } },
    );
  } catch (error) {
    return failure(error);
  }
}
