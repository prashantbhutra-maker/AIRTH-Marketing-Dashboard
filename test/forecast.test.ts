/**
 * Forecasting and year-on-year comparison.
 *
 * Both produce numbers that get quoted in meetings, so the failures that
 * matter are the quiet ones: a band so narrow it implies certainty nobody has,
 * a partial prior year compared as though it were whole, or a growth rate
 * computed from a single observation.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { forecast } from "../lib/insights/forecast.ts";
import { yearOnYear, annualGrowth, shiftYears } from "../lib/insights/year-on-year.ts";
import { festivalsOn, festivalAlignedDate, festivalLabel, festivalYearKnown, sameFestivalIn } from "../lib/metrics/festivals.ts";
import type { Day } from "../lib/dashboard/types.ts";

const ZONE = process.env.TZ ?? "(unset)";

const day = (date: string, revenue: number, extra: Partial<Day> = {}): Day => ({
  date, revenue, orders: Math.round(revenue / 3000), sessions: Math.round(revenue / 30),
  spend: Math.round(revenue / 6), cancelled: 0, cancelledRevenue: 0, returned: 0,
  returnedRevenue: 0, cvr: 1, aov: 3000,
  meta: { spend: 0, verifiedRevenue: 0, verifiedOrders: 0, clicks: 0, impressions: 0 },
  google: { spend: 0, verifiedRevenue: 0, verifiedOrders: 0, clicks: 0, impressions: 0 },
  ...extra,
});

/** Two years of daily rows with a winter season, ending on `last`. */
function history(last: string, days: number, base = 30_000): Day[] {
  const rows: Day[] = [];
  const [ly, lm, ld] = last.split("-").map(Number);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(ly, lm - 1, ld - i));
    const iso = d.toISOString().slice(0, 10);
    const month = d.getUTCMonth();
    // November and December run far hotter, as this business actually does.
    const season = month === 10 || month === 11 ? 4 : month === 9 || month === 0 ? 2 : 1;
    const weekday = d.getUTCDay() === 0 ? 1.25 : 1;
    rows.push(day(iso, Math.round(base * season * weekday)));
  }
  return rows;
}

// ------------------------------------------------------------------ forecast

test(`[${ZONE}] a forecast starts the day after the last row, not after today`, () => {
  // Anchored to data, not the clock: a sync a day behind would otherwise skip
  // a day and quietly return a shorter horizon than asked for.
  const rows = history("2026-06-15", 800);
  const f = forecast(rows, 7);
  assert.equal(f.days.length, 7);
  assert.equal(f.days[0].date, "2026-06-16");
  assert.equal(f.days.at(-1)!.date, "2026-06-22");
});

test(`[${ZONE}] every day carries a band around its expectation`, () => {
  const f = forecast(history("2026-06-15", 800), 14);
  assert.ok(f.days.length > 0);
  for (const d of f.days) {
    assert.ok(d.low <= d.expected && d.expected <= d.high, `${d.date} band must contain its centre`);
    assert.ok(d.low >= 0, "revenue cannot be forecast negative");
    assert.ok(d.high > d.low, "a band of zero width would imply certainty");
  }
});

test(`[${ZONE}] the horizon total is the sum of its days, band included`, () => {
  const f = forecast(history("2026-06-15", 800), 10);
  const sum = f.days.reduce((a, d) => a + d.expected, 0);
  assert.ok(Math.abs(f.total.expected - sum) < 1);
  assert.ok(f.total.low < f.total.expected && f.total.expected < f.total.high);
});

test(`[${ZONE}] forecasting into a hot season predicts more than the run rate`, () => {
  // Late October looking into November, which on this business is roughly 4x.
  const f = forecast(history("2026-10-28", 800), 10);
  assert.equal(f.basis, "seasonal");
  const november = f.days.filter((d) => d.date.startsWith("2026-11"));
  assert.ok(november.length > 0, "the horizon should reach November");
  assert.ok(november.every((d) => d.seasonFactor > 1.3),
    "the calendar should be doing visible work here");
  assert.ok(november.every((d) => d.fromSeason > 0),
    "and the seasonal portion should be stated as positive");
});

test(`[${ZONE}] without a prior year the basis is reported as trailing, not seasonal`, () => {
  // Ninety days of history cannot know about November. Saying "seasonal" here
  // would dress a trailing median as something it is not.
  const f = forecast(history("2026-06-15", 90), 7);
  assert.equal(f.basis, "trailing");
  assert.ok(f.days.every((d) => d.seasonFactor === 1));
});

