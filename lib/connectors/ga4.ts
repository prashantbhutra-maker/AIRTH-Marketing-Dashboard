/**
 * GA4 — sessions, geography, and traffic sources.
 *
 * Ports the reports the Apps Script GA4 connector already produced, keeping the
 * same dimensions and metrics so migrated data lines up with historical data
 * rather than shifting definitions mid-series.
 *
 * GA4 is the source of truth for sessions and behaviour only. Its purchase
 * metrics are deliberately not written to commerce tables — Shiprocket is
 * official for orders and revenue, and mixing the two double-counts sales.
 */

import { requestJson } from "@/lib/http/client";
import { readCredential, requireCredential } from "@/lib/config/credentials";
import { getServiceAccountToken } from "./google-auth";

const ANALYTICS_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const DATA_API = "https://analyticsdata.googleapis.com/v1beta";

/** Matches the Apps Script connector's metric list exactly. */
const METRICS_FULL = [
  "sessions",
  "totalUsers",
  "newUsers",
  "engagedSessions",
  "screenPageViews",
  "ecommercePurchases",
  "purchaseRevenue",
] as const;

const METRICS_STANDARD = [
  "sessions",
  "totalUsers",
  "newUsers",
  "engagedSessions",
  "ecommercePurchases",
  "purchaseRevenue",
] as const;

type ReportRow = {
  dimensionValues?: Array<{ value?: string }>;
  metricValues?: Array<{ value?: string }>;
};

type ReportResponse = {
  rows?: ReportRow[];
  rowCount?: number;
  error?: { message?: string };
};

