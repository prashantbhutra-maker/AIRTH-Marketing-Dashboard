/**
 * Checkout funnel maths.
 *
 * These percentages are read as "how much business is lost between opening a
 * cart and paying", so the failure that matters is a plausible wrong number: a
 * quiet night reading 0% conversion, a gap in the data reading as lost orders,
 * or a rate over 100% printed as though it meant something.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fillFunnelDays,
  summariseFunnel,
  summariseFunnelByDay,
  type FunnelDay,
} from "../lib/metrics/checkout-funnel.ts";

const ZONE = process.env.TZ ?? "(unset)";

const mk = (date: string, carts: number, phone: number, payment: number, orders: number,
  abandoned = 0, other = 0): FunnelDay => ({ date, carts, phone, payment, orders, abandoned, other });

test(`[${ZONE}] step conversion and overall rate`, () => {
  const s = summariseFunnel([mk("2026-09-01", 200, 120, 60, 30)]);
  assert.equal(s.steps[0].rate, 60);   // 120/200
  assert.equal(s.steps[1].rate, 50);   // 60/120
  assert.equal(s.steps[2].rate, 50);   // 30/60
  assert.equal(s.overallRate, 15);     // 30/200
  assert.equal(s.overallLost, 170);
  assert.equal(s.consistent, true);
});

test(`[${ZONE}] a quiet day reports no rate, not zero percent`, () => {
  // 0% reads as "everyone abandoned". The truth is that nothing happened, and
  // the screen has to be able to tell the difference.
  const s = summariseFunnel([mk("2026-09-01", 0, 0, 0, 0)]);
  assert.equal(s.overallRate, null);
  for (const step of s.steps) assert.equal(step.rate, null);
  assert.equal(s.events, 0);
});

test(`[${ZONE}] a stage outnumbering its predecessor is flagged, not printed`, () => {
  // If Fastrr starts sending one event per session instead of one per stage,
  // orders can exceed carts. The rate is still computed, but `consistent` is
  // false so the caller can refuse to present it as conversion.
  const s = summariseFunnel([mk("2026-09-01", 10, 4, 4, 14)]);
  assert.equal(s.consistent, false);
  assert.equal(s.overallRate, 140);
  assert.equal(s.overallLost, -4, "a negative loss is a gain, and must stay signed");
});

test(`[${ZONE}] abandoned and other sit outside the funnel`, () => {
  // They must not make a well-formed funnel look broken.
  const s = summariseFunnel([mk("2026-09-01", 10, 8, 5, 3, 99, 99)]);
  assert.equal(s.consistent, true);
  assert.equal(s.abandoned, 99);
  assert.equal(s.other, 99);
  assert.equal(s.events, 10 + 8 + 5 + 3 + 99 + 99);
});

test(`[${ZONE}] totals sum across days before dividing`, () => {
  // Averaging daily percentages would weight a 2-cart day the same as a
  // 2000-cart day. The ratio has to be taken on the summed counts.
  const s = summariseFunnel([
    mk("2026-09-01", 100, 50, 25, 10),
    mk("2026-09-02", 1, 1, 1, 1),
  ]);
  assert.equal(s.carts, 101);
  assert.equal(s.orders, 11);
  assert.ok(Math.abs(s.overallRate! - (11 / 101) * 100) < 1e-9);
});

test(`[${ZONE}] per-day rows carry their own summary, newest first`, () => {
  const rows = summariseFunnelByDay([
    mk("2026-09-01", 10, 5, 2, 1),
    mk("2026-09-03", 20, 10, 6, 5),
  ]);
  assert.deepEqual(rows.map((r) => r.date), ["2026-09-03", "2026-09-01"]);
  assert.equal(rows[0].summary.overallRate, 25);
  assert.equal(rows[1].summary.overallRate, 10);
});

test(`[${ZONE}] gaps become explicit zero rows`, () => {
  // A missing day must be visible. A table that skips it makes an outage look
  // like a quiet weekend.
  const filled = fillFunnelDays([mk("2026-09-01", 5, 3, 2, 1), mk("2026-09-04", 7, 4, 3, 2)],
    "2026-09-01", "2026-09-04");
  assert.deepEqual(filled.map((r) => r.date),
    ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"]);
  assert.equal(filled[1].carts, 0);
  assert.equal(filled[3].orders, 2);
});

test(`[${ZONE}] filling crosses a month and a year boundary`, () => {
  const across = fillFunnelDays([], "2025-12-30", "2026-01-02");
  assert.deepEqual(across.map((r) => r.date),
    ["2025-12-30", "2025-12-31", "2026-01-01", "2026-01-02"]);
});

test(`[${ZONE}] filling crosses the end of February`, () => {
  // 2026 is not a leap year; stepping must not invent the 29th.
  const across = fillFunnelDays([], "2026-02-27", "2026-03-01");
  assert.deepEqual(across.map((r) => r.date),
    ["2026-02-27", "2026-02-28", "2026-03-01"]);
});

test(`[${ZONE}] filling is a no-op on an inverted or empty range`, () => {
  const rows = [mk("2026-09-01", 1, 1, 1, 1)];
  assert.deepEqual(fillFunnelDays(rows, "2026-09-04", "2026-09-01"), rows);
  assert.deepEqual(fillFunnelDays(rows, "", ""), rows);
});

test(`[${ZONE}] a stored day inside the range is never overwritten by a zero row`, () => {
  const filled = fillFunnelDays([mk("2026-09-02", 9, 8, 7, 6)], "2026-09-01", "2026-09-03");
  const second = filled.find((r) => r.date === "2026-09-02");
  assert.equal(second?.carts, 9);
  assert.equal(second?.orders, 6);
});
