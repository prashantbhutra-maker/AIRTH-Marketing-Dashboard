/**
 * Google Ads — spend, delivery, keywords, search terms, and regional delivery.
 *
 * Ported from the Google Ads Script that previously filled the `Google *` sheets.
 * That script ran inside the Google Ads UI, where `AdsApp.search()` is
 * authenticated implicitly. A web app has no such identity, so the same GAQL
 * queries run here over the REST API with OAuth.
 *
 * Behaviour deliberately carried over from that script:
 *
 *  - `metrics.cost_micros > 0` on every report. Without it Google returns a row
 *    for every entity on every date, and the useful rows drown in zeroes.
 *  - 14-day request windows. Long ranges time out on wide reports.
 *  - Optional reports degrade instead of failing the run: Performance Max has no
 *    traditional ad groups or keywords, and search terms are withheld below
 *    Google's privacy thresholds. Losing those must not cost you daily spend.
 *  - Regional delivery uses LOCATION_OF_PRESENCE — where people actually were,
 *    not where campaigns were configured to target.
 *
 * Google's own conversion figures are read but kept in clearly separate fields.
 * They use Google's attribution model, not yours; verified orders and revenue
 * come from commerce data reconciled by UTM. The original script's glossary drew
 * exactly this line and it is preserved here.
 */

import { requestJson } from "@/lib/http/client";
import { readCredential, requireCredential } from "@/lib/config/credentials";
import { getRefreshTokenAccess } from "./google-auth";
import { shiftDays } from "@/lib/metrics/range";

const API_VERSION = "v18";
const BASE = `https://googleads.googleapis.com/${API_VERSION}`;
/** Matches the Apps Script pipeline; wider windows time out on keyword reports. */
const WINDOW_DAYS = 14;
/** geo_target_constant lookups are batched to keep the IN clause manageable. */
const GEO_BATCH_SIZE = 100;

type SearchRow = {
  segments?: {
    date?: string;
    geoTargetRegion?: string;
    searchTermMatchType?: string;
  };
  customer?: { id?: string; descriptiveName?: string; currencyCode?: string };
  campaign?: {
    id?: string;
    name?: string;
    status?: string;
    advertisingChannelType?: string;
    biddingStrategyType?: string;
  };
  adGroup?: { id?: string; name?: string; status?: string; type?: string };
  adGroupCriterion?: {
    criterionId?: string;
    status?: string;
    keyword?: { text?: string; matchType?: string };
  };
  searchTermView?: { searchTerm?: string; status?: string };
  geographicView?: { locationType?: string };
  geoTargetConstant?: {
    resourceName?: string;
    name?: string;
    countryCode?: string;
  };
  metrics?: {
    costMicros?: string;
    impressions?: string;
    clicks?: string;
    conversions?: string;
    conversionsValue?: string;
  };
};

type SearchResponse = {
  results?: SearchRow[];
  nextPageToken?: string;
  error?: { message?: string; status?: string };
};

function customerId(): string {
  return requireCredential("GOOGLE_ADS_CUSTOMER_ID").replace(/\D/g, "");
}

const num = (value: string | undefined) => Number(value) || 0;
/** Google Ads reports cost in micros — millionths of the account currency. */
const fromMicros = (value: string | undefined) => num(value) / 1_000_000;

