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
 * The consumers changed under T-22. The screen used to show a revenue table
 * and two panels ranked on conversion rate per city; that rate is withheld now
 * (lib/metrics/geo.ts) and the panels are gone. What reads this list today is
 * a delivery table ranked by revenue and a visitor list ranked by sessions.
 *
 * Re-pointing these assertions was not bookkeeping. The first version of the
 * change left `scalingCandidates` and `underperformers` as stubs returning [],
 * and the old assertions compared two empty arrays and passed — a test that
 * had stopped testing. Worse, the new visitor list ranks by sessions while the
 * trim kept the head by revenue, so a city with a few sessions and no sales
 * could be dropped from a list it belonged in. That is the regression below.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { summariseGeo, conversionRate, PLACE_CVR_WITHHELD } from "../lib/metrics/geo.ts";
import type { GeoRow } from "../lib/dashboard/types.ts";

const ZONE = process.env.TZ ?? "(unset)";

/** The filter as app/api/metrics/geo/route.ts applies it, both orderings. */
const CARRIES_NOTHING = 100;
const TABLE_ROWS = 24;
function trim(cities: ReturnType<typeof summariseGeo>) {
  const headBySessions = new Set(
    [...cities].sort((a, b) => b.sessions - a.sessions).slice(0, TABLE_ROWS),
  );
  return cities.filter(
    (city, rank) =>
      rank < TABLE_ROWS ||
      headBySessions.has(city) ||
      city.sessions >= CARRIES_NOTHING ||
      city.orders > 0,
  );
}

/** The two lists the screen builds, as app/components/sections/conversion.tsx builds them. */
const deliveryTable = (cities: ReturnType<typeof summariseGeo>) =>
  cities.filter((city) => city.orders > 0).slice(0, 12);
const visitorList = (cities: ReturnType<typeof summariseGeo>) =>
  [...cities].filter((city) => city.sessions > 0).sort((a, b) => b.sessions - a.sessions).slice(0, 12);

