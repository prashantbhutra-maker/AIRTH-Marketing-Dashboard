/** Scheduled sync: GA4 sessions, geography, and traffic sources. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { syncAnalytics } from "@/lib/sync/analytics";
import { syncWindow } from "@/lib/sync/window";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { startDate, endDate } = syncWindow(request.nextUrl.searchParams);

  try {
    const result = await recordSync("analytics", async () => {
      const outcome = await syncAnalytics(startDate, endDate);
      return { result: outcome, rowsWritten: outcome.rowsWritten, skipped: outcome.skipped };
    });
    return NextResponse.json({ ok: true, range: { startDate, endDate }, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
