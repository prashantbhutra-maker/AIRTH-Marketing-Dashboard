/** Scheduled sync: Shiprocket's last fourteen days, on its own. See lib/sync/shiprocket.ts. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { syncShiprocket } from "@/lib/sync/shiprocket";

export const dynamic = "force-dynamic";
/** The most Vercel's Hobby plan allows with Fluid Compute. */
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  try {
    const result = await recordSync("shiprocket", async () => {
      const outcome = await syncShiprocket();
      // 'ok' only ever means a complete fourteen days was published.
      return { result: outcome, rowsWritten: outcome.ordersRead, skipped: outcome.skipped };
    });
    return NextResponse.json({ ok: !result.skipped, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
