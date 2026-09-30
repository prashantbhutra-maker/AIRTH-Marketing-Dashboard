/**
 * Checkout funnel for a date range — one row per day, plus the conversion
 * between stages.
 *
 * Reads `checkout_events` directly rather than the realtime snapshot. The
 * snapshot only ever holds the last thirty minutes and today's running total,
 * so it cannot answer "what happened on the 12th" — which is the whole point
 * of this route.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { resolveRange } from "@/lib/metrics/range";
import { checkoutFunnel } from "@/lib/sources/postgres";
import { fillFunnelDays, summariseFunnel, summariseFunnelByDay } from "@/lib/metrics/checkout-funnel";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const { rows, coverage } = await checkoutFunnel(start, end);

    // Gaps are filled only inside the window the webhook has actually covered.
    // Padding the whole requested range with zeroes would invent quiet days for
    // a period when nothing was listening, which reads as lost business rather
    // than absent instrumentation.
    const from = coverage && coverage.first > start ? coverage.first : start;
    const to = coverage && coverage.last < end ? coverage.last : end;
    const days = coverage ? fillFunnelDays(rows, from, to) : rows;

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        coverage,
        available: rows.length > 0,
        totals: summariseFunnel(days),
        days: summariseFunnelByDay(days),
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