test(`[${ZONE}] no data forecasts nothing rather than zero`, () => {
  const f = forecast([], 7);
  assert.equal(f.days.length, 0);
  assert.equal(f.basis, "none");
  assert.equal(f.lastYear, null);
});

test(`[${ZONE}] last year's same stretch is only quoted when most of it exists`, () => {
  const withPrior = forecast(history("2026-06-15", 800), 7);
  assert.ok(withPrior.lastYear !== null, "two years of history should support the comparison");
  const withoutPrior = forecast(history("2026-06-15", 120), 7);
  assert.equal(withoutPrior.lastYear, null, "four months cannot speak to last June");
});

// -------------------------------------------------------------- year on year

test(`[${ZONE}] periods align by calendar date, not by 365 days`, () => {
  assert.equal(shiftYears("2026-11-15", 1), "2025-11-15");
  assert.equal(shiftYears("2026-11-15", 2), "2024-11-15");
});

test(`[${ZONE}] 29 February pulls back rather than rolling into March`, () => {
  // Rolling forward would silently move the whole period by a day.
  assert.equal(shiftYears("2024-02-29", 1), "2023-02-28");
});

test(`[${ZONE}] a partly covered prior year is incomparable, not a collapse`, () => {
  // The failure this prevents: ten days of last November set against a full
  // thirty of this one reads as a two-thirds fall.
  const rows = [
    ...Array.from({ length: 30 }, (_, i) => day(`2026-11-${String(i + 1).padStart(2, "0")}`, 100_000)),
    ...Array.from({ length: 10 }, (_, i) => day(`2025-11-${String(i + 1).padStart(2, "0")}`, 100_000)),
  ];
  const result = yearOnYear(rows, "2026-11-01", "2026-11-30", [1]);
  assert.equal(result.years[0].comparable, false);
  assert.equal(result.years[0].change, null, "no percentage may be printed from a third of a period");
  assert.ok(result.years[0].coverage < 0.5);
});

test(`[${ZONE}] a fully covered prior year compares cleanly`, () => {
  const rows = [
    ...Array.from({ length: 30 }, (_, i) => day(`2026-11-${String(i + 1).padStart(2, "0")}`, 120_000)),
    ...Array.from({ length: 30 }, (_, i) => day(`2025-11-${String(i + 1).padStart(2, "0")}`, 100_000)),
  ];
  const result = yearOnYear(rows, "2026-11-01", "2026-11-30", [1]);
  const year = result.years[0];
  assert.equal(year.comparable, true);
  assert.equal(year.coverage, 1);
  assert.ok(Math.abs(year.change!.revenue! - 0.2) < 1e-9, "20% up");
});

test(`[${ZONE}] weekday drift is reported, not absorbed`, () => {
  // Same dates fall on different weekdays each year, and two days of drift
  // moves a weekend in or out of the period.
  const rows = Array.from({ length: 30 }, (_, i) =>
    day(`2026-11-${String(i + 1).padStart(2, "0")}`, 100_000));
  const result = yearOnYear(rows, "2026-11-01", "2026-11-30", [1]);
  assert.ok(Number.isInteger(result.years[0].weekdayDrift));
  assert.ok(Math.abs(result.years[0].weekdayDrift) <= 3, "drift is reported in the nearer direction");
});

test(`[${ZONE}] several years can be asked for, and gaps skipped`, () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => day(`2026-11-${String(i + 1).padStart(2, "0")}`, 100_000)),
    ...Array.from({ length: 10 }, (_, i) => day(`2024-11-${String(i + 1).padStart(2, "0")}`, 50_000)),
  ];
  // 2025 deliberately omitted — an outlier year nobody wants in the average.
  const result = yearOnYear(rows, "2026-11-01", "2026-11-10", [2]);
  assert.equal(result.years.length, 1);
  assert.equal(result.years[0].yearsBack, 2);
  assert.ok(Math.abs(result.years[0].change!.revenue! - 1) < 1e-9, "doubled over two years");
});

test(`[${ZONE}] a growth rate needs more than one observation`, () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    day(`2026-11-${String(i + 1).padStart(2, "0")}`, 100_000));
  // Nothing to compare against at all.
  assert.equal(annualGrowth(yearOnYear(rows, "2026-11-01", "2026-11-10", [1])), null);
});

