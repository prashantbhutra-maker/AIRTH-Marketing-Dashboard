/**
 * Seasonal baselines.
 *
 * An air purifier in November is not the same product as an air purifier in
 * August. One week of orders from this store, same week of the year:
 *
 *     Aug 2025      22 orders    ₹55,116
 *     Nov 2025     269 orders    ₹9,22,285
 *
 * A trailing baseline cannot survive that. Entering the pollution season every
 * day reads as a spike, the tracker fires continuously, and the one question
 * worth asking — did we do something right, or did the air just get worse? —
 * becomes unanswerable precisely when it matters most.
 *
 * So the expectation is multiplicative: level × season × weekday.
 *
 *   level    what the business is doing right now (trailing 28-day median)
 *   season   what this time of year did last year, rescaled by year-on-year
 *            growth, so a bigger business is not perpetually "spiking"
 *   weekday  the normal weekly shape, measured recently
 *
 * The point is not a better number. It is that the gap splits in two: the part
 * the calendar predicts, and the part that is actually yours.
 */

import { addDays } from "@/lib/dashboard/range";
import type { Day } from "@/lib/dashboard/types";

/** Days either side of the anchor date used to measure the seasonal level. */
const SEASON_RADIUS = 10;
/** Trailing days defining the current business level. */
const LEVEL_DAYS = 28;
/**
 * Trailing days used to estimate year-on-year growth.
 *
 * Deliberately longer than the level window. Growth measured over 28 days is
 * measured over whatever month happens to be ending: in August 2026 that gave
 * 2.43x, off a quiet base of ₹11k a day, which extrapolated to ₹1.81Cr for
 * November against last year's ₹67L. A genuinely strong November would then
 * have registered as a slump every day. Ninety days spans a season boundary and
 * gives 1.29x for the same date.
 */
const GROWTH_DAYS = 90;
/** Trailing days used to measure the weekly shape. */
const WEEKDAY_DAYS = 56;
/** Fewest observations in a window before its median is trustworthy. */
const MIN_OBSERVATIONS = 8;
/** Year-on-year growth is clamped: beyond this it is a data problem, not growth. */
const MIN_GROWTH = 0.2;
const MAX_GROWTH = 5;

export type SeasonalBaseline = {
  /** What the day was expected to bring, season and weekday included. */
  expected: number;
  /** The current business level, before any seasonal adjustment. */
  level: number;
  /**
   * How much the time of year lifts the day above the current run rate.
   * 1.0 is an ordinary time of year; 1.6 means the calendar predicts +60%.
   */
  seasonFactor: number;
  /** Multiplicative weekday effect, relative to an average day. */
  weekdayFactor: number;
  /** This year's trading versus the same 90 days last year. */
  growth: number;
  /**
   * Spread of the comparable period last year, relative to its own median.
   *
   * Carried out so the caller can size "unusual" against the season being
   * predicted rather than against the season it is standing in. A November
   * expectation judged by August's variance makes every ordinary day extreme.
   */
  dispersion: number;
  /** Prior-year days backing the seasonal estimate. */
  observations: number;
};

export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Median absolute deviation, scaled to be comparable with a standard deviation. */
export function robustScale(values: number[]): number {
  if (values.length < 2) return 0;
  const centre = median(values);
  return 1.4826 * median(values.map((value) => Math.abs(value - centre)));
}

export const revenueByDate = (rows: Day[]): Map<string, number> =>
  new Map(rows.map((row) => [row.date, Number(row.revenue) || 0]));

