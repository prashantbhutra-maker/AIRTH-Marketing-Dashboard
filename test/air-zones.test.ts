/**
 * Air quality zones.
 *
 * The mapping from an order's shipping city to the area a reading describes.
 * Getting this wrong attaches the wrong city's air to real orders, and the
 * error is invisible once stored — nothing on the screen would say that the
 * PM2.5 beside Mumbai's orders was measured in Delhi.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AIR_ZONES, categoryForPm25, zoneForCity } from "../lib/metrics/air-zones.ts";

const ZONE = process.env.TZ ?? "(unset)";

test(`[${ZONE}] Delhi's districts collapse to one zone`, () => {
  // Orders split Delhi across eight district rows; they share one atmosphere.
  for (const district of [
    "Delhi", "New Delhi", "New delhi", "South Delhi", "South West Delhi",
    "North West Delhi", "West Delhi", "East Delhi", "Central Delhi",
  ]) {
    assert.equal(zoneForCity(district)?.zone, "Delhi", `${district} should be Delhi`);
  }
});

test(`[${ZONE}] cities the model cannot separate share a zone`, () => {
  // Gurugram, Noida and Faridabad returned identical readings on all 14 days
  // checked. One series, one zone.
  const zone = zoneForCity("Gurgaon")?.zone;
  assert.ok(zone);
  for (const city of ["Gurugram", "Noida", "Gautam Buddha Nagar", "Faridabad"]) {
    assert.equal(zoneForCity(city)?.zone, zone, `${city} shares that reading`);
  }
  // Ghaziabad does differ over the same fortnight, so it must stay apart.
  assert.notEqual(zoneForCity("Ghaziabad")?.zone, zone);
  assert.notEqual(zoneForCity("Delhi")?.zone, zone);
});

test(`[${ZONE}] city aliases reach a zone`, () => {
  assert.equal(zoneForCity("Bangalore")?.zone, "Bengaluru");
  assert.equal(zoneForCity("Bengaluru")?.zone, "Bengaluru");
  assert.equal(zoneForCity("K.V.Rangareddy")?.zone, "Hyderabad");
  assert.equal(zoneForCity("K V Rangareddy")?.zone, "Hyderabad");
});

test(`[${ZONE}] an unmapped city has no reading rather than a wrong one`, () => {
  // Silence is the correct answer. Inventing a coordinate would attach some
  // other city's air to these orders.
  assert.equal(zoneForCity("Kohima"), null);
  assert.equal(zoneForCity(""), null);
  assert.equal(zoneForCity(null), null);
});

test(`[${ZONE}] no city is claimed by two zones`, () => {
  const seen = new Set<string>();
  for (const zone of AIR_ZONES) {
    for (const city of zone.cities) {
      const key = city.toLowerCase();
      assert.ok(!seen.has(key), `${city} is listed under more than one zone`);
      seen.add(key);
    }
  }
});

test(`[${ZONE}] every zone has plausible Indian coordinates`, () => {
  for (const zone of AIR_ZONES) {
    assert.ok(zone.latitude > 6 && zone.latitude < 37, `${zone.zone} latitude is outside India`);
    assert.ok(zone.longitude > 68 && zone.longitude < 98, `${zone.zone} longitude is outside India`);
    assert.ok(zone.cities.length > 0, `${zone.zone} has no cities`);
  }
});

test(`[${ZONE}] PM2.5 bands follow CPCB`, () => {
  assert.equal(categoryForPm25(20), "Good");
  assert.equal(categoryForPm25(45), "Satisfactory");
  assert.equal(categoryForPm25(75), "Moderate");
  assert.equal(categoryForPm25(110), "Poor");
  assert.equal(categoryForPm25(200), "Very Poor");
  assert.equal(categoryForPm25(310), "Severe");
  assert.equal(categoryForPm25(null), null);
});
