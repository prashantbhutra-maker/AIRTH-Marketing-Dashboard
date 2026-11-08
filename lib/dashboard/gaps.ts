/**
 * Where history stops and starts again.
 *
 * The daily chart places points by row INDEX, not by date. That is what keeps
 * All Time cheap to draw, and it has a cost: a missing stretch of history is
 * invisible, because the rows either side sit next to each other and one
 * polyline joins them with a single straight segment.
 *
 * That becomes a misstatement as soon as history is restored a month at a
 * time. November 2023 arriving before the eight months after it would sit
 * immediately beside August 2024, and the line between them would assert a
 * continuity that does not exist.
 *
 * The absence is real rather than an artefact: `daily_rollup`'s date spine is
 * the union of the dates its tables actually hold, with no `generate_series`,
 * so a day with no data produces no row at all. A day with no SALES is a
 * different thing and does produce a row, with zeroes in it. Those two must
 * not look the same, which is the whole reason this exists.
 *
 * Lives here rather than inside the chart so the chart and its test share one
 * definition. A test that re-derived this logic would be testing its own copy.
 */

/** The least a row needs for its position in time to be known. */
export type Dated = { date: string };

/** The day after an ISO date, in UTC so no local offset can shift it. */
function dayAfter(date: string): string {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/**
 * Index ranges of consecutive calendar days, in order.
 *
 * `[{ from: 0, to: 29 }, { from: 30, to: 860 }]` means two unbroken stretches
 * with something missing between them. One run means continuous history.
 *
 * Rows are assumed to be in ascending date order, which is what every reader
 * of `daily_rollup` asks for.
 */
export function contiguousRuns(rows: readonly Dated[]): Array<{ from: number; to: number }> {
  if (rows.length === 0) return [];
  const runs: Array<{ from: number; to: number }> = [];
  let from = 0;
  for (let at = 1; at < rows.length; at += 1) {
    if (rows[at].date !== dayAfter(rows[at - 1].date)) {
      runs.push({ from, to: at - 1 });
      from = at;
    }
  }
  runs.push({ from, to: rows.length - 1 });
  return runs;
}
