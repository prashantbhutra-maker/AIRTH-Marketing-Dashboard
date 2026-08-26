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
    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        cities: summariseGeo(rows, "city"),
        states: summariseGeo(rows, "state"),
        available: rows.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
