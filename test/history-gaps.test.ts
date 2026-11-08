/**
 * A gap in history must look like a gap.
 *
 * The daily chart places points by row INDEX, not by date. That is what keeps
 * All Time cheap, and it has a cost: a missing stretch of history is invisible,
 * because the rows either side sit next to each other and one polyline joins
 * them with a single straight segment.
 *
 * That becomes a real misstatement as soon as history is restored a month at a
 * time. November 2023 arriving before the eight months after it would sit
 * immediately beside August 2024, and the line between them would assert a
 * continuity that does not exist. Days with no data produce no rows at all —
 * `daily_rollup`'s date spine is the union of the dates its tables actually
 * hold, with no generate_series — so the absence is real, and showing it as a
 * smooth line is the one thing the pilot must not do.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { contiguousRuns } from "@/lib/dashboard/gaps";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const days = (...dates: string[]) => dates.map((date) => ({ date }));

test(`[${ZONE}] a continuous range is one run`, () => {
  assert.deepEqual(
    contiguousRuns(days("2024-08-01", "2024-08-02", "2024-08-03")),
    [{ from: 0, to: 2 }],
  );
  assert.deepEqual(contiguousRuns(days("2024-08-01")), [{ from: 0, to: 0 }]);
  assert.deepEqual(contiguousRuns([]), []);
});

test(`[${ZONE}] the pilot's own shape splits into two runs`, () => {
  /*
   * Exactly what the dashboard will hold after November 2023 is rebuilt and
   * nothing else: that month, then an eight-month absence, then the history
   * that already exists.
   */
  const rows = days(
    "2023-11-29", "2023-11-30",
    "2024-08-01", "2024-08-02",
  );
  assert.deepEqual(
    contiguousRuns(rows),
    [{ from: 0, to: 1 }, { from: 2, to: 3 }],
    "November and August must not be joined",
  );
});

test(`[${ZONE}] a month boundary is not a gap`, () => {
  // The most likely way to get this wrong: treating the 1st of a month as
  // discontinuous because the day number went down.
  assert.deepEqual(
    contiguousRuns(days("2024-08-30", "2024-08-31", "2024-09-01", "2024-09-02")),
    [{ from: 0, to: 3 }],
  );
  // Nor a year boundary.
  assert.deepEqual(
    contiguousRuns(days("2024-12-30", "2024-12-31", "2025-01-01")),
    [{ from: 0, to: 2 }],
  );
  // Nor the end of a leap February.
  assert.deepEqual(
    contiguousRuns(days("2024-02-28", "2024-02-29", "2024-03-01")),
    [{ from: 0, to: 2 }],
  );
  // And a non-leap year's 29 February genuinely is absent.
  assert.deepEqual(
    contiguousRuns(days("2023-02-28", "2023-03-01")),
    [{ from: 0, to: 1 }],
    "28 Feb to 1 Mar is contiguous in a non-leap year",
  );
});

test(`[${ZONE}] a single missing day is a gap`, () => {
  assert.deepEqual(
    contiguousRuns(days("2024-08-01", "2024-08-03")),
    [{ from: 0, to: 0 }, { from: 1, to: 1 }],
    "one absent day must break the line, because one absent day is absent data",
  );
});

test(`[${ZONE}] several gaps each break the line`, () => {
  // What All Time looks like part-way through restoring history month by month.
  assert.deepEqual(
    contiguousRuns(days("2023-11-01", "2024-01-01", "2024-01-02", "2024-08-01")),
    [{ from: 0, to: 0 }, { from: 1, to: 2 }, { from: 3, to: 3 }],
  );
});

test(`[${ZONE}] the chart draws one line per run, and marks each break`, () => {
  const chart = read("app/components/charts.tsx");
  // One polyline per run per series, not one per series.
  assert.match(chart, /series\.flatMap\(\(item\) =>\s*\n\s*runs\.map\(\(\{ from, to \}\) => \(/,
    "each series must be drawn as one polyline per contiguous run");
  assert.match(chart, /\.slice\(from, to \+ 1\)/, "each run must plot only its own rows");
  // The x position still comes from the absolute index, so runs stay in place.
  assert.match(chart, /xOf\(from \+ offset\)/,
    "a run must keep its absolute x positions, or the series would compress");
  // A visible marker at every break.
  assert.match(chart, /runs\.slice\(1\)\.map\(\(\{ from \}\) => \(/, "every break must be marked");
  assert.match(chart, /className="chart-gap"/);
  assert.match(chart, /className="chart-gap-band"/,
    "a dashed line alone is 1.3 viewBox units wide and too easy to miss");
  const css = read("styles/additions.css");
  assert.match(css, /\.chart-gap \{/, "the marker must be styled");
  assert.match(css, /\.chart-gap-band \{/, "and so must the band");
  // Fixed width, not scaled by the gap's length: widening it with duration
  // would imply the axis is a timeline, and it is ordinal.
  assert.match(chart, /width=\{2\.2\}/, "the band's width must not depend on the gap's length");

  // And the caption must say it in words, not only in pixels.
  assert.match(chart, /no data, not zero sales/,
    "the reader needs to know a gap is absent data rather than a month of no sales");
});

test(`[${ZONE}] missing days produce no rows, which is why this matters`, () => {
  /*
   * The premise, pinned. If the rollup invented a row per calendar day, a
   * missing month would arrive as thirty days of zero revenue — which would be
   * a different and worse problem, and would need a different fix.
   */
  const schema = read("lib/db/schema.sql");
  const view = schema.slice(schema.indexOf("CREATE VIEW daily_rollup"));
  const spine = view.slice(view.indexOf("FROM ("), view.indexOf(") d"));
  assert.match(spine, /SELECT date FROM commerce_daily/);
  assert.match(spine, /UNION SELECT date FROM sessions_daily/);
  assert.ok(!/generate_series/.test(spine),
    "the date spine must be the dates actually held, not every calendar day");
});
