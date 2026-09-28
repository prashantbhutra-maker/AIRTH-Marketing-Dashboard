/**
 * Seasonal spike detection.
 *
 * The failure this guards against is specific and expensive: for a seasonal
 * business, a trailing baseline turns the arrival of the season into a
 * continuous run of "spikes". The tracker then fires every day through the
 * period that matters most, which is indistinguishable from it not working.
 *
 * These tests build a store with a hard November peak, then assert the
 * detector stays quiet through an ordinary season and still speaks up for a day
 * that beats it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { detectSpikes, explainSpike } from "../lib/insights/spikes.ts";
import { compareTraffic } from "../lib/metrics/traffic.ts";
import { canonicalCity, canonicalState } from "../lib/metrics/place.ts";
import { summariseOrderGeo } from "../lib/metrics/order-geography.ts";
import { seasonalBaseline } from "../lib/insights/seasonality.ts";
import { addDays, shiftYears } from "../lib/dashboard/range.ts";
import type { Day } from "../lib/dashboard/types.ts";

const ZONE = process.env.TZ ?? "(unset)";

/** November is eight times August. Everything else is quiet and flat. */
const SEASON: Record<number, number> = {
  1: 1.4, 2: 1.2, 3: 1.1, 4: 1.0, 5: 0.9, 6: 0.8,
  7: 0.8, 8: 1.0, 9: 1.6, 10: 4.0, 11: 8.0, 12: 3.0,
};

const WEEKDAY = [1.25, 0.9, 0.9, 0.95, 1.0, 1.05, 1.15];

const channel = (): Day["google"] => ({
  spend: 0, verifiedRevenue: 0, verifiedOrders: 0, clicks: 0, impressions: 0,
});

function day(date: string, revenue: number): Day {
  const orders = Math.max(1, Math.round(revenue / 3000));
  return {
    date, revenue, orders,
    sessions: orders * 80, spend: revenue * 0.25,
    google: channel(), meta: channel(),
  };
}

/** A deterministic store: seasonal, weekly, and gently growing. No randomness. */
function series(from: string, to: string, overrides: Record<string, number> = {}): Day[] {
  const rows: Day[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const [y, m, d] = date.split("-").map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    // A small deterministic wobble so the scale is not exactly zero.
    const wobble = 1 + ((d % 5) - 2) / 40;
    const growth = 1 + (y - 2024) * 0.15;
    const revenue = Math.round(30_000 * SEASON[m] * WEEKDAY[weekday] * wobble * growth);
    rows.push(day(date, overrides[date] ?? revenue));
  }
  return rows;
}

test(`[${ZONE}] shiftYears lands on the same calendar date`, () => {
  assert.equal(shiftYears("2026-11-15", 1), "2025-11-15");
  assert.equal(shiftYears("2026-11-15", 2), "2024-11-15");
  // 2024 was a leap year; 2025 was not.
  assert.equal(shiftYears("2024-02-29", 1), "2023-02-28");
});

test(`[${ZONE}] without a prior year, the season reads as a wall of spikes`, () => {
  // This is the behaviour being fixed, pinned so the fix cannot silently lapse.
  const oneYearOnly = series("2026-04-30", "2026-11-30");
  const november = detectSpikes(oneYearOnly).filter((s) => s.date.startsWith("2026-11"));
  assert.ok(november.length > 10, `expected the season to flood detection, got ${november.length}`);
  assert.ok(november.every((s) => s.method === "trailing"));
});

test(`[${ZONE}] with a prior year, an ordinary season is not a spike`, () => {
  const withHistory = series("2024-01-01", "2026-11-30");
  const november = detectSpikes(withHistory).filter((s) => s.date.startsWith("2026-11"));
  assert.equal(
    november.length, 0,
    `an ordinary November should be unremarkable, flagged: ${november.map((s) => `${s.date} ${s.score.toFixed(1)}σ`).join(", ")}`,
  );
});

test(`[${ZONE}] a day that beats the season is still caught`, () => {
  const target = "2026-11-12";
  const ordinary = series("2024-01-01", "2026-11-30");
  const expected = ordinary.find((row) => row.date === target)!.revenue;
  const exceptional = series("2024-01-01", "2026-11-30", { [target]: expected * 3 });

  const found = detectSpikes(exceptional).find((s) => s.date === target);
  assert.ok(found, "a day at three times its seasonal norm should be flagged");
  assert.equal(found.method, "seasonal");
  assert.ok(found.score > 2, `weak score ${found?.score.toFixed(2)}`);
});

