/**
 * Campaign and ad performance. Answers "which ads are working" and
 * "where are we losing money".
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getCampaigns } from "@/lib/sources";
import { summariseCampaigns } from "@/lib/metrics/campaigns";
import { resolveRange } from "@/lib/metrics/range";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const platform = request.nextUrl.searchParams.get("platform");
    const rows = await getCampaigns(start, end);
    const filtered =
      platform === "meta" || platform === "google"
        ? rows.filter((row) => row.platform === platform)
        : rows;

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        campaigns: summariseCampaigns(filtered),
        available: rows.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
