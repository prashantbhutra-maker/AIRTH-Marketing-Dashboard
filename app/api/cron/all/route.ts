/**
 * One scheduled job that syncs everything.
 *
 * Vercel's Hobby plan allows two cron jobs. Rather than picking two of five
 * connectors and leaving the rest stale, this runs them all in sequence over a
 * short window — which fits comfortably inside the function limit and means a
 * scheduled run leaves nothing behind.
 *
 * Every connector is settled independently. One platform being down must not
 * stop the others from updating, and the response says exactly which failed so
 * the Data health screen can show it.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireCron } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { syncCommerce } from "@/lib/sync/commerce";
import { syncAnalytics } from "@/lib/sync/analytics";
import { syncAds } from "@/lib/sync/ads";
import { syncRealtime } from "@/lib/sync/analytics";
import { claimSync, releaseSync } from "@/lib/sync/coordination";
import { FRESHNESS_JOB } from "@/lib/sync/ensure-fresh";
import { shiftDays, today } from "@/lib/metrics/range";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Trailing window. Short enough to finish inside the limit, wide enough for restatement. */
const DEFAULT_DAYS = 3;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  const requested = Number(request.nextUrl.searchParams.get("days") || DEFAULT_DAYS);
  const days = Math.min(30, Math.max(1, Number.isFinite(requested) ? requested : DEFAULT_DAYS));
  const endDate = today();
  const startDate = shiftDays(endDate, -(days - 1));

  // Claim so a scheduled run and a dashboard-triggered refresh cannot overlap.
  // Zero minutes: a cron firing is always allowed to proceed.
  await claimSync(FRESHNESS_JOB, 0);

  const outcome: Record<string, string> = {};
  let anyFailed = false;

  // Recorded per connector, exactly as the individual cron routes do.
  //
  // Without this the one job that does nearly all the work was invisible: the
  // Data health screen read from sync_runs, this route never wrote to it, and
  // every connector it syncs appeared to have last succeeded whenever someone
  // last triggered it by hand. A sync you cannot see is one you cannot trust,
  // and it cost a diagnosis to notice.
  const step = async (name: string, work: () => Promise<{ rowsWritten?: number } | unknown>) => {
    try {
      await recordSync(name, async () => {
        const result = (await work()) as { rowsWritten?: number } | undefined;
        return { result, rowsWritten: Number(result?.rowsWritten) || 0 };
      });
      outcome[name] = "ok";
    } catch (error) {
      anyFailed = true;
      outcome[name] = error instanceof Error ? error.message.slice(0, 200) : "failed";
      console.error(`[cron:all] ${name}:`, error);
    }
  };

  // Commerce first — ad attribution reads the orders it writes.
  await step("commerce", () => syncCommerce(startDate, endDate));
  await Promise.all([
    step("analytics", () => syncAnalytics(startDate, endDate)),
    step("ads", () => syncAds(startDate, endDate)),
  ]);
  await step("realtime", () => syncRealtime());

  // Commerce is the one that must work; the rest are enrichment. Recording
  // success on a partial run keeps the dashboard from re-syncing every visit
  // just because one optional platform is down.
  await releaseSync(FRESHNESS_JOB, outcome.commerce === "ok", outcome.commerce);

  return NextResponse.json({
    ok: !anyFailed,
    range: { startDate, endDate },
    outcome,
  });
}