test(`[${ZONE}] the seasonal split accounts for the whole movement`, () => {
  const target = "2026-11-12";
  // Comfortably past the seasonal expectation: in peak season an ordinary
  // November day already expects a large number, so the bar is high by design.
  const rows = series("2024-01-01", "2026-11-30", { [target]: 1_200_000 });
  const spike = detectSpikes(rows).find((s) => s.date === target);
  assert.ok(spike, "a day at roughly four times the seasonal expectation should be flagged");

  const explanation = explainSpike(spike, {
    day: rows.find((r) => r.date === target)!,
    baseline: rows.find((r) => r.date === "2026-11-05")!,
  });
  const split = explanation.seasonal;
  assert.ok(split, "a seasonal spike must carry its split");

  // The two parts must reconstruct the movement exactly, or one of them is
  // absorbing error and the whole claim is worthless.
  assert.ok(
    Math.abs(split.fromSeason + split.beyondSeason - (spike.revenue - split.level)) < 0.01,
    `split does not reconstruct: ${split.fromSeason} + ${split.beyondSeason} != ${spike.revenue - split.level}`,
  );
  assert.ok(split.fromSeason > 0, "November should carry a positive seasonal lift");
});

test(`[${ZONE}] November expects more than August from the same run rate`, () => {
  const rows = series("2024-01-01", "2026-11-30");
  const inSeason = seasonalBaseline(rows.filter((r) => r.date < "2026-11-12"), "2026-11-12");
  const offSeason = seasonalBaseline(rows.filter((r) => r.date < "2026-08-12"), "2026-08-12");
  assert.ok(inSeason && offSeason, "both dates have two prior years available");
  // November lifts the expectation above the current run rate; August does not.
  assert.ok(inSeason.seasonFactor > 1.2, `November should lift, got ${inSeason?.seasonFactor.toFixed(2)}`);
  assert.ok(
    inSeason.seasonFactor > offSeason.seasonFactor,
    `November ${inSeason?.seasonFactor.toFixed(2)} should exceed August ${offSeason?.seasonFactor.toFixed(2)}`,
  );
});

test(`[${ZONE}] both readings are carried, and they disagree in season`, () => {
  // A perfectly regular series is predicted exactly and flags nothing, so the
  // days to inspect have to be put there deliberately.
  const rows = series("2024-01-01", "2026-11-30", {
    "2026-07-14": 900_000,
    "2026-11-12": 1_400_000,
  });
  const spikes = detectSpikes(rows);

  // Every flagged day in a year with history must carry both readings.
  const recent = spikes.filter((s) => s.date >= "2025-06-01");
  assert.ok(recent.length > 0, "expected some flagged days to inspect");
  for (const spike of recent) {
    assert.ok(spike.season, `${spike.date} is missing its seasonal reading`);
    assert.ok(spike.trend, `${spike.date} is missing its two-month reading`);
  }

  // The point of showing both: entering the season a day is far above recent
  // weeks while being unremarkable for the time of year.
  const arriving = detectSpikes(rows.filter((r) => r.date <= "2026-11-05"))
    .find((s) => s.date.startsWith("2026-11"));
  if (arriving?.season && arriving.trend) {
    assert.ok(
      arriving.trend.changePct > arriving.season.changePct,
      "the season should look more ordinary against last year than against recent weeks",
    );
  }
});

test(`[${ZONE}] the two-month reading survives with no prior year`, () => {
  const oneYearOnly = series("2026-04-30", "2026-11-30");
  const flagged = detectSpikes(oneYearOnly);
  assert.ok(flagged.length > 0);
  assert.ok(flagged.every((s) => s.season === null), "there is no prior year to compare to");
  assert.ok(flagged.every((s) => s.trend !== null), "the two-month reading is always available");
});

// ---------------------------------------------------------------------------
// Where the sessions went
// ---------------------------------------------------------------------------

test(`[${ZONE}] channel shares account for the whole movement`, () => {
  const row = (source: string, medium: string, sessions: number) =>
    ({ date: "2026-08-01", source, medium, campaign: "", landingPage: "", sessions, orders: 0, revenue: 0 });

  const prior = [
    row("facebook", "cpc", 800), row("google", "cpc", 200),
    row("google", "organic", 190), row("(direct)", "(none)", 180),
  ];
  const now = [
    row("facebook", "cpc", 90), row("google", "cpc", 480),
    row("google", "organic", 110), row("(direct)", "(none)", 85),
  ];

  const shifts = compareTraffic(now, prior);

  // Ranked by what moved, not by size — the biggest channel is not the answer
  // to "where did the traffic go" unless it is also what changed.
  assert.equal(shifts[0].channel, "Meta");
  assert.equal(shifts[0].delta, -710);
  assert.equal(Math.round(shifts[0].changePct ?? 0), -89);

  // Paid and organic Google must not be merged; they moved opposite ways.
  const paid = shifts.find((s) => s.channel === "Google Ads");
  const organic = shifts.find((s) => s.channel === "Google organic");
  assert.ok(paid && organic, "paid and organic Google are separate channels");
  assert.ok(paid.delta > 0 && organic.delta < 0, "merging these would cancel a real signal out");

  // Shares are of the movement, and must sum to the whole of it.
  const total = shifts.reduce((sum, s) => sum + s.shareOfMove, 0);
  assert.ok(Math.abs(total - 1) < 0.0001, `shares sum to ${total}, not 1`);
});

