/**
 * Historical daily series.
 *
 * This is the large payload. It changes at most once per sync, so it is cached
 * hard and revalidated in the background — a page load reads it in milliseconds
 * and only the first request after a sync pays for the read.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getDaily, getSourceStatus, getDailyExtent } from "@/lib/sources";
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

    const [daily, status, health, storedRange] = await Promise.all([
      timed("daily", () => getDaily(days)),
      timed("status", () => getSourceStatus()),
      timed("health", () => syncHealth().catch(() => [])),
      // Two aggregates, alongside the others rather than after them, so the
      // extent costs nothing beyond the round trip it shares.
      timed("extent", () => getDailyExtent()),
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
        /*
         * Three ranges, and they are three different facts.
         *
         * `availableRange` is the window currently loaded — the first and last
         * row of what this response carries. It was the only one reported, and
         * the All Time preset read it as the extent of history: so a 320-day
         * fetch said history began 320 days ago, the widening asked for 327,
         * that fetch said 327, and the screen crawled eight days per round
         * trip. 55 requests and still climbing after eleven seconds.
         *
         * `storedRange` is what the database holds, read independently of
         * `days`, so it does not move when the loaded window grows. That is
         * what a caller asking "how far back can I go" needs.
         *
         * The selected range is the client's own business and is not here.
         */
        availableRange: daily.value.length
          ? { from: daily.value[0].date, to: daily.value.at(-1)!.date }
          : undefined,
        storedRange: storedRange ?? undefined,
        /*
         * The ceiling bit, so "still loading" cannot be mistaken for "this is
         * all there is".
         *
         * `days` is clamped to MAX_DAYS, three years. The stored history is 815
         * days today, so nothing is cut — but at roughly 1,100 days the clamp
         * starts biting, and the screen would then ask for the full extent
         * every time, be handed three years, and show "Loading more history,
         * the figures will fill in" permanently, for history that is never
         * coming.
         *
         * Reported rather than inferred: the client would otherwise have to
         * know this route's limit to tell a clamp from a slow response.
         */
        historyTruncated: Boolean(
          days >= MAX_DAYS
          && storedRange
          && daily.value.length
          && storedRange.from < daily.value[0].date,
        ),
        storedDaysAvailable: storedRange
          ? Math.round(
              (Date.parse(`${storedRange.to}T00:00:00Z`) - Date.parse(`${storedRange.from}T00:00:00Z`))
              / 86_400_000,
            ) + 1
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
