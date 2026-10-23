/**
 * Dropping a city from the response must not change the screen.
 *
 * The geography endpoint stopped sending every city GA4 names — about 2,400
 * over ninety days, 297KB, for a screen that shows twelve rows. That is only
 * safe if the cities it drops could not have affected anything, and "could not
 * have" is a claim worth testing rather than reasoning about: get it wrong and
 * a panel quietly empties, which is exactly the kind of failure this dashboard
 * has shipped before.
 *
 * So the test runs the three things the screen actually does — the top-twelve
 * revenue table, scalingCandidates and underperformers — over the full list and
 * over the trimmed one, and requires identical output.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { summariseGeo, scalingCandidates, underperformers } from "../lib/metrics/geo.ts";
import type { GeoRow } from "../lib/dashboard/types.ts";

const ZONE = process.env.TZ ?? "(unset)";

/** The filter as app/api/metrics/geo/route.ts applies it. */
const CARRIES_NOTHING = 100;
const TABLE_ROWS = 24;
const trim = (cities: ReturnType<typeof summariseGeo>) =>
  cities.filter(
    (city, rank) => rank < TABLE_ROWS || city.sessions >= CARRIES_NOTHING || city.orders > 0,
  );

/** A realistic shape: a few big cities, and a very long tail of near-nothing. */
function townsAndCities(): GeoRow[] {
  const rows: GeoRow[] = [];
  const push = (city: string, state: string, sessions: number, orders: number, revenue: number) =>
    rows.push({ date: "2026-10-01", state, city, sessions, orders, revenue });

  // Real cities: traffic and sales.
  push("Mumbai", "Maharashtra", 4000, 120, 420000);
  push("Delhi", "Delhi", 3500, 90, 310000);
  push("Bengaluru", "Karnataka", 3000, 110, 390000);
  // Converts far above average, enough sessions to qualify.
  push("Pune", "Maharashtra", 900, 60, 210000);
  // Heavy traffic, almost no orders — the underperformer the screen exists for.
  push("Jaipur", "Rajasthan", 2600, 3, 9000);
  // Just above the floor, no orders: must survive the trim.
  push("Kochi", "Kerala", 300, 0, 0);
  // The long tail: a handful of sessions, nothing bought.
  for (let i = 0; i < 2000; i++) push(`Town${i}`, "Bihar", 1 + (i % 40), 0, 0);
  // A tiny town that did sell something — few sessions, so only `orders`
  // keeps it, and it must be kept.
  push("Tinytown", "Assam", 4, 2, 15000);
  return rows;
}

test(`[${ZONE}] the trim removes most of the list`, () => {
  const all = summariseGeo(townsAndCities(), "city");
  const kept = trim(all);
  assert.ok(all.length > 1500, `expected a long tail, got ${all.length}`);
  assert.ok(kept.length < all.length / 10, `expected a big cut, kept ${kept.length} of ${all.length}`);
});

test(`[${ZONE}] the top-twelve revenue table is identical`, () => {
  const all = summariseGeo(townsAndCities(), "city");
  assert.deepEqual(trim(all).slice(0, 12), all.slice(0, 12));
});

test(`[${ZONE}] both derived panels are identical`, () => {
  const all = summariseGeo(townsAndCities(), "city");
  const kept = trim(all);
  assert.deepEqual(scalingCandidates(kept), scalingCandidates(all), "scaling candidates");
  assert.deepEqual(underperformers(kept), underperformers(all), "underperformers");
});

test(`[${ZONE}] a city that sold anything is kept however little traffic it had`, () => {
  // The case a top-N by revenue would have been fine with and a top-N by
  // sessions would have destroyed — and the reason the filter tests both.
  const kept = trim(summariseGeo(townsAndCities(), "city"));
  assert.ok(kept.some((city) => city.city === "Tinytown"), "a 4-session city with two orders must survive");
  assert.ok(kept.some((city) => city.city === "Jaipur"), "the high-traffic non-converter must survive");
  assert.ok(kept.some((city) => city.city === "Kochi"), "a city just above the floor must survive");
});

test(`[${ZONE}] the panels still work if the threshold is lowered to the floor`, () => {
  // The margin exists because these callers may lower minSessions. At the
  // floor itself the two lists must still agree; below it they legitimately
  // cannot, which is why the floor is 100 and their default is 250.
  const all = summariseGeo(townsAndCities(), "city");
  const kept = trim(all);
  assert.deepEqual(
    scalingCandidates(kept, CARRIES_NOTHING),
    scalingCandidates(all, CARRIES_NOTHING),
  );
  assert.deepEqual(
    underperformers(kept, CARRIES_NOTHING),
    underperformers(all, CARRIES_NOTHING),
  );
});
