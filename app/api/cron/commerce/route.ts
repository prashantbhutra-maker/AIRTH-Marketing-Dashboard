/** Scheduled sync: Shiprocket and Shopify orders. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { syncCommerce } from "@/lib/sync/commerce";
import { syncWindow } from "@/lib/sync/window";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { startDate, endDate } = syncWindow(request.nextUrl.searchParams);

  try {
    const result = await recordSync("commerce", async () => {
      const outcome = await syncCommerce(startDate, endDate);
      return { result: outcome, rowsWritten: outcome.rowsWritten };
    });
    return NextResponse.json({ ok: true, range: { startDate, endDate }, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