/** A realistic shape: a few big cities, and a very long tail of near-nothing. */
function townsAndCities(): GeoRow[] {
  const rows: GeoRow[] = [];
  const push = (city: string, state: string, sessions: number, orders: number, revenue: number) =>
    rows.push({ date: "2026-10-01", state, city, sessions, orders, revenue });

  push("Mumbai", "Maharashtra", 4000, 120, 420000);
  push("Delhi", "Delhi", 3500, 90, 310000);
  push("Bengaluru", "Karnataka", 3000, 110, 390000);
  push("Pune", "Maharashtra", 900, 60, 210000);
  // Heavy traffic, almost no orders.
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

/**
 * A thin range: nothing clears the session floor, so the trim's floor rule
 * saves nothing and only the two heads do. This is the shape that exposed the
 * visitor-list regression, and it is an ordinary single quiet day.
 */
function oneQuietDay(): GeoRow[] {
  const rows: GeoRow[] = [];
  // Three cities that sold, with very little traffic each.
  rows.push({ date: "2026-10-01", state: "Delhi", city: "Delhi", sessions: 9, orders: 2, revenue: 7000 });
  rows.push({ date: "2026-10-01", state: "Maharashtra", city: "Mumbai", sessions: 7, orders: 1, revenue: 3500 });
  rows.push({ date: "2026-10-01", state: "Karnataka", city: "Bengaluru", sessions: 5, orders: 1, revenue: 3200 });
  // Forty quiet towns, none buying, none near the floor.
  for (let i = 0; i < 40; i++) {
    rows.push({ date: "2026-10-01", state: "Bihar", city: `Town${i}`, sessions: 5 + (i % 7), orders: 0, revenue: 0 });
  }
  // The twelve busiest browsing towns, appended LAST and deliberately so.
  //
  // Every zero-revenue city ties on the revenue sort, which is stable, so
  // insertion order decides their rank. Appending these at the end puts them
  // past rank 24 while their session counts make them the whole visitor list —
  // which is precisely the arrangement a head kept by revenue alone discards.
  // An earlier version of this fixture had only forty towns in descending
  // session order, so the visitor head sat inside the first 24 by accident and
  // the test passed against the bug it was written for.
  for (let i = 0; i < 12; i++) {
    rows.push({ date: "2026-10-01", state: "Assam", city: `Busy${i}`, sessions: 99 - i, orders: 0, revenue: 0 });
  }
  return rows;
}

test(`[${ZONE}] the trim removes most of the list`, () => {
  const all = summariseGeo(townsAndCities(), "city");
  const kept = trim(all);
  assert.ok(all.length > 1500, `expected a long tail, got ${all.length}`);
  assert.ok(kept.length < all.length / 10, `expected a big cut, kept ${kept.length} of ${all.length}`);
});

test(`[${ZONE}] the delivery table is identical over the trimmed list`, () => {
  const all = summariseGeo(townsAndCities(), "city");
  assert.deepEqual(deliveryTable(trim(all)), deliveryTable(all));
});

test(`[${ZONE}] the visitor list is identical over the trimmed list`, () => {
  const all = summariseGeo(townsAndCities(), "city");
  assert.deepEqual(visitorList(trim(all)), visitorList(all));
});

test(`[${ZONE}] the visitor list survives a range where nothing clears the floor`, () => {
  // The regression: ranked by revenue, every one of these browsing towns sorts
  // below the three that sold, so a head kept by revenue alone drops the cities
  // that are the entire visitor list.
  const all = summariseGeo(oneQuietDay(), "city");
  assert.ok(
    all.every((city) => city.sessions < CARRIES_NOTHING),
    "this fixture is only meaningful while no city clears the floor",
  );
  assert.deepEqual(
    visitorList(trim(all)), visitorList(all),
    "a city with a few sessions and no sales still belongs in the visitor list",
  );
  assert.equal(visitorList(all)[0].city, "Busy0", "and the top of that list is one of them");
});

test(`[${ZONE}] a city that sold anything is kept however little traffic it had`, () => {
  const kept = trim(summariseGeo(townsAndCities(), "city"));
  assert.ok(kept.some((city) => city.city === "Tinytown"), "a 4-session city with two orders must survive");
  assert.ok(kept.some((city) => city.city === "Jaipur"), "the high-traffic non-converter must survive");
  assert.ok(kept.some((city) => city.city === "Kochi"), "a city just above the floor must survive");
});

// ------------------------------------------------- the withheld rate (T-22)

test(`[${ZONE}] no place carries a conversion rate`, () => {
  const cities = summariseGeo(townsAndCities(), "city");
  const states = summariseGeo(townsAndCities(), "state");
  assert.ok(cities.length > 0 && states.length > 0);
  assert.ok(
    [...cities, ...states].every((place) => place.cvr === null),
    "orders are keyed by delivery address and sessions by visitor location, so there is no rate",
  );
  assert.ok(PLACE_CVR_WITHHELD.length > 0, "and a screen has something to say about why");
});

test(`[${ZONE}] AOV survives, because it divides a place by itself`, () => {
  const cities = summariseGeo(townsAndCities(), "city");
  const mumbai = cities.find((city) => city.city === "Mumbai")!;
  assert.equal(mumbai.aov, 420000 / 120, "revenue over that same city's orders, one source, one address");
  const kochi = cities.find((city) => city.city === "Kochi")!;
  assert.equal(kochi.aov, 0, "and no orders means no average, not a division by zero");
});

test(`[${ZONE}] an impossible conversion rate is never a number`, () => {
  // The four that were on screen. Every one of them is a place that received
  // more parcels than it generated attributable sessions.
  assert.equal(conversionRate(79, 26), null, "New Delhi read 303.8%");
  assert.equal(conversionRate(7, 2), null, "Jhajjar read 350.0%");
  assert.equal(conversionRate(2, 1), null, "Hardoi read 200.0%");
  assert.equal(conversionRate(141, 0), null, "South West Delhi had 141 orders and no sessions");

  // A rate that is possible still comes through, so the guard is not a mute.
  assert.equal(conversionRate(1, 4), 25);
  assert.equal(conversionRate(0, 500), 0, "no orders is a real zero, not an absence");
  assert.equal(conversionRate(5, 5), 100, "exactly 100% is possible, if absurd, and is not withheld");

  // Garbage in is not a rate either.
  assert.equal(conversionRate(Number.NaN, 10), null);
  assert.equal(conversionRate(10, Number.NaN), null);
  assert.equal(conversionRate(1, -5), null);
});

test(`[${ZONE}] two places that collide under a space separator stay apart`, () => {
  // The group key joins state and city. With a space, these two distinct
  // places produce the identical key "Delhi<space>Division North" and merge
  // into one row, taking each other's orders with them.
  //
  // The original separator was a literal NUL byte, which cannot occur in a
  // place name — and which made git treat lib/metrics/geo.ts as binary, so
  // this module went unreviewed. Reading the file in a terminal renders the
  // byte as nothing, so it was retyped as a space and the guarantee was lost
  // silently. It is an escape now: same key, reviewable file.
  const rows: GeoRow[] = [
    { date: "2026-10-01", state: "Delhi", city: "Division North", sessions: 10, orders: 1, revenue: 1000 },
    { date: "2026-10-01", state: "Delhi Division", city: "North", sessions: 20, orders: 3, revenue: 9000 },
  ];
  const cities = summariseGeo(rows, "city");
  assert.equal(cities.length, 2, "two different places must not share a row");
  assert.deepEqual(
    cities.map((c) => [c.state, c.city, c.orders]).sort(),
    [["Delhi Division", "North", 3], ["Delhi", "Division North", 1]].sort(),
  );
});
