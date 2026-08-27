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

  const step = async (name: string, work: () => Promise<unknown>) => {
    try {
      await work();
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
