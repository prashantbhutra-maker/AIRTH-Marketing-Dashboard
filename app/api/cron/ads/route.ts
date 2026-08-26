/** Scheduled sync: Meta and Google Ads spend, reconciled to verified commerce. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { syncAds } from "@/lib/sync/ads";
import { syncWindow } from "@/lib/sync/window";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { startDate, endDate } = syncWindow(request.nextUrl.searchParams);

  try {
    const result = await recordSync("ads", async () => {
      const outcome = await syncAds(startDate, endDate);
      return { result: outcome, rowsWritten: outcome.rowsWritten };
    });
    return NextResponse.json({ ok: true, range: { startDate, endDate }, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
