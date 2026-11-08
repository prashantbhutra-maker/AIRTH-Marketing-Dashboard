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
const MIN_DAYS = 7;
/**
 * A sanity bound on a hand-typed `days`, not a product limit.
 *
 * The real ceiling is the stored extent, computed per request below, so All
 * Time can never be cut short by a constant somebody chose. This exists only
 * so `?days=99999999` cannot ask the database for a million rows. Ten years is
 * far beyond any history AIRTH will have for a long time, and if it is ever
 * reached `historyTruncated` says so rather than the screen pretending.
 */
const ABSOLUTE_MAX_DAYS = 3650;

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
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

    const requested = Number(request.nextUrl.searchParams.get("days") || DEFAULT_DAYS);

    /*
     * The ceiling is what exists, not a number from 2026.
     *
     * It used to be a flat 1,095 days. Stored history was 815 when that was
     * written, so nothing was cut; it is 829 now and the rebuild takes it back
     * to November 2023, which is already past 1,100 — so All Time would have
     * started silently truncating, and the screen would have asked for the
     * full extent, been handed three years, and shown "loading more history"
     * forever for history that was never coming.
     *
     * Read first rather than alongside, which serialises one aggregate over
     * `daily_rollup`'s primary key. That measured 18ms against production, so
     * the cost of never being wrong about this is a fiftieth of a second.
     */
    const storedRange = await timed("extent", () => getDailyExtent());
    const storedDays = storedRange
      ? Math.round(
          (Date.parse(`${storedRange.to}T00:00:00Z`) - Date.parse(`${storedRange.from}T00:00:00Z`))
          / 86_400_000,
        ) + 1
      : null;
    const ceiling = Math.min(ABSOLUTE_MAX_DAYS, Math.max(MIN_DAYS, storedDays ?? DEFAULT_DAYS));
    const days = Math.min(
      ceiling,
      Math.max(MIN_DAYS, Number.isFinite(requested) ? requested : DEFAULT_DAYS),
    );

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
         * `days` is now bounded by the stored extent, so this can only be true
         * if history ever exceeds ABSOLUTE_MAX_DAYS — ten years. Kept rather
         * than removed: a flag that reads false because the condition cannot
         * arise is cheap, and the alternative is the screen having to know this
         * route's limits to tell a clamp from a slow response.
         */
        historyTruncated: Boolean(
          storedDays
          && storedDays > ceiling
          && daily.value.length
          && storedRange
          && storedRange.from < daily.value[0].date,
        ),
        storedDaysAvailable: storedDays ?? undefined,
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
