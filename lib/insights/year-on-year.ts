/**
 * The same stretch of calendar, in different years.
 *
 * For a business whose demand multiplies in winter, the only honest comparison
 * for November is another November. The dashboard's date bar already does this
 * for the This Month and This Year presets; this does it for any period at
 * all, against as many prior years as exist.
 *
 * Two things this is careful about, both of which quietly produce wrong
 * numbers otherwise:
 *
 * Alignment. Shifting 29 February back a year lands on a date that does not
 * exist, and shifting a whole period by 365 days drifts the weekday by one
 * each year — which matters when Sunday is worth 1.25x a Tuesday. Periods are
 * aligned by calendar date, and the weekday drift is reported rather than
 * silently absorbed.
 *
 * Coverage. A prior year that only partly exists must not be compared as
 * though it were whole: forty days of last November set against a full thirty
 * days of this one reads as a collapse. Each year states how much of it the
 * data actually covers, and a year below the threshold is returned as
 * incomparable rather than as a number.
 */

import type { Day } from "@/lib/dashboard/types";

export type PeriodTotals = {
  revenue: number;
  orders: number;
  sessions: number;
  spend: number;
  /** Days with a row. Not the length of the period. */
  daysWithData: number;
};

export type YearComparison = {
  yearsBack: number;
  start: string;
  end: string;
  totals: PeriodTotals;
  /** Share of the period's calendar days that have a row. */
  coverage: number;
  /** False when too little of the period exists to compare honestly. */
  comparable: boolean;
  /** Change against the selected period, per metric. Null when incomparable. */
  change: Record<keyof Omit<PeriodTotals, "daysWithData">, number | null> | null;
  /**
   * Weekday drift against the selected period.
   *
   * Aligning by calendar date means the same dates fall on different weekdays
   * in different years. Two days of drift moves a weekend in or out of the
   * period, which on this business is worth more than most of what is being
   * measured.
   */
  weekdayDrift: number;
};

export type YearOnYear = {
  current: { start: string; end: string; totals: PeriodTotals; coverage: number };
  years: YearComparison[];
};

/** Below this share of the period, a year is reported as incomparable. */
const MIN_COVERAGE = 0.8;

function weekdayOf(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function daysBetween(start: string, end: string): number {
  const [y1, m1, d1] = start.split("-").map(Number);
  const [y2, m2, d2] = end.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000) + 1;
}

/**
 * The same calendar date, n years earlier.
 *
 * 29 February shifted into a non-leap year rolls forward to 1 March, which
 * would silently move the whole period. Pulled back to 28 February instead.
 */
export function shiftYears(iso: string, back: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const target = new Date(Date.UTC(y - back, m - 1, d));
  if (target.getUTCMonth() !== m - 1) target.setUTCDate(0);
  return target.toISOString().slice(0, 10);
}

function totalsFor(rows: Day[], start: string, end: string): PeriodTotals {
  let revenue = 0, orders = 0, sessions = 0, spend = 0, daysWithData = 0;
  for (const row of rows) {
    if (row.date < start || row.date > end) continue;
    revenue += Number(row.revenue) || 0;
    orders += Number(row.orders) || 0;
    sessions += Number(row.sessions) || 0;
    spend += Number(row.spend) || 0;
    daysWithData++;
  }
  return { revenue, orders, sessions, spend, daysWithData };
}

const change = (now: number, then: number): number | null =>
  then > 0 ? (now - then) / then : null;

/**
 * Compares a period against the same calendar stretch in prior years.
 *
 * `yearsBack` is explicit rather than a count, so a caller can ask for 2024 and
 * 2022 without 2023 — useful when a year was an outlier everyone already knows
 * about and nobody wants it dragging an average.
 */
export function yearOnYear(
  rows: Day[],
  start: string,
  end: string,
  yearsBack: number[] = [1, 2],
): YearOnYear {
  const length = daysBetween(start, end);
  const current = totalsFor(rows, start, end);
  const currentWeekday = weekdayOf(start);

  const years = yearsBack
    .filter((back) => back > 0)
    .sort((a, b) => a - b)
    .map((back) => {
      const priorStart = shiftYears(start, back);
      const priorEnd = shiftYears(end, back);
      const totals = totalsFor(rows, priorStart, priorEnd);
      const priorLength = daysBetween(priorStart, priorEnd);
      const coverage = priorLength > 0 ? totals.daysWithData / priorLength : 0;
      const comparable = coverage >= MIN_COVERAGE && totals.daysWithData > 0;

      // Positive drift means the prior period starts later in the week.
      const drift = (weekdayOf(priorStart) - currentWeekday + 7) % 7;

      return {
        yearsBack: back,
        start: priorStart,
        end: priorEnd,
        totals,
        coverage,
        comparable,
        weekdayDrift: drift > 3 ? drift - 7 : drift,
        change: comparable
          ? {
              revenue: change(current.revenue, totals.revenue),
              orders: change(current.orders, totals.orders),
              sessions: change(current.sessions, totals.sessions),
              spend: change(current.spend, totals.spend),
            }
          : null,
      };
    });

  return {
    current: {
      start, end, totals: current,
      coverage: length > 0 ? current.daysWithData / length : 0,
    },
    years,
  };
}

/**
 * Compound annual growth across the years that are comparable.
 *
 * Returns null on fewer than two comparable points, or when the earliest is
 * zero. A growth rate from one observation is not a rate, and this is the
 * number most likely to be quoted out of context, so it refuses rather than
 * obliges.
 */
export function annualGrowth(result: YearOnYear): number | null {
  const usable = result.years.filter((year) => year.comparable && year.totals.revenue > 0);
  if (!usable.length) return null;
  const oldest = usable[usable.length - 1];
  const span = oldest.yearsBack;
  if (span < 1 || oldest.totals.revenue <= 0) return null;
  return Math.pow(result.current.totals.revenue / oldest.totals.revenue, 1 / span) - 1;
}
