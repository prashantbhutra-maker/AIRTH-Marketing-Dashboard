/**
 * Read-only reconciliation: Shopify against the store, changing neither.
 *
 * GET only, and deliberately so. Every other admin route here writes; this one
 * is a diagnostic and a POST would invite the assumption that it fixes what it
 * finds. It does not, and the T-10 preview it returns is a statement about
 * what a correction *would* do, never a correction.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import {
  reconcile, compareScreens, channelCoverage, monthlyScreenAudit, channelBreakdown, affectedDates,
} from "@/lib/insights/reconcile";
import { isValidDate, daysBetween } from "@/lib/dashboard/range";

export const dynamic = "force-dynamic";
/** A month of orders plus Shopify's own count; the default ten seconds is too tight. */
export const maxDuration = 60;

/** The same ceiling the backfill uses: beyond this the function is stopped mid-fetch. */
const MAX_WINDOW_DAYS = 32;

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    // The survey mode: one query, no Shopify call, no range limit. It exists so
    // the months worth reconciling can be found without crawling every one of
    // them to discover there was nothing to find.
    if (request.nextUrl.searchParams.get("coverage") === "1") {
      return NextResponse.json(
        { ok: true, readOnly: true, coverage: await channelCoverage() },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }

    // Every month's two screens, from the store alone. No range limit: a survey
    // whose job is to say which months deserve a fetch.
    if (request.nextUrl.searchParams.get("audit") === "1") {
      const detail = request.nextUrl.searchParams.get("detail") === "1";
      return NextResponse.json(
        {
          ok: true, readOnly: true,
          audit: await monthlyScreenAudit(),
          ...(detail ? { dates: await affectedDates() } : {}),
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const start = String(request.nextUrl.searchParams.get("start") ?? "");
    const end = String(request.nextUrl.searchParams.get("end") ?? "");
    if (!isValidDate(start) || !isValidDate(end)) {
      return NextResponse.json({ ok: false, error: "start and end must be YYYY-MM-DD dates." }, { status: 400 });
    }
    if (start > end) {
      return NextResponse.json({ ok: false, error: "start must not be after end." }, { status: 400 });
    }
    const span = daysBetween(start, end);
    if (span > MAX_WINDOW_DAYS) {
      return NextResponse.json(
        { ok: false, error: `That window is ${span} days. Reconcile at most ${MAX_WINDOW_DAYS} at a time.` },
        { status: 400 },
      );
    }

    // `screens` costs one query and no Shopify call, so it rides along: it
    // answers T-21's question (do two screens agree) while the body of the
    // report answers T-06's (does the store match Shopify).
    // The channel-level view of both tables, for telling the failure shapes
    // apart. Costs one more query and no fetch, so it rides along.
    if (request.nextUrl.searchParams.get("breakdown") === "1") {
      return NextResponse.json(
        { ok: true, readOnly: true, breakdown: await channelBreakdown(start, end) },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const [report, screens] = await Promise.all([
      reconcile(start, end),
      compareScreens(start, end),
    ]);
    return NextResponse.json(
      { ok: true, readOnly: true, ...report, screens },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
