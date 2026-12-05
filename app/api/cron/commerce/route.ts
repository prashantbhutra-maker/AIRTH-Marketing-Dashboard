/** Scheduled sync: Shopify orders. Shiprocket has its own route. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { syncCommerce } from "@/lib/sync/commerce";
import { syncWindow } from "@/lib/sync/window";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { startDate, endDate } = syncWindow(request.nextUrl.searchParams);

  try {
    let busy = false;
    const result = await recordSync("commerce", async () => {
      const outcome = await syncCommerce(startDate, endDate);
      busy = Boolean(outcome.skipped);
      return { result: outcome, rowsWritten: outcome.rowsWritten, skipped: busy };
    });

    // Another writer held the lease, so nothing was fetched. Said plainly: a
    // 200 here would report a sync that never happened.
    if (busy) {
      return NextResponse.json(
        {
          ok: false, skipped: true, range: { startDate, endDate },
          error: "Another commerce sync is already running. Nothing was written; try again shortly.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true, range: { startDate, endDate }, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
