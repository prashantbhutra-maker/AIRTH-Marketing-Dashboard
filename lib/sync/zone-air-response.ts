/**
 * Measures how each zone's orders respond to its air, once a day.
 *
 * This used to run on every page load of the spike tracker. It reads the whole
 * of air_quality_daily and the whole of the order geography — unbounded by any
 * date range, because a zone's response is a property measured over years
 * rather than over the days on screen — and then runs 108 statistical tests
 * before the page can render. It was the most expensive thing the dashboard
 * did, it produced the same answer every time, and it ran again for every
 * reader.
 *
 * The inputs change once a day, so this does too. The spike tracker reads the
 * stored row.
 *
 * Nothing about the statistics changes. The same functions do the same work
 * with the same thresholds; only the moment they run has moved.
 */

import { requireSql } from "@/lib/db/client";
import { upsert } from "@/lib/db/upsert";
import { airQuality, ordersByZone } from "@/lib/sources/postgres";
import { AIR_ZONES } from "@/lib/metrics/air-zones";
import { leadLagByZone } from "@/lib/insights/aqi-lead-lag";
import { zoneEffects } from "@/lib/insights/external-signals";
import { today } from "@/lib/metrics/range";

export type ZoneAirResponseResult = {
  rowsWritten: number;
  zonesMeasured: number;
  zonesWithLead: number;
  measuredThrough: string;
  warnings: string[];
};

/**
 * The earliest date worth asking for.
 *
 * A literal rather than a lookup: the measurement wants everything stored, and
 * asking the database for its own minimum date would be an extra round trip to
 * learn something no query needs to know.
 */
const FROM_THE_BEGINNING = "2000-01-01";

export async function syncZoneAirResponse(requested: string): Promise<ZoneAirResponseResult> {
  const sql = requireSql();
  const warnings: string[] = [];

  // Never past today. Maintenance passes the last day of the chosen month,
  // which for the current month is a date that has not happened — and the
  // stored row would then claim to cover days nobody has data for.
  const now = today();
  const through = requested && requested < now ? requested : now;

  const [air, orders] = await Promise.all([
    airQuality(FROM_THE_BEGINNING, through),
    ordersByZone(
      FROM_THE_BEGINNING,
      through,
      AIR_ZONES.map((zone) => ({ zone: zone.zone, cities: zone.cities })),
    ),
  ]);

  const readings = air.rows
    .filter((row) => row.pm25Mean !== null)
    .map((row) => ({ date: row.date, zone: row.zone, pm25: row.pm25Mean as number }));
  const zoneDays = orders.map((row) => ({ date: row.date, zone: row.zone, orders: row.orders }));

  if (readings.length === 0 || zoneDays.length === 0) {
    // Not an error. A fresh database, or one whose air backfill has not run
    // yet, has nothing to measure — and writing a table of zeroes would state
    // "no relationship" where the honest answer is "not yet known".
    warnings.push(
      readings.length === 0
        ? "No air-quality readings stored, so no zone response could be measured."
        : "No zone order history stored, so no zone response could be measured.",
    );
    return {
      rowsWritten: 0, zonesMeasured: 0, zonesWithLead: 0, measuredThrough: through, warnings,
    };
  }

  // Both measurements from the same two inputs, in the same run, so the row
  // cannot hold a same-day figure that saw more days than its lag figure did.
  const effects = zoneEffects(zoneDays, readings);
  const leads = leadLagByZone(zoneDays, readings);

  const zones = new Set([...effects.keys(), ...leads.keys()]);
  const rowsWritten = await upsert(sql, {
    table: "zone_air_response",
    columns: [
      "zone", "gap_points", "z", "observations",
      "lag", "lag_gap_points", "lag_z", "lag_observations", "lags_searched",
      "measured_through",
    ],
    conflict: ["zone"],
    touchColumn: "computed_at",
    rows: [...zones].map((zone) => {
      const effect = effects.get(zone);
      const lead = leads.get(zone);
      return [
        zone,
        effect?.gapPoints ?? 0,
        effect?.z ?? 0,
        effect?.observations ?? 0,
        // Null rather than zero where no lag cleared the corrected bar. Zero is
        // a real answer — "responds the same day" — and most zones have no
        // measurable lead at all.
        lead?.lag ?? null,
        lead?.gapPoints ?? null,
        lead?.z ?? null,
        lead?.observations ?? null,
        lead?.lagsSearched ?? null,
        through,
      ];
    }),
  });

  return {
    rowsWritten,
    zonesMeasured: effects.size,
    zonesWithLead: leads.size,
    measuredThrough: through,
    warnings,
  };
}
