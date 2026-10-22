/** Scheduled sync: the news crawler. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { syncNews } from "@/lib/sync/news";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  try {
    const result = await recordSync("news", async () => {
      const outcome = await syncNews();
      return { result: outcome, rowsWritten: outcome.rowsWritten };
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
