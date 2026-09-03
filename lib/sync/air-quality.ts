/**
 * Air quality sync — readings into the store.
 *
 * Orchestration only, in the same shape as the other syncs: the connector
 * fetches and normalises, this writes. Nothing here decides what a reading
 * means, and nothing here joins it to sales; that belongs further along, and
 * only once the relationship has been measured rather than assumed.
 */

import { requireSql } from "@/lib/db/client";
import { upsert } from "@/lib/db/upsert";
import { fetchAirQuality } from "@/lib/connectors/air-quality";

export type AirQualitySyncResult = {
  rowsWritten: number;
  zones: number;
  warnings: string[];
};

export async function syncAirQuality(startDate: string, endDate: string): Promise<AirQualitySyncResult> {
  const sql = requireSql();
  const { rows, failures } = await fetchAirQuality(startDate, endDate);

  if (rows.length === 0) {
    return { rowsWritten: 0, zones: 0, warnings: failures };
  }

  const rowsWritten = await upsert(sql, {
    table: "air_quality_daily",
    columns: ["date", "zone", "state", "pm25_mean", "pm25_peak", "pm10_mean", "category"],
    conflict: ["date", "zone"],
    rows: rows.map((row) => [
      row.date, row.zone, row.state, row.pm25Mean, row.pm25Peak, row.pm10Mean, row.category,
    ]),
  });

  return {
    rowsWritten,
    zones: new Set(rows.map((row) => row.zone)).size,
    warnings: failures,
  };
}
