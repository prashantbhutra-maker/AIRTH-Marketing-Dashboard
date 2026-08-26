/**
 * Date-range parsing shared by every metrics route.
 *
 * All ranges are inclusive of both endpoints and expressed as calendar dates in
 * Asia/Kolkata, matching how the connectors bucket their data. Getting this
 * wrong by one timezone shifts a whole day of revenue onto the wrong date, so it
 * lives in one place rather than being re-derived per route.
 */

import type { DateRange } from "@/lib/dashboard/types";

export const REPORTING_TIME_ZONE = "Asia/Kolkata";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in the reporting timezone, not the server's. */
export function today(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORTING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function shiftDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function daysBetween(start: string, end: string): number {
  const a = Date.parse(`${start}T00:00:00Z`);
  const b = Date.parse(`${end}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000) + 1;
}

/**
 * Reads `start`/`end` from a query string, falling back to `days`, then to the
 * last 30 days. Malformed dates fall back rather than erroring — a bad bookmark
 * should show a sensible range, not a 400.
 */
export function resolveRange(params: URLSearchParams): DateRange {
  const start = params.get("start");
  const end = params.get("end");

  if (start && end && ISO_DATE.test(start) && ISO_DATE.test(end) && start <= end) {
    return { start, end };
  }

  const requested = Number(params.get("days") || 30);
  const days = Math.min(730, Math.max(1, Number.isFinite(requested) ? requested : 30));
  const last = today();
  return { start: shiftDays(last, -(days - 1)), end: last };
}

/** The equally-sized window immediately before a range, for period-over-period. */
export function previousRange(range: DateRange): DateRange {
  const span = daysBetween(range.start, range.end);
  const end = shiftDays(range.start, -1);
  return { start: shiftDays(end, -(span - 1)), end };
}