/** Splits a range into windows Google will serve without timing out. */
function windows(startDate: string, endDate: string): Array<{ since: string; until: string }> {
  const result: Array<{ since: string; until: string }> = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    const until = shiftDays(cursor, WINDOW_DAYS - 1);
    result.push({ since: cursor, until: until > endDate ? endDate : until });
    cursor = shiftDays(until, 1);
  }
  return result;
}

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

  // Bounded rather than while(true): a paging cursor that points at itself
  // would otherwise loop until the function is killed.
  for (let page = 0; page < 200; page++) {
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

/** Runs one query per window and flattens the results. */
async function searchWindows(
  startDate: string,
  endDate: string,
  build: (since: string, until: string) => string,
): Promise<SearchRow[]> {
  const rows: SearchRow[] = [];
  // Sequential, not parallel: Google Ads rate-limits per developer token, and
  // these reports are wide enough that concurrency buys little.
  for (const window of windows(startDate, endDate)) {
    rows.push(...(await search(build(window.since, window.until))));
  }
  return rows;
}

/**
 * Runs an optional report, downgrading a failure to a warning.
 *
 * Performance Max has no ad groups or keywords, and search terms are withheld
 * below Google's privacy thresholds — both surface as query errors. The original
 * script protected daily spend from these and so does this.
 */
async function optional<T>(label: string, work: () => Promise<T[]>, warnings: string[]): Promise<T[]> {
  try {
    return await work();
  } catch (error) {
    const message = `${label}: ${error instanceof Error ? error.message : String(error)}`;
    warnings.push(message);
    console.warn(`[google-ads] optional report unavailable — ${message}`);
    return [];
  }
}

/** Fields every performance report shares. */
const METRIC_FIELDS = `metrics.cost_micros, metrics.impressions, metrics.clicks,
           metrics.conversions, metrics.conversions_value`;

type BaseMetrics = {
  date: string;
  spend: number;
  impressions: number;
  clicks: number;
  /** Google's own conversion count. Reference only — not verified revenue. */
  googleConversions: number;
  googleConversionValue: number;
};

function baseMetrics(row: SearchRow): BaseMetrics {
  return {
    date: row.segments?.date ?? "",
    spend: fromMicros(row.metrics?.costMicros),
    impressions: num(row.metrics?.impressions),
    clicks: num(row.metrics?.clicks),
    googleConversions: num(row.metrics?.conversions),
    googleConversionValue: num(row.metrics?.conversionsValue),
  };
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export type GoogleAdsDailyRow = BaseMetrics & { accountId: string };

export async function fetchAccountDaily(startDate: string, endDate: string): Promise<GoogleAdsDailyRow[]> {
  const rows = await searchWindows(startDate, endDate, (since, until) => `
    SELECT segments.date, ${METRIC_FIELDS}
    FROM customer
    WHERE segments.date BETWEEN '${since}' AND '${until}'
      AND metrics.cost_micros > 0
    ORDER BY segments.date`);

  // Several rows can share a date; fold them together.
  const byDate = new Map<string, GoogleAdsDailyRow>();
  const account = customerId();

  for (const row of rows) {
    const base = baseMetrics(row);
    if (!base.date) continue;
    const entry =
      byDate.get(base.date) ??
      {
        date: base.date,
        accountId: account,
        spend: 0,
        impressions: 0,
        clicks: 0,
        googleConversions: 0,
        googleConversionValue: 0,
      };
    entry.spend += base.spend;
    entry.impressions += base.impressions;
    entry.clicks += base.clicks;
    entry.googleConversions += base.googleConversions;
    entry.googleConversionValue += base.googleConversionValue;
    byDate.set(base.date, entry);
  }

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export type GoogleAdsCampaignRow = BaseMetrics & {
  accountId: string;
  campaignId: string;
  campaignName: string;
  campaignStatus: string;
  channel: string;
  biddingStrategy: string;
  adsetId: string;
  adsetName: string;
};

export async function fetchCampaignDaily(startDate: string, endDate: string): Promise<GoogleAdsCampaignRow[]> {
  const rows = await searchWindows(startDate, endDate, (since, until) => `
    SELECT segments.date, campaign.id, campaign.name, campaign.status,
           campaign.advertising_channel_type, campaign.bidding_strategy_type,
           ${METRIC_FIELDS}
    FROM campaign
    WHERE segments.date BETWEEN '${since}' AND '${until}'
      AND metrics.cost_micros > 0
    ORDER BY segments.date, campaign.name`);

  const account = customerId();
  return rows.map((row) => ({
    ...baseMetrics(row),
    accountId: account,
    campaignId: String(row.campaign?.id ?? ""),
    campaignName: row.campaign?.name ?? "",
    campaignStatus: row.campaign?.status ?? "",
    channel: row.campaign?.advertisingChannelType ?? "",
    biddingStrategy: row.campaign?.biddingStrategyType ?? "",
    adsetId: "",
    adsetName: "",
  }));
}

export type GoogleAdsAdGroupRow = GoogleAdsCampaignRow & {
  adGroupStatus: string;
  adGroupType: string;
};

export async function fetchAdGroupDaily(startDate: string, endDate: string): Promise<GoogleAdsAdGroupRow[]> {
  const rows = await searchWindows(startDate, endDate, (since, until) => `
    SELECT segments.date, campaign.id, campaign.name,
           campaign.advertising_channel_type,
           ad_group.id, ad_group.name, ad_group.status, ad_group.type,
           ${METRIC_FIELDS}
    FROM ad_group
    WHERE segments.date BETWEEN '${since}' AND '${until}'
      AND metrics.cost_micros > 0
    ORDER BY segments.date, campaign.name, ad_group.name`);

  const account = customerId();
  return rows.map((row) => ({
    ...baseMetrics(row),
    accountId: account,
    campaignId: String(row.campaign?.id ?? ""),
    campaignName: row.campaign?.name ?? "",
    campaignStatus: "",
    channel: row.campaign?.advertisingChannelType ?? "",
    biddingStrategy: "",
    adsetId: String(row.adGroup?.id ?? ""),
    adsetName: row.adGroup?.name ?? "",
    adGroupStatus: row.adGroup?.status ?? "",
    adGroupType: row.adGroup?.type ?? "",
  }));
}

export type GoogleAdsTermRow = BaseMetrics & {
  campaignId: string;
  campaignName: string;
  adGroupName: string;
  /** The keyword you bid on, or the query a user actually typed. */
  term: string;
  matchType: string;
  status: string;
};

export async function fetchKeywords(startDate: string, endDate: string): Promise<GoogleAdsTermRow[]> {
  const rows = await searchWindows(startDate, endDate, (since, until) => `
    SELECT segments.date, campaign.id, campaign.name, ad_group.name,
           ad_group_criterion.criterion_id, ad_group_criterion.status,
           ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
           ${METRIC_FIELDS}
    FROM keyword_view
    WHERE segments.date BETWEEN '${since}' AND '${until}'
      AND metrics.cost_micros > 0
    ORDER BY segments.date, campaign.name`);

  return rows.map((row) => ({
    ...baseMetrics(row),
    campaignId: String(row.campaign?.id ?? ""),
    campaignName: row.campaign?.name ?? "",
    adGroupName: row.adGroup?.name ?? "",
    term: row.adGroupCriterion?.keyword?.text ?? "",
    matchType: row.adGroupCriterion?.keyword?.matchType ?? "",
    status: row.adGroupCriterion?.status ?? "",
  }));
}

export async function fetchSearchTerms(startDate: string, endDate: string): Promise<GoogleAdsTermRow[]> {
  const rows = await searchWindows(startDate, endDate, (since, until) => `
    SELECT segments.date, campaign.id, campaign.name, ad_group.name,
           search_term_view.search_term, search_term_view.status,
           segments.search_term_match_type,
           ${METRIC_FIELDS}
    FROM search_term_view
    WHERE segments.date BETWEEN '${since}' AND '${until}'
      AND metrics.cost_micros > 0
    ORDER BY segments.date, campaign.name`);

  return rows.map((row) => ({
    ...baseMetrics(row),
    campaignId: String(row.campaign?.id ?? ""),
    campaignName: row.campaign?.name ?? "",
    adGroupName: row.adGroup?.name ?? "",
    term: row.searchTermView?.searchTerm ?? "",
    matchType: row.segments?.searchTermMatchType ?? "",
    status: row.searchTermView?.status ?? "",
  }));
}

export type GoogleAdsRegionRow = BaseMetrics & {
  campaignId: string;
  campaignName: string;
  /** Human-readable region, resolved from the geo target constant. */
  region: string;
  countryCode: string;
  /** The raw geoTargetConstants/NNN resource, kept when the name cannot be resolved. */
  regionResource: string;
};

/**
 * Regional delivery by location of presence.
 *
 * Google returns a resource name (`geoTargetConstants/20111`) rather than a
 * region name, so a second lookup resolves them. If that lookup fails the rows
 * are still returned with the raw resource — degraded but not lost.
 */
export async function fetchRegions(startDate: string, endDate: string): Promise<GoogleAdsRegionRow[]> {
  const rows = await searchWindows(startDate, endDate, (since, until) => `
    SELECT segments.date, campaign.id, campaign.name,
           geographic_view.location_type, segments.geo_target_region,
           ${METRIC_FIELDS}
    FROM geographic_view
    WHERE segments.date BETWEEN '${since}' AND '${until}'
      AND geographic_view.location_type = 'LOCATION_OF_PRESENCE'
      AND metrics.cost_micros > 0
    ORDER BY segments.date, campaign.name`);

  const resources = [...new Set(rows.map((row) => row.segments?.geoTargetRegion ?? "").filter(Boolean))];
  const names = await resolveGeoTargets(resources);

  return rows.map((row) => {
    const resource = row.segments?.geoTargetRegion ?? "";
    const resolved = names.get(resource);
    return {
      ...baseMetrics(row),
      campaignId: String(row.campaign?.id ?? ""),
      campaignName: row.campaign?.name ?? "",
      region: resolved?.name || resource || "Unknown region",
      countryCode: resolved?.countryCode ?? "",
      regionResource: resource,
    };
  });
}

async function resolveGeoTargets(
  resources: string[],
): Promise<Map<string, { name: string; countryCode: string }>> {
  const map = new Map<string, { name: string; countryCode: string }>();

  for (let offset = 0; offset < resources.length; offset += GEO_BATCH_SIZE) {
    const batch = resources.slice(offset, offset + GEO_BATCH_SIZE);
    const quoted = batch.map((resource) => `'${resource.replace(/'/g, "\\'")}'`).join(", ");
    try {
      const rows = await search(`
        SELECT geo_target_constant.resource_name, geo_target_constant.name,
               geo_target_constant.country_code
        FROM geo_target_constant
        WHERE geo_target_constant.resource_name IN (${quoted})`);
      for (const row of rows) {
        const resource = row.geoTargetConstant?.resourceName;
        if (!resource) continue;
        map.set(resource, {
          name: row.geoTargetConstant?.name ?? "",
          countryCode: row.geoTargetConstant?.countryCode ?? "",
        });
      }
    } catch (error) {
      // Names are a nicety; the spend figures behind them are not.
      console.warn("[google-ads] geo target names unresolved for one batch:", error);
    }
  }

  return map;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export type GoogleAdsBundle = {
  daily: GoogleAdsDailyRow[];
  campaigns: GoogleAdsCampaignRow[];
  adGroups: GoogleAdsAdGroupRow[];
  keywords: GoogleAdsTermRow[];
  searchTerms: GoogleAdsTermRow[];
  regions: GoogleAdsRegionRow[];
  warnings: string[];
};

/**
 * Fetches everything for a range.
 *
 * Daily and campaign are required — if either fails the whole sync should fail,
 * because spend is the number everything else is judged against. The rest are
 * optional and degrade to empty with a warning.
 */
export async function fetchAll(startDate: string, endDate: string): Promise<GoogleAdsBundle> {
  const warnings: string[] = [];

  const daily = await fetchAccountDaily(startDate, endDate);
  const campaigns = await fetchCampaignDaily(startDate, endDate);

  const adGroups = await optional("ad group report", () => fetchAdGroupDaily(startDate, endDate), warnings);
  const keywords = await optional("keyword report", () => fetchKeywords(startDate, endDate), warnings);
  const searchTerms = await optional("search term report", () => fetchSearchTerms(startDate, endDate), warnings);
  const regions = await optional("region report", () => fetchRegions(startDate, endDate), warnings);

  return { daily, campaigns, adGroups, keywords, searchTerms, regions, warnings };
}

/**
 * Confirms the credentials work and reports which account they reach.
 *
 * The original script refused to run against the wrong account. The equivalent
 * safeguard here is that GOOGLE_ADS_CUSTOMER_ID names the account explicitly —
 * this surfaces its name so a wrong ID is obvious on the health screen rather
 * than silently importing another account's spend.
 */
export async function testConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    const rows = await search(
      "SELECT customer.id, customer.descriptive_name, customer.currency_code FROM customer LIMIT 1",
    );
    const customer = rows[0]?.customer;
    if (!customer?.id) return { ok: false, message: "Connected, but the account returned no identity." };
    return {
      ok: true,
      message: `Connected to ${customer.descriptiveName || "account"} (${customer.id}), ${customer.currencyCode || "unknown currency"}.`,
    };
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
