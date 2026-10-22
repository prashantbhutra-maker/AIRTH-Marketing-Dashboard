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
import { festivalAlignedDate, festivalLabel, festivalYearKnown } from "@/lib/metrics/festivals";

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
  /**
   * How the prior period was located.
   *
   * "calendar" is the same dates a year earlier. "festival" realigns to the
   * matching festival, because Diwali moved from 20 October 2025 to 8 November
   * 2026 and a date-aligned comparison sets an ordinary Wednesday against the
   * biggest shopping day of the previous year.
   */
  alignment: "calendar" | "festival";
  /** The festival aligned to, and how far the window moved to reach it. */
  festival: { name: string; shiftDays: number } | null;
  /** Festivals sitting inside the prior window, named so a reader can see them. */
  priorFestivals: string[];
  /** Festivals sitting inside the selected window. */
  currentFestivals: string[];
};

export type YearOnYear = {
  current: { start: string; end: string; totals: PeriodTotals; coverage: number };
  years: YearComparison[];
};

/** Below this share of the period, a year is reported as incomparable. */
const MIN_COVERAGE = 0.8;

function shiftDaysIso(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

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
/** Festivals touching any day of a window, strongest first. */
function festivalsIn(start: string, end: string): string[] {
  const seen = new Set<string>();
  const [y, m, d] = start.split("-").map(Number);
  for (let i = 0; i < daysBetween(start, end); i++) {
    const iso = new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10);
    const label = festivalLabel(iso);
    if (label) seen.add(label.replace(/ (in \d+d|\+\d+d)$/, ""));
  }
  return [...seen];
}

export function yearOnYear(
  rows: Day[],
  start: string,
  end: string,
  yearsBack: number[] = [1, 2],
  align: "calendar" | "festival" = "festival",
): YearOnYear {
  const length = daysBetween(start, end);
  const current = totalsFor(rows, start, end);
  const currentWeekday = weekdayOf(start);

  const years = yearsBack
    .filter((back) => back > 0)
    .sort((a, b) => a - b)
    .map((back) => {
      // Festival alignment first, when asked for and when both years are
      // listed. It shifts the whole window by the same number of days so the
      // period keeps its length and its position relative to the festival.
      const aligned = align === "festival" ? festivalAlignedDate(start, back) : null;
      const usable = aligned && festivalYearKnown(shiftYears(start, back));
      const priorStart = usable ? aligned!.date : shiftYears(start, back);
      const priorEnd = usable
        ? shiftDaysIso(priorStart, daysBetween(start, end) - 1)
        : shiftYears(end, back);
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
        alignment: usable ? ("festival" as const) : ("calendar" as const),
        festival: usable ? { name: aligned!.festival, shiftDays: aligned!.shiftDays } : null,
        priorFestivals: festivalsIn(priorStart, priorEnd),
        currentFestivals: festivalsIn(start, end),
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
