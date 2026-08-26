/**
 * Where dashboard data comes from.
 *
 * The migration off Apps Script cannot be a single cutover — five platforms move
 * at different speeds, and the team needs a working dashboard the whole time.
 * So reads go through this layer, which prefers Postgres for any dataset that
 * has been migrated and silently falls back to the Apps Script endpoint for
 * anything that has not.
 *
 * Practically: port one connector, run its cron, and that dataset starts being
 * served from Postgres on the next request. Nothing else changes, and no
 * deployment is needed to flip it. If a migration turns out to be wrong, empty
 * the table and reads fall back to Apps Script again.
 */

import type {
  CampaignRow,
  Day,
  GeoRow,
  NewsItem,
  Realtime,
  SourceStatus,
  TrafficRow,
} from "@/lib/dashboard/types";
import { databaseConfigured } from "@/lib/db/client";
import * as postgres from "./postgres";
import * as appsScript from "./apps-script";

export type SourceName = "postgres" | "apps-script" | "none";

export type Sourced<T> = {
  value: T;
  /** Which backend actually answered. Surfaced on the Data health screen. */
  from: SourceName;
};

/**
 * Tries Postgres, falls back to Apps Script, and treats "migrated but empty" as
 * a miss rather than an answer — otherwise a table created before its first sync
 * would report zero revenue instead of deferring to the source that still has it.
 */
async function preferPostgres<T>(
  fromPostgres: () => Promise<T>,
  fromAppsScript: () => Promise<T>,
  isEmpty: (value: T) => boolean,
): Promise<Sourced<T>> {
  if (databaseConfigured()) {
    try {
      const value = await fromPostgres();
      if (!isEmpty(value)) return { value, from: "postgres" };
    } catch (error) {
      // A broken database must not blank the dashboard while Apps Script still works.
      console.error("[sources] Postgres read failed, falling back to Apps Script:", error);
    }
  }

  try {
    const value = await fromAppsScript();
    return { value, from: isEmpty(value) ? "none" : "apps-script" };
  } catch (error) {
    console.error("[sources] Apps Script read failed:", error);
    throw error;
  }
}

const emptyArray = (value: unknown[]) => value.length === 0;

/** Daily rollup — the series every chart and metric card is built from. */
export async function getDaily(days: number): Promise<Sourced<Day[]>> {
  return preferPostgres(
    () => postgres.daily(days),
    () => appsScript.daily(days),
    emptyArray,
  );
}

/**
 * Live counters. Deliberately separate from getDaily: this changes every few
 * seconds and is tiny, while the daily series changes once a day and is large.
 * Serving them from one endpoint is what made the old dashboard re-download two
 * years of history every ten seconds.
 */
export async function getRealtime(): Promise<Sourced<Realtime | undefined>> {
  return preferPostgres(
    () => postgres.realtime(),
    () => appsScript.realtime(),
    (value) => value === undefined,
  );
}

export async function getSourceStatus(): Promise<Sourced<SourceStatus[]>> {
  return preferPostgres(
    () => postgres.sourceStatus(),
    () => appsScript.sourceStatus(),
    emptyArray,
  );
}

/**
 * The datasets below exist only in Postgres. The Apps Script API never exposed
 * them, so there is nothing to fall back to — an empty array means "not migrated
 * yet", and the UI says so rather than inventing a ranking.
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
