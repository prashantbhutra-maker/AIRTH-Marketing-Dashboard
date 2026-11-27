/**
 * Window arithmetic the verifier relies on, kept where a test can import it.
 *
 * The dashboard anchors every preset on the newest dated row and reaches back
 * N-1 days, so a "7 days" window is seven calendar days ending at the newest
 * row — not eight, and not seven rows. The verifier slices the same way so its
 * figures are the figures on screen.
 *
 * The rollup's date spine is the union of the dates its three tables hold,
 * with no generate_series, so a calendar day with nothing in commerce_daily,
 * sessions_daily or platform_daily has no row. That is why `missingDates`
 * exists: on 27 November 2026 the verifier found 3, 22, 82 and 357 rows in
 * windows of 7, 30, 90 and 365 days, and the eight calendar days it could not
 * name — 14 and 18–24 November — turned out to be days no sync had written.
 * These functions are what let a test reproduce those exact numbers from a
 * fixture.
 */

const DAY = 86_400_000;

/** `iso` plus `n` days, as YYYY-MM-DD, computed in UTC so no zone can shift it. */
export const addDays = (iso, n) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** Every calendar day from `from` to `to`, both inclusive. */
export function calendar(from, to) {
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return days;
}

/**
 * The rows inside a window of `days` calendar days ending at the newest row.
 *
 * 3650 or more means "All Time": everything, unsliced. `daily` must be sorted
 * ascending by date, which is how the route returns it.
 */
export function sliceInclusive(daily, days) {
  if (days >= 3650) return daily;
  const last = daily.length ? daily[daily.length - 1].date : null;
  if (!last) return daily;
  const from = addDays(last, -(days - 1));
  return daily.filter((d) => d.date >= from);
}

/**
 * The calendar days inside that same window that have no row at all.
 *
 * An absent day is a day no table holds — nothing was written for it. It is
 * not a day of zero sales, and nothing here says it is; what it was is a
 * question for the source systems.
 */
export function missingDates(daily, days) {
  if (days >= 3650 || !daily.length) return [];
  const last = daily[daily.length - 1].date;
  const from = addDays(last, -(days - 1));
  const present = new Set(daily.map((d) => d.date));
  return calendar(from, last).filter((d) => !present.has(d));
}
