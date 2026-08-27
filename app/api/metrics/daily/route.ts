/**
 * Historical daily series.
 *
 * This is the large payload. It changes at most once per sync, so it is cached
 * hard and revalidated in the background — a page load reads it in milliseconds
 * and only the first request after a sync pays for the read.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getDaily, getSourceStatus } from "@/lib/sources";
import { ensureFresh } from "@/lib/sync/ensure-fresh";

export const dynamic = "force-dynamic";
/** The Apps Script fallback can take ~16s; the default 10s limit is too tight. */
export const maxDuration = 60;

const DEFAULT_DAYS = 400;
const MAX_DAYS = 1095;
const MIN_DAYS = 7;

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const requested = Number(request.nextUrl.searchParams.get("days") || DEFAULT_DAYS);
    const days = Math.min(MAX_DAYS, Math.max(MIN_DAYS, Number.isFinite(requested) ? requested : DEFAULT_DAYS));

    // Hobby allows two daily crons, which cannot keep a sales dashboard current.
    // A read that finds the data behind triggers a short sync and waits briefly;
    // deduplicated and time-boxed, so it costs one slow request rather than many.
    await ensureFresh();

    const [daily, status] = await Promise.all([getDaily(days), getSourceStatus()]);

    return NextResponse.json(
      {
        ok: true,
        generatedAt: new Date().toISOString(),
        daily: daily.value,
        sourceStatus: status.value,
        servedFrom: daily.from,
        availableRange: daily.value.length
          ? { from: daily.value[0].date, to: daily.value.at(-1)!.date }
          : undefined,
      },
      {
        headers: {
          // Private: this is per-user authorised data and must never land in a shared CDN cache.
          "Cache-Control": "private, max-age=60, stale-while-revalidate=300",
        },
      },
    );
  } catch (error) {
    return failure(error);
  }
}
