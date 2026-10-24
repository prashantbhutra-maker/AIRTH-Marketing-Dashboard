/**
 * Where dashboard data comes from.
 *
 * Postgres. That is the whole answer, and it is deliberate.
 *
 * This layer used to prefer Postgres and fall back to the Apps Script web app
 * for anything not yet migrated, which was the right shape while five
 * platforms were being ported one at a time. Every connector now writes to
 * Postgres, so the fallback had stopped being a safety net and become a
 * liability: a second system to keep alive, two more credentials to rotate,
 * and — because it fired whenever a table was merely empty — a network round
 * trip on precisely the path that was already failing.
 *
 * Removing it also removes a way to be wrong. A fallback masks a broken
 * database read as a slow one, and reports the second source's emptiness as
 * though it were the first's. Now a failed read throws, the route turns it
 * into an error the screen can show, and an empty result means exactly one
 * thing: nothing has been synced for that range.
 */

import type {
  CampaignRow,
  Day,
  GeoRow,
  GeoSummary,
  NewsItem,
  Realtime,
  SourceStatus,
  TrafficRow,
} from "@/lib/dashboard/types";
import { databaseConfigured } from "@/lib/db/client";
import * as postgres from "./postgres";

export type SourceName = "postgres" | "none";

export type Sourced<T> = {
  value: T;
  /** Which backend actually answered. Surfaced on the Data health screen. */
  from: SourceName;
};

/**
 * Fails loudly when there is no database.
 *
 * Without a second source this is not a degraded mode, it is a broken
 * install — and an empty dashboard would misreport it as a quiet week.
 */
function requireDatabase(): void {
  if (!databaseConfigured()) {
    throw new Error(
      "DATABASE_URL is not configured. Every dataset is read from Postgres; there is no fallback source.",
    );
  }
}

/**
 * Tags a result with where it came from.
 *
 * "none" means the query succeeded and returned nothing, which is different
 * from a failure — failures throw from here and are rendered as errors.
 */
function sourced<T>(value: T, isEmpty: (value: T) => boolean): Sourced<T> {
  return { value, from: isEmpty(value) ? "none" : "postgres" };
}

const emptyArray = (value: unknown[]) => value.length === 0;

/** Daily rollup — the series every chart and metric card is built from. */
export async function getDaily(days: number): Promise<Sourced<Day[]>> {
  requireDatabase();
  return sourced(await postgres.daily(days), emptyArray);
}

/**
 * Live counters. Deliberately separate from getDaily: this changes every few
 * seconds and is tiny, while the daily series changes once a day and is large.
 * Serving them from one endpoint is what made the old dashboard re-download two
 * years of history every ten seconds.
 */
export async function getRealtime(): Promise<Sourced<Realtime | undefined>> {
  requireDatabase();
  return sourced(await postgres.realtime(), (value) => value === undefined);
}

export async function getSourceStatus(): Promise<Sourced<SourceStatus[]>> {
  requireDatabase();
  return sourced(await postgres.sourceStatus(), emptyArray);
}

/**
 * The datasets below return an empty array rather than throwing.
 *
 * They each drive one panel, and a missing panel should not take the whole
 * screen down — unlike the daily series above, which every chart is built
 * from and whose absence has to be reported.
 */

export async function getGeo(start: string, end: string): Promise<GeoRow[]> {
  if (!databaseConfigured()) return [];
  try {
    return await postgres.geo(start, end);
  } catch (error) {
    console.error("[sources] geo read failed:", error);
    return [];
  }
}

/**
 * The same geography, rolled up by place in the database.
 *
 * Separate from getGeo rather than replacing it: the spike screen filters
 * those rows by date, so the per-date shape still has a reader. This one is
 * for the screens that group by place and discard the date.
 *
 * Degrades the same way — an empty result rather than a thrown error, because
 * geography missing takes a panel away and should not take the screen down.
 */
export async function getGeoByPlace(
  start: string,
  end: string,
): Promise<{ cities: GeoSummary[]; states: GeoSummary[] }> {
  if (!databaseConfigured()) return { cities: [], states: [] };
  try {
    return await postgres.geoByPlace(start, end);
  } catch (error) {
    console.error("[sources] geo rollup read failed:", error);
    return { cities: [], states: [] };
  }
}

/**
 * The stored extent, or null when it cannot be read.
 *
 * Null rather than a guess: the caller uses this to decide how far back to
 * ask, and a wrong answer here is what produced the widening loop.
 */
export async function getDailyExtent(): Promise<{ from: string; to: string } | null> {
  if (!databaseConfigured()) return null;
  try {
    return await postgres.dailyExtent();
  } catch (error) {
    console.error("[sources] daily extent read failed:", error);
    return null;
  }
}

export async function getCampaigns(start: string, end: string): Promise<CampaignRow[]> {
  if (!databaseConfigured()) return [];
  try {
    return await postgres.campaigns(start, end);
  } catch (error) {
    console.error("[sources] campaign read failed:", error);
    return [];
  }
}

export async function getTraffic(start: string, end: string): Promise<TrafficRow[]> {
  if (!databaseConfigured()) return [];
  try {
    return await postgres.traffic(start, end);
  } catch (error) {
    console.error("[sources] traffic read failed:", error);
    return [];
  }
}

export async function getNews(limit = 20): Promise<NewsItem[]> {
  if (!databaseConfigured()) return [];
  try {
    return await postgres.news(limit);
  } catch (error) {
    console.error("[sources] news read failed:", error);
    return [];
  }
}
