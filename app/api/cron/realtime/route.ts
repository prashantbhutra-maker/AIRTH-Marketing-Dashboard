/**
 * Scheduled sync: the live snapshot.
 *
 * Runs frequently and writes one row. The dashboard's 10-second poll reads that
 * row rather than calling GA4, so browser polling costs a database read and
 * nothing upstream.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { syncRealtime } from "@/lib/sync/analytics";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  try {
    // Not wrapped in recordSync: this runs every minute, and logging every run
    // would grow sync_runs faster than every other connector combined.
    const result = await syncRealtime();
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