const weekdayOf = (isoDate: string): number => {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

/** Same calendar date, `years` earlier. 29 February falls back to the 28th. */
export function shiftYears(isoDate: string, years: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const target = y - years;
  const lastOfMonth = new Date(Date.UTC(target, m, 0)).getUTCDate();
  const day = Math.min(d, lastOfMonth);
  return `${target}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Revenue for every day within `radius` of `centre` that the data actually has. */
function windowValues(byDate: Map<string, number>, centre: string, radius: number): number[] {
  const values: number[] = [];
  for (let offset = -radius; offset <= radius; offset++) {
    const value = byDate.get(addDays(centre, offset));
    if (value !== undefined) values.push(value);
  }
  return values;
}

/** Revenue for the `days` days ending the day before `end`. */
function trailingValues(byDate: Map<string, number>, end: string, days: number): number[] {
  const values: number[] = [];
  for (let offset = 1; offset <= days; offset++) {
    const value = byDate.get(addDays(end, -offset));
    if (value !== undefined) values.push(value);
  }
  return values;
}

/**
 * How much a given weekday normally differs from an average day.
 *
 * Measured recently rather than from last year: the weekly shape follows how
 * people shop now, and unlike the seasonal term it is not the thing being
 * tested, so a short window is the right trade.
 */
function weekdayFactorFor(byDate: Map<string, number>, date: string, weekday: number): number {
  // Each day is divided by its own local level before the weekly shape is read
  // off. Without that step the measurement is taken over a window whose level
  // is climbing — entering the season, the trend swamps the weekly signal and
  // a Sunday worth 1.25x reads as 0.97, which then drags the whole expectation
  // down and flags the first days of the season as spikes.
  const ratios: Array<[number, number]> = [];
  for (let offset = 1; offset <= WEEKDAY_DAYS; offset++) {
    const key = addDays(date, -offset);
    const value = byDate.get(key);
    if (value === undefined) continue;

    const local = median(windowValues(byDate, key, 3));
    if (local <= 0) continue;
    ratios.push([weekdayOf(key), value / local]);
  }
  if (ratios.length < MIN_OBSERVATIONS) return 1;

  const sameWeekday = ratios.filter(([day]) => day === weekday).map(([, ratio]) => ratio);
  if (sameWeekday.length < 3) return 1;

  // Clamped: a single outlying Sunday should not double the expectation.
  return Math.min(2, Math.max(0.5, median(sameWeekday)));
}

/**
 * The expected revenue for a date, or null when there is no prior-year data to
 * learn a season from — in which case the caller should fall back to a trailing
 * baseline and say so.
 */
export function seasonalBaseline(rows: Day[], date: string): SeasonalBaseline | null {
  const byDate = revenueByDate(rows);

  const level = median(trailingValues(byDate, date, LEVEL_DAYS));
  if (level <= 0) return null;

  // Prefer last year; fall back to two years ago if last year is missing.
  for (const yearsBack of [1, 2]) {
    const anchor = shiftYears(date, yearsBack);
    const season = windowValues(byDate, anchor, SEASON_RADIUS);
    if (season.length < MIN_OBSERVATIONS) continue;

    // The same trailing window a year ago. Comparing this year's level to that
    // one isolates growth: both windows sit at the same point in the season, so
    // whatever separates them is the business changing size, not the calendar.
    const seasonLevel = median(season);
    if (seasonLevel <= 0) continue;

    // Growth compares equally long windows at the same point in the season, so
    // what separates them is the business changing size, not the calendar.
    const priorGrowthWindow = median(trailingValues(byDate, anchor, GROWTH_DAYS));
    const currentGrowthWindow = median(trailingValues(byDate, date, GROWTH_DAYS));
    if (priorGrowthWindow <= 0 || currentGrowthWindow <= 0) continue;

    const growth = Math.min(
      MAX_GROWTH,
      Math.max(MIN_GROWTH, currentGrowthWindow / priorGrowthWindow),
    );
    const weekdayFactor = weekdayFactorFor(byDate, date, weekdayOf(date));

    // Last year's level at this point in the calendar, carried forward by
    // growth. Transferring the level rather than a rate of change matters at
    // the edges of a season: a ratio smooths the boundary away and then flags
    // the first days of November for arriving on schedule.
    const expected = seasonLevel * growth * weekdayFactor;

    return {
      expected,
      level,
      // How much the calendar lifts the day above the current run rate. This is
      // the whole claim: above 1, the season is doing the work.
      seasonFactor: level > 0 ? expected / level : 1,
      weekdayFactor,
      growth,
      dispersion: robustScale(season) / seasonLevel,
      observations: season.length,
    };
  }

  return null;
}
