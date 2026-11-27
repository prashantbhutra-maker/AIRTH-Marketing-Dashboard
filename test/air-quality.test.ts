/**
 * Air quality summarisation.
 *
 * These numbers sit next to sales figures and are meant to explain them, so
 * the failure that matters is a plausible wrong one: a zone with no readings
 * appearing to have clean air, a single bad day promoting a clean city to the
 * top of a media-planning table, or a missing day silently averaged away.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isUnhealthy,
  overallAir,
  summariseZones,
  zoneSeries,
  type AirQualityRow,
} from "../lib/metrics/air-quality.ts";
import { AIR_ZONES, categoryForPm25, zoneForCity } from "../lib/metrics/air-zones.ts";
import { coverageNote, emptyRangeMessage } from "@/lib/metrics/air-quality";
import { readFileSync } from "node:fs";
import {
  zoneEffects,
  type ZoneDayOrders,
  type ZoneReading,
} from "../lib/insights/external-signals.ts";

const ZONE = process.env.TZ ?? "(unset)";

const mk = (
  date: string, zone: string, pm25: number | null, peak: number | null = null, state = "X",
): AirQualityRow => ({
  date, zone, state,
  pm25Mean: pm25,
  pm25Peak: peak ?? (pm25 === null ? null : pm25 * 1.3),
  pm10Mean: null,
  category: categoryForPm25(pm25),
});

test(`[${ZONE}] zones rank on the range mean, not the latest day`, () => {
  // A clean city having one bad day must not top a table someone uses to
  // decide where to spend media money.
  const rows = [
    mk("2026-01-01", "Delhi", 180), mk("2026-01-02", "Delhi", 200), mk("2026-01-03", "Delhi", 160),
    mk("2026-01-01", "Kochi", 20), mk("2026-01-02", "Kochi", 22), mk("2026-01-03", "Kochi", 240),
  ];
  const zones = summariseZones(rows);
  assert.equal(zones[0].zone, "Delhi", "Delhi averages far worse and must rank first");
  assert.equal(zones[1].zone, "Kochi");
  assert.equal(zones[1].worstDay?.pm25, 240, "the bad day is still reported");
  assert.equal(zones[1].worstDay?.date, "2026-01-03");
});

test(`[${ZONE}] a zone with no usable readings sorts last, not cleanest`, () => {
  // null must never be read as zero. A broken connector would otherwise make
  // a city look like the cleanest air in India.
  const zones = summariseZones([
    mk("2026-01-01", "Broken", null), mk("2026-01-02", "Broken", null),
    mk("2026-01-01", "Kochi", 20),
  ]);
  assert.equal(zones.at(-1)?.zone, "Broken");
  assert.equal(zones.at(-1)?.pm25Mean, null);
  assert.equal(overallAir(zones).cleanest?.zone, "Kochi", "cleanest must be a measured zone");
});

test(`[${ZONE}] nulls are skipped rather than counted as zero`, () => {
  const [zone] = summariseZones([
    mk("2026-01-01", "Delhi", 100), mk("2026-01-02", "Delhi", null), mk("2026-01-03", "Delhi", 200),
  ]);
  assert.equal(zone.pm25Mean, 150, "mean of 100 and 200, not of 100, 0 and 200");
  assert.equal(zone.days, 3, "the missing day is still a day in the range");
});

test(`[${ZONE}] CPCB bands and the unhealthy threshold agree`, () => {
  assert.equal(categoryForPm25(30), "Good");
  assert.equal(categoryForPm25(60), "Satisfactory");
  assert.equal(categoryForPm25(90), "Moderate");
  assert.equal(categoryForPm25(120), "Poor");
  assert.equal(categoryForPm25(250), "Very Poor");
  assert.equal(categoryForPm25(251), "Severe");
  // Poor is where CPCB says most people notice discomfort.
  assert.equal(isUnhealthy("Moderate"), false);
  assert.equal(isUnhealthy("Poor"), true);
  assert.equal(isUnhealthy("Severe"), true);
  assert.equal(isUnhealthy(null), false);
});

test(`[${ZONE}] unhealthy days are counted against days with a reading`, () => {
  const [zone] = summariseZones([
    mk("2026-01-01", "Delhi", 200), // Very Poor
    mk("2026-01-02", "Delhi", 95),  // Poor
    mk("2026-01-03", "Delhi", 40),  // Satisfactory
    mk("2026-01-04", "Delhi", null),
  ]);
  assert.equal(zone.unhealthyDays, 2);
  assert.equal(zone.days, 4);
  assert.equal(zone.byCategory["Very Poor"], 1);
  assert.equal(zone.byCategory["Poor"], 1);
});

test(`[${ZONE}] the latest reading is the newest date, not the last row`, () => {
  // Rows arrive ordered, but a summary that trusted arrival order would show
  // a stale day as "now" the moment a backfill wrote out of sequence.
  const [zone] = summariseZones([
    mk("2026-01-03", "Delhi", 300), mk("2026-01-01", "Delhi", 100), mk("2026-01-02", "Delhi", 200),
  ]);
  assert.equal(zone.latest?.date, "2026-01-03");
  assert.equal(zone.latest?.pm25, 300);
  assert.equal(zone.latest?.category, "Severe");
});

test(`[${ZONE}] peak is the highest hourly peak, not the highest mean`, () => {
  const [zone] = summariseZones([mk("2026-01-01", "Delhi", 100, 400), mk("2026-01-02", "Delhi", 300, 310)]);
  assert.equal(zone.peak, 400);
  assert.equal(zone.worstDay?.pm25, 300, "worst day is still measured on the mean");
});

test(`[${ZONE}] overall counts zones averaging Poor or worse`, () => {
  const zones = summariseZones([
    mk("2026-01-01", "Delhi", 200), mk("2026-01-01", "Ghaziabad", 130),
    mk("2026-01-01", "Pune", 70), mk("2026-01-01", "Kochi", 20),
  ]);
  const overall = overallAir(zones);
  assert.equal(overall.zones, 4);
  assert.equal(overall.unhealthyZones, 2, "Delhi and Ghaziabad are above 90");
  assert.equal(overall.worst?.zone, "Delhi");
  assert.equal(overall.cleanest?.zone, "Kochi");
});

test(`[${ZONE}] a zone series is ordered by date and keeps its gaps visible`, () => {
  const series = zoneSeries([
    mk("2026-01-03", "Delhi", 300), mk("2026-01-01", "Delhi", 100),
    mk("2026-01-02", "Mumbai", 50),
  ], "Delhi");
  assert.deepEqual(series.map((row) => row.date), ["2026-01-01", "2026-01-03"]);
  assert.equal(series.length, 2, "Mumbai must not leak into Delhi's series");
});

test(`[${ZONE}] the four added zones resolve from their order cities`, () => {
  // Added because orders arrive from these states. If the city mapping is
  // wrong the readings are collected and then never matched to a sale.
  for (const [city, expected] of [
    ["Ludhiana", "Ludhiana"], ["Amritsar", "Ludhiana"],
    ["Bhubaneswar", "Bhubaneswar"], ["Guwahati", "Guwahati"],
    ["Panaji", "Panaji"], ["Margao", "Panaji"],
  ] as const) {
    assert.equal(zoneForCity(city)?.zone, expected, `${city} should map to ${expected}`);
  }
});

test(`[${ZONE}] every zone has usable coordinates and a non-empty city list`, () => {
  for (const zone of AIR_ZONES) {
    assert.ok(zone.cities.length > 0, `${zone.zone} has no cities and can never match an order`);
    assert.ok(zone.latitude > 6 && zone.latitude < 38, `${zone.zone} latitude is outside India`);
    assert.ok(zone.longitude > 68 && zone.longitude < 98, `${zone.zone} longitude is outside India`);
  }
});

test(`[${ZONE}] no two zones share a name`, () => {
  // The name is the primary key in air_quality_daily, so a duplicate would
  // silently overwrite one zone's readings with another's.
  const names = AIR_ZONES.map((zone) => zone.zone);
  assert.equal(new Set(names).size, names.length);
});

test(`[${ZONE}] the zone effect is judged inside each calendar month, not across the year`, () => {
  // The control that makes the whole measurement meaningful, and it could not
  // be tested until the computation was separated from its database read.
  //
  // Here air and orders both rise from June to December and have no
  // relationship at all inside any single month. Compared across the year that
  // reads as a strong effect; compared within each month it reads as nothing,
  // which is the truth.
  const readings: ZoneReading[] = [];
  const orders: ZoneDayOrders[] = [];
  for (let month = 6; month <= 12; month++) {
    for (let day = 1; day <= 28; day++) {
      const date = `2025-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      // Season: both climb together through the year.
      const seasonAir = month * 10;
      const seasonOrders = month * 4;
      // Within the month the two are independent by construction: the air is
      // worse in the first fortnight, and the busy days are the even ones, so
      // exactly half of each fortnight is busy.
      readings.push({ date, zone: "Delhi", pm25: seasonAir + (day <= 14 ? 20 : 0) });
      orders.push({ date, zone: "Delhi", orders: seasonOrders + (day % 2 === 0 ? 8 : 0) });
    }
  }

  const effect = zoneEffects(orders, readings).get("Delhi");
  assert.ok(effect, "the zone has enough days to be measured");
  assert.ok(
    Math.abs(effect.z) < 2,
    `a seasonal trend must not read as an effect — got z = ${effect.z.toFixed(2)}`,
  );
});

test(`[${ZONE}] a real within-month effect is still found`, () => {
  // The other direction, so the test above cannot be satisfied by a function
  // that always reports nothing.
  const readings: ZoneReading[] = [];
  const orders: ZoneDayOrders[] = [];
  for (let month = 1; month <= 12; month++) {
    for (let day = 1; day <= 28; day++) {
      const date = `2025-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const bad = day % 2 === 1;
      readings.push({ date, zone: "Delhi", pm25: bad ? 180 : 40 });
      orders.push({ date, zone: "Delhi", orders: bad ? 30 : 10 });
    }
  }

  const effect = zoneEffects(orders, readings).get("Delhi");
  assert.ok(effect, "the zone has enough days to be measured");
  assert.ok(effect.gapPoints > 50, `expected a large gap, got ${effect.gapPoints.toFixed(1)}`);
  assert.ok(effect.z > 2, `expected it to clear the bar, got z = ${effect.z.toFixed(2)}`);
});

// ---------------------------------------------------------------------------
// The blank screen of 27 November 2026.
//
// Collection stopped on 12 November when the scheduled sync stopped completing,
// and the week on screen had no rows. The screen said no readings were stored
// and recommended a backfill, while 834 days were stored; it had thrown the
// coverage away the moment the range came back empty.
// ---------------------------------------------------------------------------

const PRODUCTION_COVERAGE = { first: "2024-08-01", last: "2026-11-12", days: 834 };

test(`[${ZONE}] an empty range says what is stored and why it is empty, and never calls it clean air`, () => {
  const week = emptyRangeMessage(PRODUCTION_COVERAGE, "2026-11-21", "2026-11-27", "2026-11-27");
  assert.match(week, /834 days of readings are stored, 1 Aug 2024 to 12 Nov 2026/, "what is stored, by date");
  assert.match(week, /newest reading is 15 days old/, "how stale it is");
  assert.match(week, /missing data, not clean air/, "and what the absence means");
  assert.match(week, /backfill from Maintenance/, "with the remedy for the days the schedule will not reach");
  assert.ok(!/stored at all/.test(week), "it must not claim nothing is stored");

  assert.match(emptyRangeMessage(null, "2026-11-21", "2026-11-27", "2026-11-27"),
    /No PM2\.5 readings are stored at all/, "with nothing stored, the old message is the right one");
  assert.match(emptyRangeMessage(PRODUCTION_COVERAGE, "2024-01-01", "2024-01-31", "2026-11-27"),
    /ends before the first of them/, "a range before history began is told so");
  assert.match(emptyRangeMessage(PRODUCTION_COVERAGE, "2026-10-01", "2026-10-20", "2026-11-27"),
    /gap in collection, not clean air/, "a hole inside the history is a gap, not a quiet fortnight");
  assert.match(emptyRangeMessage(PRODUCTION_COVERAGE, "2026-11-13", "2026-11-13", "2026-11-13"),
    /newest reading is 1 day old/, "singular when it is one day");
});

test(`[${ZONE}] the coverage note says when the newest reading has gone stale`, () => {
  const note = coverageNote(PRODUCTION_COVERAGE, "2026-10-29", "2026-11-27", "2026-11-27");
  assert.match(note, /showing 1 Aug 2024–12 Nov 2026, the only readings stored inside this range/);
  assert.match(note, /newest reading 15 days old/);
  const current = coverageNote({ first: "2024-08-01", last: "2026-11-27", days: 849 }, "2026-11-21", "2026-11-27", "2026-11-27");
  assert.equal(current, "Daily PM2.5 per zone · 849 days stored", "a current series carries no staleness note");
  assert.ok(!/newest reading/.test(coverageNote({ first: "2024-08-01", last: "2026-11-26", days: 848 }, "2026-11-21", "2026-11-27", "2026-11-27")),
    "yesterday's newest reading is normal before the morning sync");
  assert.equal(coverageNote(null, "2026-11-21", "2026-11-27", "2026-11-27"), "Daily PM2.5 per zone");
});

test(`[${ZONE}] the screen keeps the coverage when a range is empty, so the message can say what is stored`, () => {
  const source = readFileSync(new URL("../app/components/sections/air-quality.tsx", import.meta.url), "utf8");
  assert.match(source, /coverage: body\.coverage \?\? null/, "coverage survives an unavailable range");
  assert.match(source, /emptyRangeMessage\(data\.coverage \?\? null, start, end, todayInReportingZone\(\)\)/,
    "and the empty state is written from it, dated in the reporting zone");
  assert.ok(!/No PM2\.5 readings are stored for this date range/.test(source), "the blanket message is gone");
  assert.ok(!/function coverageNote/.test(source), "the note lives where a test can run it");
});
