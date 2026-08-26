/**
 * Google Ads — spend and delivery.
 *
 * This connector has no Apps Script ancestor: the `Google Daily` sheets were
 * filled by a script running inside the Google Ads UI, which authenticates
 * implicitly and cannot run here. This replaces it with the real API.
 *
 * As with Meta, only platform delivery is taken — spend, impressions, clicks.
 * Google's own conversion counts use a different attribution model again, and
 * mixing them with Meta's under one "revenue" label makes both meaningless.
 */

import { requestJson } from "@/lib/http/client";
import { readCredential, requireCredential } from "@/lib/config/credentials";
import { getRefreshTokenAccess } from "./google-auth";

const API_VERSION = "v18";
const BASE = `https://googleads.googleapis.com/${API_VERSION}`;

type SearchRow = {
  segments?: { date?: string };
  campaign?: { id?: string; name?: string };
  adGroup?: { id?: string; name?: string };
  metrics?: { costMicros?: string; impressions?: string; clicks?: string };
  customer?: { id?: string };
};

type SearchResponse = {
  results?: SearchRow[];
  nextPageToken?: string;
  error?: { message?: string; details?: unknown };
};

function customerId(): string {
  return requireCredential("GOOGLE_ADS_CUSTOMER_ID").replace(/\D/g, "");
}

const num = (value: string | undefined) => Number(value) || 0;
/** Google Ads reports cost in micros — millionths of the account currency. */
const fromMicros = (value: string | undefined) => num(value) / 1_000_000;

async function search(query: string): Promise<SearchRow[]> {
  const token = await getRefreshTokenAccess();
  const managerId = readCredential("GOOGLE_ADS_LOGIN_CUSTOMER_ID");

  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "developer-token": requireCredential("GOOGLE_ADS_DEVELOPER_TOKEN"),
  };
  // Required only when reaching a child account through a manager account.
  if (managerId) headers["login-customer-id"] = managerId.replace(/\D/g, "");

  const rows: SearchRow[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 100; page++) {
    const body = await requestJson<SearchResponse>({
      platform: "google-ads",
      url: `${BASE}/customers/${customerId()}/googleAds:search`,
      method: "POST",
      headers,
      body: { query, pageSize: 10_000, ...(pageToken ? { pageToken } : {}) },
      timeoutMs: 45_000,
      attempts: 3,
    });

    if (body.error) throw new Error(`Google Ads API error: ${body.error.message}`);

    rows.push(...(body.results ?? []));
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }

  return rows;
}

export type GoogleAdsDailyRow = {
  date: string;
  accountId: string;
  spend: number;
  impressions: number;
  clicks: number;
};

export async function fetchAccountDaily(startDate: string, endDate: string): Promise<GoogleAdsDailyRow[]> {
  // GAQL has no GROUP BY; selecting only segments.date aggregates across the account.
  const rows = await search(`
    SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks
    FROM customer
    WHERE segments.date BETWEEN '${startDate}' AND '${endDate}'
  `);

  // Multiple rows can share a date; fold them together.
  const byDate = new Map<string, GoogleAdsDailyRow>();
  const account = customerId();

  for (const row of rows) {
    const date = row.segments?.date ?? "";
    if (!date) continue;
    let entry = byDate.get(date);
    if (!entry) {
      entry = { date, accountId: account, spend: 0, impressions: 0, clicks: 0 };
      byDate.set(date, entry);
    }
    entry.spend += fromMicros(row.metrics?.costMicros);
    entry.impressions += num(row.metrics?.impressions);
    entry.clicks += num(row.metrics?.clicks);
  }

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export type GoogleAdsCampaignRow = {
  date: string;
  accountId: string;
  campaignId: string;
  campaignName: string;
  adsetId: string;
  adsetName: string;
  spend: number;
  impressions: number;
  clicks: number;
};

export async function fetchCampaignDaily(
  startDate: string,
  endDate: string,
): Promise<GoogleAdsCampaignRow[]> {
  const rows = await search(`
    SELECT segments.date, campaign.id, campaign.name, ad_group.id, ad_group.name,
           metrics.cost_micros, metrics.impressions, metrics.clicks
    FROM ad_group
    WHERE segments.date BETWEEN '${startDate}' AND '${endDate}'
      AND metrics.impressions > 0
  `);

  const account = customerId();
  return rows.map((row) => ({
    date: row.segments?.date ?? "",
    accountId: account,
    campaignId: row.campaign?.id ?? "",
    campaignName: row.campaign?.name ?? "",
    adsetId: row.adGroup?.id ?? "",
    adsetName: row.adGroup?.name ?? "",
    spend: fromMicros(row.metrics?.costMicros),
    impressions: num(row.metrics?.impressions),
    clicks: num(row.metrics?.clicks),
  }));
}

/** Confirms credentials work and the account is reachable. Used by the health screen. */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    const rows = await search("SELECT customer.id, customer.descriptive_name FROM customer LIMIT 1");
    const name = rows[0]?.customer?.id ?? customerId();
    return { ok: true, message: `Connected to account ${name}.` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Connection failed." };
  }
}

export function configured(): boolean {
  return (
    readCredential("GOOGLE_ADS_DEVELOPER_TOKEN") !== null &&
    readCredential("GOOGLE_ADS_CLIENT_ID") !== null &&
    readCredential("GOOGLE_ADS_CLIENT_SECRET") !== null &&
    readCredential("GOOGLE_ADS_REFRESH_TOKEN") !== null &&
    readCredential("GOOGLE_ADS_CUSTOMER_ID") !== null
  );
}
