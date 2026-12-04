/**
 * Read-only: what GA4 reports for a range, beside what the store holds.
 *
 * The GA4 service account's key is a Vercel Secret, so GA4's history can only
 * be read from here. Every existing path that reads it goes on to write; this
 * one ends at the comparison. It runs the same three reports through the same
 * connector as a repair, and applies the same checks, so `problems` is exactly
 * what would make a GA4 repair of this range refuse.
 *
 * Nothing here writes: three GA4 runReport calls and one SELECT. Aggregates
 * only — no visitor data, no property id, no credential is returned.
 */

import { requireSql } from "@/lib/db/client";
import * as ga4 from "@/lib/connectors/ga4";
import { canonicalCity, canonicalState } from "@/lib/metrics/place";
import { datesBetween, ga4RepairProblems, readGa4Range } from "@/lib/sync/analytics";

export async function ga4Check(startDate: string, endDate: string) {
  const quality: ga4.ReportQuality[] = [];
  const [daily, geo, traffic] = await Promise.allSettled([
    ga4.fetchSessionsDaily(startDate, endDate, quality),
    ga4.fetchGeoSessions(startDate, endDate, quality),
    ga4.fetchTrafficSessions(startDate, endDate, quality),
  ]);
  const stored = await readGa4Range(requireSql(), startDate, endDate);

  const value = <T>(result: PromiseSettledResult<T[]>): T[] => (result.status === "fulfilled" ? result.value : []);
  const sessions = (rows: Array<{ date: string; sessions: number }>, date: string) =>
    rows.reduce((sum, row) => (row.date === date ? sum + row.sessions : sum), 0);
  // The rows a repair would store: places collapse across countries, as the sync does.
  const places = new Set(value(geo).map((row) => `${row.date}|${canonicalState(row.state)}|${canonicalCity(row.city)}`));
  const visits = new Set(value(traffic).map((row) => `${row.date}|${row.source}|${row.medium}|${row.campaign}|${row.landingPage}`));
  const count = (keys: Set<string>, date: string) => [...keys].filter((key) => key.startsWith(`${date}|`)).length;

  return {
    range: { start: startDate, end: endDate },
    /** Empty means a guarded repair of exactly this range would be allowed to write. */
    problems: ga4RepairProblems({ daily, geo, traffic, quality }, startDate, endDate),
    quality,
    days: datesBetween(startDate, endDate).map((date) => {
      const day = value(daily).find((row) => row.date === date);
      const held = stored.find((row) => row.date === date);
      return {
        date,
        ga4: {
          sessions: day?.sessions ?? null, users: day?.users ?? null, newUsers: day?.newUsers ?? null,
          views: day?.views ?? null, engaged: day?.engaged ?? null,
          geography: sessions(value(geo), date), traffic: sessions(value(traffic), date),
          geographyRows: count(places, date), trafficRows: count(visits, date),
        },
        stored: { sessions: held?.daily ?? 0, geography: held?.geography ?? 0, traffic: held?.traffic ?? 0 },
      };
    }),
  };
}