test(`[${ZONE}] compound growth is annualised over the span, not summed`, () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => day(`2026-11-${String(i + 1).padStart(2, "0")}`, 400_000)),
    ...Array.from({ length: 10 }, (_, i) => day(`2024-11-${String(i + 1).padStart(2, "0")}`, 100_000)),
  ];
  const growth = annualGrowth(yearOnYear(rows, "2026-11-01", "2026-11-10", [2]));
  // 4x over two years is 100% a year compounding, not 150%.
  assert.ok(growth !== null && Math.abs(growth - 1) < 1e-9, `expected 1.0, got ${growth}`);
});

// --------------------------------------------------------------- festivals

test(`[${ZONE}] Diwali moves by a month between 2025 and 2026`, () => {
  // The whole reason this file exists. Comparing 21 Oct in both years sets an
  // ordinary 2026 Wednesday against Diwali 2025 and reports the difference as
  // business performance.
  assert.equal(festivalsOn("2025-10-20")[0]?.name, "Diwali");
  assert.equal(festivalsOn("2026-11-08")[0]?.name, "Diwali");
  assert.equal(festivalsOn("2026-10-20")[0]?.name, "Dussehra", "not Diwali in 2026");
});

test(`[${ZONE}] a festival comparison realigns instead of using the calendar date`, () => {
  // Diwali 2026 is 8 Nov. One year back must land on 20 Oct 2025, not 8 Nov 2025.
  const aligned = festivalAlignedDate("2026-11-08", 1);
  assert.equal(aligned?.date, "2025-10-20");
  assert.equal(aligned?.festival, "Diwali");
  assert.equal(aligned?.shiftDays, -19, "the window moves nineteen days to meet it");
});

test(`[${ZONE}] the position relative to the festival is preserved`, () => {
  // Two days before Diwali this year maps to two days before Diwali last year,
  // because that is when appliances are actually bought.
  const aligned = festivalAlignedDate("2026-11-06", 1);
  assert.equal(aligned?.date, "2025-10-18", "two days before each Diwali");
});

test(`[${ZONE}] a date far from any festival aligns to nothing`, () => {
  assert.equal(festivalAlignedDate("2026-06-15", 1), null);
});

test(`[${ZONE}] an unlisted year refuses rather than guessing`, () => {
  // A wrong Diwali is worse than no Diwali: it misaligns the single most
  // important comparison of the year while looking authoritative.
  assert.equal(festivalYearKnown("2026"), true);
  assert.equal(festivalYearKnown("2019"), false);
  assert.equal(sameFestivalIn("Diwali", "2019"), null);
});

test(`[${ZONE}] the run-up to a festival counts as the festival`, () => {
  assert.equal(festivalLabel("2026-11-08"), "Diwali");
  assert.equal(festivalLabel("2026-11-06"), "Dhanteras", "the stronger nearby festival wins");
  assert.match(festivalLabel("2026-11-09") ?? "", /Diwali/, "the day after still carries it");
  assert.equal(festivalLabel("2026-06-15"), null);
});

test(`[${ZONE}] year on year names the festivals in each window`, () => {
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => day(`2026-11-0${6 + i}`, 400_000)),
    ...Array.from({ length: 5 }, (_, i) => day(`2025-10-${18 + i}`, 300_000)),
  ];
  const result = yearOnYear(rows, "2026-11-06", "2026-11-10", [1], "festival");
  const year = result.years[0];
  assert.equal(year.alignment, "festival");
  assert.equal(year.festival?.name, "Dhanteras");
  assert.ok(year.currentFestivals.includes("Diwali"), "this window contains Diwali");
  assert.ok(year.priorFestivals.includes("Diwali"), "and so does the aligned one");
  assert.equal(year.comparable, true, "both windows are fully covered");
});

test(`[${ZONE}] calendar alignment is still available and is reported as such`, () => {
  const rows = Array.from({ length: 5 }, (_, i) => day(`2026-11-0${6 + i}`, 400_000));
  const result = yearOnYear(rows, "2026-11-06", "2026-11-10", [1], "calendar");
  assert.equal(result.years[0].alignment, "calendar");
  assert.equal(result.years[0].start, "2025-11-06", "the plain calendar date");
});
