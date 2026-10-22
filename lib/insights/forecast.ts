/**
 * What the next two weeks should bring, and how sure that is.
 *
 * This is the same machinery the spike detector already uses, pointed
 * forwards. A spike is a day that beat its expectation; a forecast is that
 * expectation before the day happens. Reusing it is deliberate — a forecast
 * built from a second, different model would disagree with the spike tracker
 * about what "normal" means, and both would be quoted in the same meeting.
 *
 * What this is NOT: a model of the business. It knows the trailing level, the
 * time of year, the day of the week, and how this year compares with last. It
 * knows nothing about a campaign starting on Thursday or a price change, and
 * it will be wrong whenever those happen — which is the point. A forecast is
 * useful because departures from it are informative, not because it is right.
 *
 * Every figure comes with a band, and the band comes from the dispersion of
 * the season being predicted rather than of the season being stood in. A
 * November expectation judged by August's variance would carry a band so
 * narrow that every ordinary day looked extraordinary.
 */

import type { Day } from "@/lib/dashboard/types";
import { seasonalBaseline, median, revenueByDate } from "./seasonality";
import { festivalLabel } from "@/lib/metrics/festivals";

export type ForecastDay = {
  date: string;
  weekday: number;
  /** Festival on or near this day, which is often the reason it is high. */
  festival: string | null;
  /** Central expectation. */
  expected: number;
  /** Band within which most ordinary days of this kind have landed. */
  low: number;
  high: number;
  /** 1.0 is an ordinary time of year; 1.6 means the calendar predicts +60%. */
  seasonFactor: number;
  /** Multiplicative weekday effect. */
  weekdayFactor: number;
  /** This year against the same stretch last year. */
  growth: number;
  /** Prior-year days backing the estimate. Fewer means a wider band. */
  observations: number;
  /**
   * How much of this is the calendar rather than the business.
   *
   * Stated because the two are acted on differently: a predicted rise that is
   * entirely seasonal is not a target anyone hit, and staffing for it is
   * sensible while taking credit for it is not.
   */
  fromSeason: number;
};

export type Forecast = {
  days: ForecastDay[];
  /** Totals over the horizon, with the band carried through. */
  total: { expected: number; low: number; high: number };
  /** The same stretch last year, when it exists, for a like-for-like read. */
  lastYear: number | null;
  /** Null when there is no prior year and no forecast can be made. */
  basis: "seasonal" | "trailing" | "none";
  horizonDays: number;
};

/**
 * Band width, in units of the season's own relative spread.
 *
 * 1.15 is close to a 75% interval for a normal distribution, and daily revenue
 * is not normal — it is right-skewed with occasional festival days. A wider
 * nominal interval would be arithmetically defensible and practically useless:
 * a band from a third to triple the expectation tells nobody anything. This is
 * presented as "most ordinary days", not as a confidence interval, because
 * that is what it honestly is.
 */
const BAND = 1.15;

/** Below this many prior-year days, the band is widened rather than trusted. */
const THIN_OBSERVATIONS = 12;

/**
 * No band is narrower than this, whatever the history says.
 *
 * A perfectly steady prior period produces a dispersion of zero, and the
 * arithmetic then offers tomorrow as a single exact figure. That is never a
 * true statement about a future day — it is a statement about the sample
 * happening to be flat — and a forecast that implies certainty will be
 * believed in a way it has not earned. Ten percent is the floor, so the band
 * always says "about", which is the most any of this can honestly say.
 */
const MIN_SPREAD = 0.1;

function addDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function weekdayOf(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The same calendar date a year earlier, clamped off 29 February. */
function shiftYears(iso: string, back: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const target = new Date(Date.UTC(y - back, m - 1, d));
  // 29 Feb shifted into a non-leap year rolls to 1 March; pull it back.
  if (target.getUTCMonth() !== m - 1) target.setUTCDate(0);
  return target.toISOString().slice(0, 10);
}

/**
 * Projects forward from the last day of data.
 *
 * Anchored to the newest row rather than to the clock: if a sync is a day
 * behind, forecasting from today would silently skip a day and report the
 * horizon as one shorter than asked for.
 */
export function forecast(rows: Day[], horizonDays = 14): Forecast {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const lastKnown = sorted.at(-1)?.date ?? "";
  const empty: Forecast = {
    days: [], total: { expected: 0, low: 0, high: 0 },
    lastYear: null, basis: "none", horizonDays,
  };
  if (!lastKnown) return empty;

  const byDate = revenueByDate(sorted);
  const days: ForecastDay[] = [];
  let basis: Forecast["basis"] = "none";

  for (let step = 1; step <= horizonDays; step++) {
    const date = addDays(lastKnown, step);
    const baseline = seasonalBaseline(sorted, date);

    if (baseline) {
      basis = "seasonal";
      // Thin seasonal support widens the band rather than hiding behind a
      // confident-looking number drawn from eight days.
      const thin = baseline.observations < THIN_OBSERVATIONS;
      const spread = Math.max(MIN_SPREAD, baseline.dispersion * (thin ? 1.6 : 1) * BAND);
      days.push({
        date,
        weekday: weekdayOf(date),
        festival: festivalLabel(date),
        expected: baseline.expected,
        low: Math.max(0, baseline.expected * (1 - spread)),
        high: baseline.expected * (1 + spread),
        seasonFactor: baseline.seasonFactor,
        weekdayFactor: baseline.weekdayFactor,
        growth: baseline.growth,
        observations: baseline.observations,
        fromSeason: baseline.expected - baseline.level * baseline.weekdayFactor,
      });
      continue;
    }

    // No prior year to learn a season from. A trailing median is still worth
    // showing — it is what "normal" means when there is no calendar to consult
    // — but the basis is reported so nobody reads it as a seasonal forecast.
    const trailing: number[] = [];
    for (let back = 1; back <= 28; back++) {
      const value = byDate.get(addDays(date, -back));
      if (value !== undefined) trailing.push(value);
    }
    if (trailing.length < 7) continue;
    const level = median(trailing);
    if (level <= 0) continue;
    if (basis === "none") basis = "trailing";
    days.push({
      date,
      weekday: weekdayOf(date),
      festival: festivalLabel(date),
      expected: level,
      // Without a season to size against, the band comes from the trailing
      // window's own spread — wider, and labelled as the weaker basis.
      low: Math.max(0, level * 0.6),
      high: level * 1.4,
      seasonFactor: 1,
      weekdayFactor: 1,
      growth: 1,
      observations: trailing.length,
      fromSeason: 0,
    });
  }

  const total = days.reduce(
    (acc, day) => ({
      expected: acc.expected + day.expected,
      low: acc.low + day.low,
      high: acc.high + day.high,
    }),
    { expected: 0, low: 0, high: 0 },
  );

  // The same stretch a year ago, so the horizon can be read against something
  // real rather than only against itself.
  let lastYear: number | null = null;
  if (days.length) {
    const values: number[] = [];
    for (const day of days) {
      const value = byDate.get(shiftYears(day.date, 1));
      if (value !== undefined) values.push(value);
    }
    // Only quoted when most of the stretch exists; a third of a period
    // compared against a whole one understates it by two thirds.
    if (values.length >= days.length * 0.6) {
      lastYear = values.reduce((sum, value) => sum + value, 0) * (days.length / values.length);
    }
  }

  return { days, total, lastYear, basis, horizonDays };
}

export type BacktestDay = {
  date: string;
  weekday: number;
  actual: number;
  expected: number;
  low: number;
  high: number;
  /** Signed gap against the expectation. */
  delta: number;
  /** "above" and "below" mean outside the ordinary range, not merely either side of centre. */
  verdict: "above" | "below" | "as expected";
  festival: string | null;
};

/**
 * How the days just gone compare with what the model expected of them.
 *
 * The same expectation the forecast panel shows, scored after the fact. It
 * answers the question a forecast alone cannot — is this model worth
 * believing — and it answers the business question the user actually asks,
 * which is whether the last fortnight was good or merely seasonal.
 *
 * A day is only called above or below when it falls outside the ordinary
 * range. Within the band it is "as expected", because a band exists precisely
 * so that ordinary variation is not reported as news.
 */
export function backtest(rows: Day[], days = 14): BacktestDay[] {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const byDate = revenueByDate(sorted);
  const recent = sorted.slice(-days);
  const out: BacktestDay[] = [];

  for (const row of recent) {
    // Scored against only what was known before the day, so the day cannot
    // help predict itself — the error that makes any backtest look excellent.
    const priorRows = sorted.filter((candidate) => candidate.date < row.date);
    if (priorRows.length < 30) continue;

    const baseline = seasonalBaseline(priorRows, row.date);
    if (!baseline) continue;

    const spread = Math.max(MIN_SPREAD, baseline.dispersion * BAND);
    const low = Math.max(0, baseline.expected * (1 - spread));
    const high = baseline.expected * (1 + spread);
    const actual = byDate.get(row.date) ?? 0;

    out.push({
      date: row.date,
      weekday: weekdayOf(row.date),
      actual,
      expected: baseline.expected,
      low,
      high,
      delta: actual - baseline.expected,
      verdict: actual > high ? "above" : actual < low ? "below" : "as expected",
      festival: festivalLabel(row.date),
    });
  }

  return out;
}
