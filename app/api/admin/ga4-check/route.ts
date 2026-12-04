/**
 * Read-only: GA4's figures for a range against the stored ones, changing neither.
 *
 * GET only. It exists because the GA4 service account can be used nowhere but
 * here. See lib/insights/ga4-check.ts.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { ga4Check } from "@/lib/insights/ga4-check";
import { isValidDate, daysBetween } from "@/lib/dashboard/range";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Enough for any repair range, small enough to finish in one function. */
const MAX_WINDOW_DAYS = 16;

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const start = String(request.nextUrl.searchParams.get("start") ?? "");
    const end = String(request.nextUrl.searchParams.get("end") ?? "");
    if (!isValidDate(start) || !isValidDate(end) || start > end || daysBetween(start, end) > MAX_WINDOW_DAYS) {
      return NextResponse.json(
        { ok: false, error: `start and end must be YYYY-MM-DD, in order, at most ${MAX_WINDOW_DAYS} days apart.` },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { ok: true, readOnly: true, ...(await ga4Check(start, end)) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
