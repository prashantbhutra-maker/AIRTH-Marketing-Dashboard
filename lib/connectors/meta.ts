/**
 * Meta Ads — spend and delivery, at account and campaign level.
 *
 * Only platform-reported delivery is taken from Meta: spend, impressions,
 * clicks. Conversions are deliberately not read. Meta counts a purchase against
 * whichever ad it last touched within its attribution window, which routinely
 * credits it more revenue than the business actually made; orders and revenue
 * come from commerce data reconciled by UTM instead.
 *
 * Ported from the Apps Script connector, including its windowing: the Insights
 * API degrades badly on long ranges, so requests are split into short windows
 * and run with bounded concurrency.
 */

import { requestJson, mapWithConcurrency } from "@/lib/http/client";
import { readCredential, requireCredential } from "@/lib/config/credentials";
import { shiftDays, daysBetween } from "@/lib/metrics/range";

const API_VERSION = "v25.0";
const GRAPH = "https://graph.facebook.com";
/** Matches the Apps Script pipeline; longer windows time out on large accounts. */
const WINDOW_DAYS = 7;
/** Meta throttles per-account; four in flight is the practical ceiling. */
const CONCURRENCY = 4;

type InsightRow = {
  date_start?: string;
  date_stop?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  campaign_id?: string;
  campaign_name?: string;
  adset_id?: string;
  adset_name?: string;
  ad_id?: string;
  ad_name?: string;
};

type InsightsResponse = {
  data?: InsightRow[];
  paging?: { next?: string; cursors?: { after?: string } };
  error?: { message?: string; code?: number; error_user_msg?: string };
};

function accountIds(): string[] {
  return requireCredential("META_AD_ACCOUNT_IDS")
    .split(",")
    .map((value) => value.replace(/\D/g, ""))
    .filter((value, index, list) => Boolean(value) && list.indexOf(value) === index);
}

const num = (value: string | undefined) => Number(value) || 0;

/** Splits a range into windows Meta will actually serve. */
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

/**
 * For a repair: an answer is used only if it is provably whole. Without it, a
 * reply missing its data list reads as "no delivery" and a 101st page is
 * silently dropped, which is acceptable for the scheduled refresh (the next run
 * rewrites the range) and not for a repair that may accept a day as zero.
 */
export type MetaReadOptions = { complete?: boolean };

/** Fetches one insights page set, following cursors. */
async function fetchInsights(options: {
  accountId: string;
  level: "account" | "campaign" | "ad";
  since: string;
  until: string;
  timeIncrement?: "1" | "all_days";
  complete?: boolean;
}): Promise<InsightRow[]> {
  const token = requireCredential("META_ACCESS_TOKEN");
  const fields =
    options.level === "account"
      ? ["spend", "impressions", "clicks"]
      : options.level === "campaign"
        ? ["spend", "impressions", "clicks", "campaign_id", "campaign_name"]
        : ["spend", "impressions", "clicks", "campaign_id", "campaign_name", "adset_id", "adset_name", "ad_id", "ad_name"];

  const params = new URLSearchParams({
    access_token: token,
    level: options.level,
    fields: fields.join(","),
    time_increment: options.timeIncrement ?? "1",
    time_range: JSON.stringify({ since: options.since, until: options.until }),
    limit: "500",
  });

  let url = `${GRAPH}/${API_VERSION}/act_${options.accountId}/insights?${params.toString()}`;
  const rows: InsightRow[] = [];

  // Bounded rather than while(true): a malformed paging cursor that points at
  // itself would otherwise loop until the function is killed.
  let unread = false;
  for (let page = 0; page < 100; page++) {
    const body = await requestJson<InsightsResponse>({
      platform: "meta",
      url,
      timeoutMs: 45_000,
      attempts: 3,
      // Meta returns 400 with code 17 (rate limit) rather than a 429.
      retryOn: [400],
    });

    if (body.error) {
      throw new Error(`Meta API error: ${body.error.error_user_msg || body.error.message}`);
    }

    if (options.complete && !Array.isArray(body.data)) {
      throw new Error(`Meta answered act_${options.accountId} ${options.since}..${options.until} without a data list`);
    }
    rows.push(...(body.data ?? []));
    unread = Boolean(body.paging?.next);
    if (!unread) break;
    url = body.paging!.next!;
  }
  if (options.complete && unread) {
    throw new Error(`Meta had more than 100 pages for act_${options.accountId} ${options.since}..${options.until}; the answer is incomplete`);
  }

  return rows;
}

