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
import { scheduleRefresh, FRESHNESS_JOB } from "@/lib/sync/ensure-fresh";
import { syncHealth } from "@/lib/sync/coordination";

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

    // Phase timings, surfaced as Server-Timing so the browser's network panel
    // attributes a slow load to the phase that caused it. Diagnosing this by
    // reading the code produced a confident wrong answer; a number per phase
    // does not.
    const timings: string[] = [];
    const timed = async <T,>(name: string, work: () => Promise<T>): Promise<T> => {
      const began = performance.now();
      try {
        return await work();
      } finally {
        timings.push(`${name};dur=${Math.round(performance.now() - began)}`);
      }
    };

    // Hobby allows two daily crons, which cannot keep a sales dashboard current,
    // so a read that finds the data behind triggers a sync. It no longer waits
    // for one, or even decides whether to run one, before answering: that costs
    // two sequential round trips and up to three seconds, and the first load of
    // every working day took the slow branch because the cron last ran at 01:30.
    //
    // Scheduled instead, to run once this response has been sent. The client
    // learns the new figures have landed from the poll it is already making.
    scheduleRefresh();

    const [daily, status, health] = await Promise.all([
      timed("daily", () => getDaily(days)),
      timed("status", () => getSourceStatus()),
      timed("health", () => syncHealth().catch(() => [])),
    ]);

    // Tell the browser how old the data is. Showing yesterday's numbers as if
    // they were today's is worse than showing them with a date attached.
    const state = health.find((entry) => entry.job === FRESHNESS_JOB) ?? null;

    // Timestamps only. The stored error is raw text from whichever upstream
    // failed and can carry a connection string or a token inside a URL, so it
    // stays on the server; the browser only needs to know how old the data is.
    const freshness = state
      ? {
          job: state.job,
          lastSuccessAt: state.lastSuccessAt,
          minutesSinceSuccess: state.minutesSinceSuccess,
          stale: state.consecutiveFailures > 0,
        }
      : null;

    return NextResponse.json(
      {
        ok: true,
        generatedAt: new Date().toISOString(),
        daily: daily.value,
        sourceStatus: status.value,
        servedFrom: daily.from,
        freshness,
        availableRange: daily.value.length
          ? { from: daily.value[0].date, to: daily.value.at(-1)!.date }
          : undefined,
      },
      {
        headers: {
          // Private: this is per-user authorised data and must never land in a shared CDN cache.
          "Cache-Control": "private, max-age=60, stale-while-revalidate=300",
          // Durations only — no identifiers, no upstream error text.
          "Server-Timing": timings.join(", "),
        },
      },
    );
  } catch (error) {
    return failure(error);
  }
}