test(`[${ZONE}] a channel that appears from nothing reports no percentage`, () => {
  const row = (source: string, medium: string, sessions: number) =>
    ({ date: "2026-08-01", source, medium, campaign: "", landingPage: "", sessions, orders: 0, revenue: 0 });
  const shifts = compareTraffic([row("newsletter", "email", 300)], []);
  // Dividing by a prior of zero is infinity, which is not a growth rate.
  assert.equal(shifts[0].changePct, null);
  assert.equal(shifts[0].delta, 300);
});

// ---------------------------------------------------------------------------
// One name per place
// ---------------------------------------------------------------------------

test(`[${ZONE}] a city with two names becomes one row`, () => {
  // The real case: GA4 reports the sessions, the shipping address the orders.
  assert.equal(canonicalCity("Bangalore"), canonicalCity("Bengaluru"));
  assert.equal(canonicalCity("Bombay"), "Mumbai");
  assert.equal(canonicalCity("Madras"), "Chennai");
  assert.equal(canonicalCity("Gurgaon"), canonicalCity("Gurugram"));
});

test(`[${ZONE}] case and punctuation do not make a second city`, () => {
  assert.equal(canonicalCity("CHENNAI"), "Chennai");
  assert.equal(canonicalCity("chennai"), "Chennai");
  assert.equal(canonicalCity("  Chennai  "), "Chennai");
  // "K.V.Rangareddy" and "K V Rangareddy" were separate rows.
  assert.equal(canonicalCity("K.V.Rangareddy"), canonicalCity("K V Rangareddy"));
  assert.equal(canonicalState("tamil nadu"), "Tamil Nadu");
});

test(`[${ZONE}] unknown cities pass through, tidied but not invented`, () => {
  // A speculative gazetteer would be a liability: a wrong merge silently
  // combines two real places, and nothing on the screen would show it.
  assert.equal(canonicalCity("Kanchipuram"), "Kanchipuram");
  assert.equal(canonicalCity("Tiruvallur"), "Tiruvallur");
  assert.equal(canonicalCity(""), "");
  assert.equal(canonicalCity(null), "");
  assert.equal(canonicalCity(undefined), "");
});

// ---------------------------------------------------------------------------
// One pincode, one row
// ---------------------------------------------------------------------------

test(`[${ZONE}] a pincode is grouped by itself, not by the name beside it`, () => {
  // Shopify's city field is customer-typed: 201301 arrives as Noida, Greater
  // Noida West, Gautam Buddha Nagar and "Noda". Keyed on the name too, the
  // largest place in the business falls off the top of the table.
  const at = (city: string, orders: number, revenue: number) => ({
    date: "2026-09-01", state: "Uttar Pradesh", city, pincode: "201301",
    orders, revenue, cancelled: 0, cancelledRevenue: 0, returned: 0, returnedRevenue: 0,
  });

  const summary = summariseOrderGeo(
    [at("Noida", 88, 88_000), at("Gautam Buddha Nagar", 133, 133_000), at("Noda", 6, 6_000)],
    "pincode",
  );

  assert.equal(summary.length, 1, "three spellings are one pincode");
  assert.equal(summary[0].orders, 227);
  assert.equal(summary[0].revenue, 227_000);
  // The label shown is whichever spelling most of the orders used.
  assert.equal(summary[0].city, "Gautam Buddha Nagar");
  assert.equal(summary[0].share, 100);
});

test(`[${ZONE}] cities and states still group by name`, () => {
  const row = (city: string, pincode: string, orders: number) => ({
    date: "2026-09-01", state: "Haryana", city, pincode,
    orders, revenue: orders * 1000, cancelled: 0, cancelledRevenue: 0, returned: 0, returnedRevenue: 0,
  });
  // One city spanning two pincodes stays one city.
  const cities = summariseOrderGeo([row("Gurugram", "122001", 10), row("Gurugram", "122002", 5)], "city");
  assert.equal(cities.length, 1);
  assert.equal(cities[0].orders, 15);
});