export type MetaDailyRow = {
  date: string;
  accountId: string;
  spend: number;
  impressions: number;
  clicks: number;
};

export async function fetchAccountDaily(startDate: string, endDate: string, read: MetaReadOptions = {}): Promise<MetaDailyRow[]> {
  const accounts = accountIds();
  const tasks = accounts.flatMap((accountId) =>
    windows(startDate, endDate).map((window) => ({ accountId, ...window })),
  );

  const batches = await mapWithConcurrency(tasks, CONCURRENCY, (task) =>
    fetchInsights({ accountId: task.accountId, level: "account", since: task.since, until: task.until, complete: read.complete }).then(
      (rows) => rows.map((row) => ({ row, accountId: task.accountId })),
    ),
  );

  return batches.flat().map(({ row, accountId }) => ({
    date: row.date_start ?? "",
    accountId,
    spend: num(row.spend),
    impressions: num(row.impressions),
    clicks: num(row.clicks),
  }));
}

export type MetaCampaignRow = {
  date: string;
  accountId: string;
  campaignId: string;
  campaignName: string;
  adsetId: string;
  adsetName: string;
  adId: string;
  adName: string;
  spend: number;
  impressions: number;
  clicks: number;
};

/**
 * Ad-level delivery.
 *
 * Falls back to campaign level for long ranges: ad-level rows multiply by every
 * creative and quickly exceed what the API will return inside a serverless
 * function's time budget.
 */
export async function fetchCampaignDaily(startDate: string, endDate: string, read: MetaReadOptions = {}): Promise<MetaCampaignRow[]> {
  const level = daysBetween(startDate, endDate) > 31 ? "campaign" : "ad";
  const accounts = accountIds();
  const tasks = accounts.flatMap((accountId) =>
    windows(startDate, endDate).map((window) => ({ accountId, ...window })),
  );

  const batches = await mapWithConcurrency(tasks, CONCURRENCY, (task) =>
    fetchInsights({ accountId: task.accountId, level, since: task.since, until: task.until, complete: read.complete }).then((rows) =>
      rows.map((row) => ({ row, accountId: task.accountId })),
    ),
  );

  return batches.flat().map(({ row, accountId }) => ({
    date: row.date_start ?? "",
    accountId,
    campaignId: row.campaign_id ?? "",
    campaignName: row.campaign_name ?? "",
    adsetId: row.adset_id ?? "",
    adsetName: row.adset_name ?? "",
    adId: row.ad_id ?? "",
    adName: row.ad_name ?? "",
    spend: num(row.spend),
    impressions: num(row.impressions),
    clicks: num(row.clicks),
  }));
}

export type MetaAccountTotal = {
  accountId: string;
  since: string;
  until: string;
  spend: number;
  impressions: number;
  clicks: number;
};

/**
 * Each account's delivery over the whole range, as one figure per account.
 *
 * A separate request from the daily rows, used by a repair to check them: Meta
 * omits days without delivery, so only an independent total can tell a day
 * with no delivery from a day that was lost. No row means no delivery.
 */
export async function fetchAccountTotals(startDate: string, endDate: string): Promise<MetaAccountTotal[]> {
  const results = await mapWithConcurrency(accountIds(), CONCURRENCY, (accountId) =>
    fetchInsights({ accountId, level: "account", since: startDate, until: endDate, timeIncrement: "all_days", complete: true }).then(
      (rows) => rows.map((row) => ({ row, accountId })),
    ),
  );
  return results.flat().map(({ row, accountId }) => ({
    accountId,
    since: row.date_start ?? "",
    until: row.date_stop ?? "",
    spend: num(row.spend),
    impressions: num(row.impressions),
    clicks: num(row.clicks),
  }));
}

export function configured(): boolean {
  return readCredential("META_ACCESS_TOKEN") !== null && readCredential("META_AD_ACCOUNT_IDS") !== null;
}
