/**
 * Every date path, run under two timezones.
 *
 * Run by `npm test` with TZ=UTC (what Vercel is) and TZ=Asia/Kolkata (what a
 * laptop in India is). Both must produce identical answers.
 *
 * This exists because the same bug was written four times: a Date built in one
 * zone and read back in another silently moves a day's revenue onto the wrong
 * date. It never throws, the number stays plausible, and on Vercel it was
 * invisible from a Mac set to IST. A lint rule cannot catch it — reading a Date
 * with toISOString() is correct when the Date was built with Date.UTC() and
 * wrong when it was built at local midnight, and nothing in the syntax says
 * which. Only running the code in two zones distinguishes them.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, daysBetween, isValidDate, resolveRange, todayInReportingZone } from "../lib/dashboard/range.ts";
import { shiftDays, today } from "../lib/metrics/range.ts";
import { dateLabel, parseDate } from "../lib/dashboard/analytics.ts";
import { reportingDate } from "../lib/connectors/shiprocket.ts";
import { dateKey } from "../lib/sources/postgres.ts";

const ZONE = process.env.TZ ?? "(unset)";

test(`[${ZONE}] addDays does not drift`, () => {
  assert.equal(addDays("2026-08-27", -6), "2026-08-21");
  assert.equal(addDays("2026-08-27", 1), "2026-08-28");
  assert.equal(addDays("2026-01-01", -1), "2025-12-31");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  // India has no DST, but the helper is UTC-based so a DST edge cannot bite.
  assert.equal(addDays("2026-03-29", 1), "2026-03-30");
  assert.equal(addDays("2026-10-25", 1), "2026-10-26");
});

test(`[${ZONE}] daysBetween counts inclusively`, () => {
  assert.equal(daysBetween("2026-08-21", "2026-08-27"), 7);
  assert.equal(daysBetween("2026-08-27", "2026-08-27"), 1);
  assert.equal(daysBetween("2026-01-01", "2026-12-31"), 365);
});

test(`[${ZONE}] isValidDate rejects impossible dates`, () => {
  assert.equal(isValidDate("2026-08-27"), true);
  assert.equal(isValidDate("2026-02-31"), false);
  assert.equal(isValidDate("2026-13-01"), false);
  assert.equal(isValidDate("27-08-2026"), false);
});

test(`[${ZONE}] a 7-day preset selects exactly 7 days`, () => {
  const available = { first: "2025-01-01", last: "2026-08-27" };
  for (const [preset, expected] of [["7d", 7], ["14d", 14], ["30d", 30], ["today", 1]] as const) {
    const r = resolveRange({ preset, available, today: "2026-08-27" });
    assert.equal(daysBetween(r.start, r.end), expected, `${preset} span`);
    assert.equal(r.days, expected, `${preset} reported days`);
    // The comparison window must match, or every delta is against a wider period.
    assert.equal(daysBetween(r.priorStart, r.priorEnd), expected, `${preset} prior span`);
    assert.equal(addDays(r.start, -1), r.priorEnd, `${preset} prior abuts`);
  }
});

test(`[${ZONE}] 7d ending 27 Aug starts 21 Aug`, () => {
  const r = resolveRange({ preset: "7d", available: { first: "2025-01-01", last: "2026-08-27" }, today: "2026-08-27" });
  assert.equal(r.start, "2026-08-21");
  assert.equal(r.end, "2026-08-27");
});

test(`[${ZONE}] yesterday is the day before the newest data`, () => {
  const r = resolveRange({ preset: "yesterday", available: { first: "2025-01-01", last: "2026-08-27" }, today: "2026-08-27" });
  assert.equal(r.start, "2026-08-26");
  assert.equal(r.end, "2026-08-26");
});

test(`[${ZONE}] the range never runs past today`, () => {
  const r = resolveRange({ preset: "7d", available: { first: "2025-01-01", last: "2026-12-31" }, today: "2026-08-27" });
  assert.ok(r.end <= "2026-08-27", `end ${r.end} is in the future`);
});

test(`[${ZONE}] shiftDays does not drift`, () => {
  assert.equal(shiftDays("2026-08-27", -6), "2026-08-21");
  assert.equal(shiftDays("2026-01-01", -1), "2025-12-31");
});

test(`[${ZONE}] today is the reporting zone's date, not the server's`, () => {
  // 27 Aug 19:00 UTC is 00:30 on the 28th in India.
  const instant = new Date("2026-08-27T19:00:00Z");
  assert.equal(todayInReportingZone(instant), "2026-08-28");
  // 27 Aug 02:00 UTC is still 27 Aug in India (07:30 IST).
  assert.equal(todayInReportingZone(new Date("2026-08-27T02:00:00Z")), "2026-08-27");
  // 18:00 UTC is 23:30 IST — still the 27th. The boundary is 18:30 UTC.
  assert.equal(todayInReportingZone(new Date("2026-08-27T18:00:00Z")), "2026-08-27");
  assert.match(today(), /^\d{4}-\d{2}-\d{2}$/);
});

test(`[${ZONE}] Shiprocket evening orders stay on their own day`, () => {
  // Shiprocket sends Indian local time with no zone marker. 11:04 PM parsed in
  // UTC becomes the next day — this is what moved evening orders in production.
  assert.equal(reportingDate("26 Aug 2026, 11:04 PM"), "2026-08-26");
  assert.equal(reportingDate("26 Aug 2026, 08:30 PM"), "2026-08-26");
  assert.equal(reportingDate("26 Aug 2026, 11:59 PM"), "2026-08-26");
  assert.equal(reportingDate("27 Aug 2026, 12:01 AM"), "2026-08-27");
  assert.equal(reportingDate("01 Jan 2026, 11:30 PM"), "2026-01-01");
  assert.equal(reportingDate("2026-08-26 23:04:00"), "2026-08-26");
  assert.equal(reportingDate(undefined), null);
  assert.equal(reportingDate("not a date"), null);
});

test(`[${ZONE}] a DATE column reads back as the day it holds`, () => {
  // The driver hands these back as Date objects at local midnight.
  assert.equal(dateKey(new Date(2026, 7, 27)), "2026-08-27");
  assert.equal(dateKey(new Date(2026, 0, 1)), "2026-01-01");
  assert.equal(dateKey("2026-08-27"), "2026-08-27");
  assert.equal(dateKey("2026-08-27T00:00:00.000Z"), "2026-08-27");
});

test(`[${ZONE}] a date label shows the date it was given`, () => {
  assert.equal(dateLabel("2026-08-27"), "27 Aug 2026");
  assert.equal(dateLabel("2026-01-01"), "1 Jan 2026");
  assert.equal(parseDate("2026-08-27").getDate(), 27);
});

// ---------------------------------------------------------------------------
// What each preset compares against
// ---------------------------------------------------------------------------

const AVAILABLE = { first: "2024-08-01", last: "2026-09-28" };
const resolve = (preset: Parameters<typeof resolveRange>[0]["preset"]) =>
  resolveRange({ preset, available: AVAILABLE, today: "2026-09-28" });

test(`[${ZONE}] a rolling window compares against the days before it`, () => {
  for (const preset of ["7d", "14d", "30d", "90d"] as const) {
    const r = resolve(preset);
    assert.equal(r.comparison, "preceding", preset);
    assert.equal(addDays(r.start, -1), r.priorEnd, `${preset} prior must abut the selection`);
    assert.equal(daysBetween(r.priorStart, r.priorEnd), r.days, `${preset} windows must match in length`);
  }
});

test(`[${ZONE}] a calendar window compares against the same period last year`, () => {
  // The bug this pins: "This Year" against the 271 days before January measured
  // a mostly off-season year against one holding the whole pollution season.
  const year = resolve("year");
  assert.equal(year.start, "2026-01-01");
  assert.equal(year.end, "2026-09-28");
  assert.equal(year.comparison, "same-period-last-year");
  assert.equal(year.priorStart, "2025-01-01");
  assert.equal(year.priorEnd, "2025-09-28");

  const month = resolve("month");
  assert.equal(month.start, "2026-09-01");
  assert.equal(month.priorStart, "2025-09-01");
  assert.equal(month.priorEnd, "2025-09-28");
  assert.equal(month.comparison, "same-period-last-year");
});

test(`[${ZONE}] all time has nothing to compare against`, () => {
  const all = resolve("all");
  assert.equal(all.start, AVAILABLE.first);
  assert.equal(all.end, AVAILABLE.last);
  // Not a window before the first record: that reads every figure against zero
  // and reports the business as up 100%.
  assert.equal(all.comparison, "none");
  assert.equal(all.priorStart, "");
  assert.equal(all.priorEnd, "");
});

test(`[${ZONE}] today and yesterday are single days`, () => {
  const today = resolve("today");
  assert.equal(today.start, "2026-09-28");
  assert.equal(today.end, "2026-09-28");
  assert.equal(today.priorEnd, "2026-09-27");

  const yesterday = resolve("yesterday");
  assert.equal(yesterday.start, "2026-09-27");
  assert.equal(yesterday.end, "2026-09-27");
  assert.equal(yesterday.priorEnd, "2026-09-26");
});

test(`[${ZONE}] no preset reaches past the data or into the future`, () => {
  for (const preset of ["today", "yesterday", "7d", "14d", "30d", "90d", "month", "year", "all"] as const) {
    const r = resolve(preset);
    assert.ok(r.end <= AVAILABLE.last, `${preset} ends after the data`);
    assert.ok(r.start >= AVAILABLE.first, `${preset} starts before the data`);
    assert.ok(r.start <= r.end, `${preset} is inverted`);
  }
});

test(`[${ZONE}] This Year asks for history back to last January`, () => {
  // The bug this exists to prevent: only 120 days were loaded, so "This Year"
  // clamped to 24 Jun 2026, announced "Data begins 2026-06-24", and reported
  // four months as a year. requiredStart must describe what the selection
  // needs, never what happens to be loaded.
  const available = { first: "2026-06-24", last: "2026-10-22" };
  const resolved = resolveRange({ preset: "year", available, today: "2026-10-22" });

  assert.equal(resolved.requiredStart, "2025-01-01",
    "This Year against the same period last year reaches back to the previous January");
  assert.ok(resolved.requiredStart < available.first,
    "which is further back than the loaded window, so the client must widen");
});

test(`[${ZONE}] requiredStart ignores the clamp entirely`, () => {
  // Clamped values must never feed the widening: the window could then only
  // ask for what it already had, and would never grow.
  const narrow = resolveRange({ preset: "year", available: { first: "2026-06-24", last: "2026-10-22" }, today: "2026-10-22" });
  const wide = resolveRange({ preset: "year", available: { first: "2024-01-01", last: "2026-10-22" }, today: "2026-10-22" });
  assert.equal(narrow.requiredStart, wide.requiredStart,
    "the same preset needs the same history however much is currently loaded");
});

test(`[${ZONE}] a rolling preset asks for its own length again, for the comparison`, () => {
  const available = { first: "2020-01-01", last: "2026-10-22" };
  const resolved = resolveRange({ preset: "30d", available, today: "2026-10-22" });
  // 30 days selected, 30 before it to compare against.
  assert.equal(resolved.requiredStart, "2026-08-24");
  assert.ok(resolved.requiredStart <= resolved.priorStart);
});

test(`[${ZONE}] This Month reaches back to the same month last year`, () => {
  const available = { first: "2020-01-01", last: "2026-10-22" };
  const resolved = resolveRange({ preset: "month", available, today: "2026-10-22" });
  assert.equal(resolved.start, "2026-10-01");
  assert.equal(resolved.requiredStart, "2025-10-01");
});

test(`[${ZONE}] an explicit comparison window is included in what is required`, () => {
  const available = { first: "2020-01-01", last: "2026-10-22" };
  const resolved = resolveRange({
    preset: "custom",
    customStart: "2026-09-01", customEnd: "2026-09-30",
    compareStart: "2024-09-01", compareEnd: "2024-09-30",
    available, today: "2026-10-22",
  });
  assert.equal(resolved.requiredStart, "2024-09-01",
    "the comparison reaches further back than the selection and decides");
});

test(`[${ZONE}] All Time requires only what exists`, () => {
  // Everything ever recorded has nothing before it, so there is nothing more
  // to fetch — asking for more would loop forever against a fixed start.
  const available = { first: "2024-03-05", last: "2026-10-22" };
  const resolved = resolveRange({ preset: "all", available, today: "2026-10-22" });
  assert.equal(resolved.requiredStart, "2024-03-05");
  assert.equal(resolved.comparison, "none");
});
