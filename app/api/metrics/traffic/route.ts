/** Source and medium performance, including the unattributed bucket. */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getTraffic } from "@/lib/sources";
import { summariseTraffic } from "@/lib/metrics/traffic";
import { resolveRange } from "@/lib/metrics/range";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const rows = await getTraffic(start, end);
    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        channels: summariseTraffic(rows),
        available: rows.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
