/**
 * How far back each sync reaches.
 *
 * Not just "yesterday": all five platforms restate recent data. Meta reattributes
 * conversions for days after the click, Shiprocket flips orders to RTO or
 * cancelled well after they were placed, and GA4 keeps processing for up to
 * 48 hours. Re-fetching a trailing window is what keeps last week's numbers
 * from being permanently wrong.
 */

import { shiftDays, today } from "@/lib/metrics/range";

/**
 * Default trailing window.
 *
 * Seven days covers the bulk of late attribution and restatement while leaving a
 * sync comfortably inside the 60-second function limit on Vercel's Hobby plan.
 * Pass ?days= for a wider backfill when running one by hand.
 */
export const DEFAULT_LOOKBACK_DAYS = 7;

/** A backfill is capped so one request cannot exceed the function time limit. */
export const MAX_LOOKBACK_DAYS = 365;

export function syncWindow(params: URLSearchParams): { startDate: string; endDate: string; days: number } {
  const requested = Number(params.get("days") || DEFAULT_LOOKBACK_DAYS);
  const days = Math.min(
    MAX_LOOKBACK_DAYS,
    Math.max(1, Number.isFinite(requested) ? requested : DEFAULT_LOOKBACK_DAYS),
  );
  const endDate = today();
  return { startDate: shiftDays(endDate, -(days - 1)), endDate, days };
}