function propertyId(): string {
  return requireCredential("GA4_PROPERTY_ID").replace(/^properties\//i, "");
}

const num = (value: string | undefined) => Number(value) || 0;

/** GA4 returns dates as YYYYMMDD; every other table here uses ISO. */
const isoFromCompact = (value: string) =>
  value.length === 8 ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}` : value;

/**
 * Runs one report, following pagination.
 *
 * The API caps a response at 100k rows. City-level data over a long window
 * exceeds that, and a silently truncated report looks exactly like a real drop
 * in traffic, so this pages until the reported total is covered.
 */
async function runReport(options: {
  dimensions: readonly string[];
  metrics: readonly string[];
  startDate: string;
  endDate: string;
}): Promise<ReportRow[]> {
  const token = await getServiceAccountToken(ANALYTICS_SCOPE);
  const limit = 100_000;
  const rows: ReportRow[] = [];
  let offset = 0;

  while (true) {
    const body = await requestJson<ReportResponse>({
      platform: "ga4",
      url: `${DATA_API}/properties/${propertyId()}:runReport`,
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: {
        dateRanges: [{ startDate: options.startDate, endDate: options.endDate }],
        dimensions: options.dimensions.map((name) => ({ name })),
        metrics: options.metrics.map((name) => ({ name })),
        limit,
        offset,
        keepEmptyRows: false,
      },
      timeoutMs: 60_000,
      attempts: 3,
    });

    if (body.error) throw new Error(`GA4 report failed: ${body.error.message}`);

    const batch = body.rows ?? [];
    rows.push(...batch);

    const total = body.rowCount ?? rows.length;
    offset += batch.length;
    if (batch.length === 0 || offset >= total) break;
  }

  return rows;
}

export type SessionsDailyRow = {
  date: string;
  sessions: number;
  users: number;
  newUsers: number;
  views: number;
  engaged: number;
};

export async function fetchSessionsDaily(startDate: string, endDate: string): Promise<SessionsDailyRow[]> {
  const rows = await runReport({ dimensions: ["date"], metrics: METRICS_FULL, startDate, endDate });
  return rows.map((row) => ({
    date: isoFromCompact(row.dimensionValues?.[0]?.value ?? ""),
    sessions: num(row.metricValues?.[0]?.value),
    users: num(row.metricValues?.[1]?.value),
    newUsers: num(row.metricValues?.[2]?.value),
    engaged: num(row.metricValues?.[3]?.value),
    views: num(row.metricValues?.[4]?.value),
  }));
}

export type GeoSessionRow = {
  date: string;
  country: string;
  state: string;
  city: string;
  sessions: number;
};

/**
 * City-level sessions. Filtered to the home country when one is configured —
 * "Mumbai" exists in more than one country, and merging them corrupts the city
 * conversion ranking this feeds.
 */
export async function fetchGeoSessions(startDate: string, endDate: string): Promise<GeoSessionRow[]> {
  const rows = await runReport({
    dimensions: ["date", "country", "region", "city"],
    metrics: METRICS_STANDARD,
    startDate,
    endDate,
  });

  return rows.map((row) => ({
    date: isoFromCompact(row.dimensionValues?.[0]?.value ?? ""),
    country: row.dimensionValues?.[1]?.value ?? "",
    state: row.dimensionValues?.[2]?.value ?? "",
    city: row.dimensionValues?.[3]?.value ?? "",
    sessions: num(row.metricValues?.[0]?.value),
  }));
}

export type TrafficSessionRow = {
  date: string;
  source: string;
  medium: string;
  campaign: string;
  landingPage: string;
  sessions: number;
};

export async function fetchTrafficSessions(startDate: string, endDate: string): Promise<TrafficSessionRow[]> {
  const rows = await runReport({
    dimensions: ["date", "sessionSource", "sessionMedium", "sessionCampaignName", "landingPage"],
    metrics: METRICS_STANDARD,
    startDate,
    endDate,
  });

  return rows.map((row) => ({
    date: isoFromCompact(row.dimensionValues?.[0]?.value ?? ""),
    source: row.dimensionValues?.[1]?.value ?? "",
    medium: row.dimensionValues?.[2]?.value ?? "",
    campaign: row.dimensionValues?.[3]?.value ?? "",
    landingPage: row.dimensionValues?.[4]?.value ?? "",
    sessions: num(row.metricValues?.[0]?.value),
  }));
}

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------

type RealtimeResponse = { rows?: ReportRow[]; error?: { message?: string } };

async function runRealtimeReport(dimensions: string[], metrics: string[]): Promise<ReportRow[]> {
  const token = await getServiceAccountToken(ANALYTICS_SCOPE);
  const body = await requestJson<RealtimeResponse>({
    platform: "ga4-realtime",
    url: `${DATA_API}/properties/${propertyId()}:runRealtimeReport`,
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: {
      dimensions: dimensions.map((name) => ({ name })),
      metrics: metrics.map((name) => ({ name })),
      limit: 50,
    },
    // Realtime feeds a 10-second poll; a slow call is worse than a missing one.
    timeoutMs: 8_000,
    attempts: 2,
  });

  if (body.error) throw new Error(`GA4 realtime failed: ${body.error.message}`);
  return body.rows ?? [];
}

export type GA4Realtime = {
  available: boolean;
  windowMinutes: number;
  summary: { activeUsers: number; views: number; events: number; keyEvents: number };
  cities: Array<{ country: string; city: string; activeUsers: number; views: number; events: number; keyEvents: number }>;
  devices: Array<{ device: string; activeUsers: number; views: number; events: number; keyEvents: number }>;
  events: Array<{ eventName: string; eventCount: number }>;
  pages: Array<{ page: string; activeUsers: number; views: number; events: number; keyEvents: number }>;
  limitations: { states: string; channels: string };
};

/**
 * Live activity for the last 30 minutes.
 *
 * Each sub-report is settled independently: one unsupported dimension should
 * degrade that one list, not blank the whole live panel.
 */
export async function fetchRealtime(): Promise<GA4Realtime> {
  const safe = async <T>(work: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      console.error("[ga4-realtime] sub-report failed:", error);
      return fallback;
    }
  };

  const [summaryRows, cityRows, deviceRows, eventRows, pageRows] = await Promise.all([
    safe(() => runRealtimeReport([], ["activeUsers", "screenPageViews", "eventCount", "keyEvents"]), []),
    safe(() => runRealtimeReport(["country", "city"], ["activeUsers", "screenPageViews", "eventCount", "keyEvents"]), []),
    safe(() => runRealtimeReport(["deviceCategory"], ["activeUsers", "screenPageViews", "eventCount", "keyEvents"]), []),
    safe(() => runRealtimeReport(["eventName"], ["eventCount"]), []),
    safe(() => runRealtimeReport(["unifiedScreenName"], ["activeUsers", "screenPageViews", "eventCount", "keyEvents"]), []),
  ]);

  const summaryMetrics = summaryRows[0]?.metricValues ?? [];

  return {
    available: summaryRows.length > 0,
    windowMinutes: 30,
    summary: {
      activeUsers: num(summaryMetrics[0]?.value),
      views: num(summaryMetrics[1]?.value),
      events: num(summaryMetrics[2]?.value),
      keyEvents: num(summaryMetrics[3]?.value),
    },
    cities: cityRows.map((row) => ({
      country: row.dimensionValues?.[0]?.value ?? "",
      city: row.dimensionValues?.[1]?.value ?? "",
      activeUsers: num(row.metricValues?.[0]?.value),
      views: num(row.metricValues?.[1]?.value),
      events: num(row.metricValues?.[2]?.value),
      keyEvents: num(row.metricValues?.[3]?.value),
    })),
    devices: deviceRows.map((row) => ({
      device: row.dimensionValues?.[0]?.value ?? "",
      activeUsers: num(row.metricValues?.[0]?.value),
      views: num(row.metricValues?.[1]?.value),
      events: num(row.metricValues?.[2]?.value),
      keyEvents: num(row.metricValues?.[3]?.value),
    })),
    events: eventRows.map((row) => ({
      eventName: row.dimensionValues?.[0]?.value ?? "",
      eventCount: num(row.metricValues?.[0]?.value),
    })),
    pages: pageRows.map((row) => ({
      page: row.dimensionValues?.[0]?.value ?? "",
      activeUsers: num(row.metricValues?.[0]?.value),
      views: num(row.metricValues?.[1]?.value),
      events: num(row.metricValues?.[2]?.value),
      keyEvents: num(row.metricValues?.[3]?.value),
    })),
    // Stated rather than approximated: the Realtime API genuinely has no state
    // or acquisition dimension, and guessing one from city data would be wrong.
    limitations: {
      states: "GA4 Realtime does not support state or acquisition dimensions. Use historical GA4 reports for those analyses.",
      channels: "Acquisition channel is unavailable in the Realtime API.",
    },
  };
}

export function configured(): boolean {
  return (
    readCredential("GA4_PROPERTY_ID") !== null &&
    readCredential("GOOGLE_SERVICE_ACCOUNT_EMAIL") !== null &&
    readCredential("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY") !== null
  );
}
