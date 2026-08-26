/**
 * Ads sync — Meta and Google spend, reconciled against verified commerce.
 *
 * Spend comes from the platforms. Orders and revenue do not: they come from
 * Shopify's UTM attribution, so the ROAS this dashboard reports is what the
 * business actually banked rather than what each platform claims for itself.
 *
 * The two platforms are synced independently. One failing must leave the other's
 * data intact and current.
 */

import { requireSql } from "@/lib/db/client";
import { upsert, clearRange } from "@/lib/db/upsert";
import * as meta from "@/lib/connectors/meta";
import * as googleAds from "@/lib/connectors/google-ads";
import { fetchAttribution, type VerifiedAttribution } from "./commerce";

export type AdsSyncResult = {
  rowsWritten: number;
  platforms: Array<{ platform: string; days: number; campaigns: number; error?: string }>;
};

/**
 * Spreads a day's verified orders and revenue across that day's campaigns in
 * proportion to spend.
 *
 * A caveat worth stating plainly: UTM attribution resolves to a platform, not to
 * a campaign, so campaign-level revenue is an apportionment, not a measurement.
 * It is good enough to rank campaigns against each other on the same day and not
 * good enough to defend an exact rupee figure per campaign.
 */
function apportion<T extends { date: string; spend: number }>(
  rows: T[],
  attribution: VerifiedAttribution,
  platform: "meta" | "google",
): Array<T & { verifiedOrders: number; verifiedRevenue: number }> {
  const spendByDate = new Map<string, number>();
  for (const row of rows) {
    spendByDate.set(row.date, (spendByDate.get(row.date) ?? 0) + row.spend);
  }

  return rows.map((row) => {
    const dayTotal = spendByDate.get(row.date) ?? 0;
    const verified = attribution.get(`${row.date}|${platform}`);
    if (!verified || dayTotal <= 0) {
      return { ...row, verifiedOrders: 0, verifiedRevenue: 0 };
    }
    const share = row.spend / dayTotal;
    return {
      ...row,
      // Orders are whole things; rounding each share keeps the daily total close
      // without ever showing a fractional order in the UI.
      verifiedOrders: Math.round(verified.orders * share),
      verifiedRevenue: verified.revenue * share,
    };
  });
}

export async function syncAds(startDate: string, endDate: string): Promise<AdsSyncResult> {
  const sql = requireSql();
  const platforms: AdsSyncResult["platforms"] = [];
  let rowsWritten = 0;

  // Fetched once and shared: both platforms attribute against the same orders,
  // and Shopify's order history is the slowest call in this job.
  let attribution: VerifiedAttribution = new Map();
  try {
    attribution = await fetchAttribution(startDate, endDate);
  } catch (error) {
    // Without attribution, spend is still worth recording — the screens will
    // simply show zero verified revenue rather than nothing at all.
    console.error("[sync:ads] attribution unavailable:", error);
  }

  // ---------------------------------------------------------------- meta
  if (meta.configured()) {
    try {
      const [daily, campaigns] = await Promise.all([
        meta.fetchAccountDaily(startDate, endDate),
        meta.fetchCampaignDaily(startDate, endDate),
      ]);

      const dailyVerified = apportion(daily, attribution, "meta");
      await clearRange(sql, "platform_daily", startDate, endDate, { column: "platform", value: "meta" });
      rowsWritten += await upsert(sql, {
        table: "platform_daily",
        columns: [
          "date", "platform", "account_id", "spend", "impressions", "clicks",
          "verified_orders", "verified_revenue",
        ],
        conflict: ["date", "platform", "account_id"],
        rows: dailyVerified.map((row) => [
          row.date, "meta", row.accountId, row.spend, row.impressions, row.clicks,
          row.verifiedOrders, row.verifiedRevenue,
        ]),
      });

      const campaignVerified = apportion(campaigns, attribution, "meta");
      await clearRange(sql, "campaign_daily", startDate, endDate, { column: "platform", value: "meta" });
      rowsWritten += await upsert(sql, {
        table: "campaign_daily",
        columns: [
          "date", "platform", "account_id", "campaign_id", "campaign_name",
          "adset_id", "adset_name", "ad_id", "ad_name",
          "spend", "impressions", "clicks", "verified_orders", "verified_revenue",
        ],
        conflict: ["date", "platform", "account_id", "campaign_id", "adset_id", "ad_id"],
        rows: campaignVerified.map((row) => [
          row.date, "meta", row.accountId, row.campaignId, row.campaignName,
          row.adsetId, row.adsetName, row.adId, row.adName,
          row.spend, row.impressions, row.clicks, row.verifiedOrders, row.verifiedRevenue,
        ]),
      });

      platforms.push({ platform: "meta", days: daily.length, campaigns: campaigns.length });
    } catch (error) {
      platforms.push({
        platform: "meta",
        days: 0,
        campaigns: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ---------------------------------------------------------- google ads
  if (googleAds.configured()) {
    try {
      const [daily, campaigns] = await Promise.all([
        googleAds.fetchAccountDaily(startDate, endDate),
        googleAds.fetchCampaignDaily(startDate, endDate),
      ]);

      const dailyVerified = apportion(daily, attribution, "google");
      await clearRange(sql, "platform_daily", startDate, endDate, { column: "platform", value: "google" });
      rowsWritten += await upsert(sql, {
        table: "platform_daily",
        columns: [
          "date", "platform", "account_id", "spend", "impressions", "clicks",
          "verified_orders", "verified_revenue",
        ],
        conflict: ["date", "platform", "account_id"],
        rows: dailyVerified.map((row) => [
          row.date, "google", row.accountId, row.spend, row.impressions, row.clicks,
          row.verifiedOrders, row.verifiedRevenue,
        ]),
      });

      const campaignVerified = apportion(campaigns, attribution, "google");
      await clearRange(sql, "campaign_daily", startDate, endDate, { column: "platform", value: "google" });
      rowsWritten += await upsert(sql, {
        table: "campaign_daily",
        columns: [
          "date", "platform", "account_id", "campaign_id", "campaign_name",
          "adset_id", "adset_name", "ad_id", "ad_name",
          "spend", "impressions", "clicks", "verified_orders", "verified_revenue",
        ],
        conflict: ["date", "platform", "account_id", "campaign_id", "adset_id", "ad_id"],
        rows: campaignVerified.map((row) => [
          row.date, "google", row.accountId, row.campaignId, row.campaignName,
          row.adsetId, row.adsetName, "", "",
          row.spend, row.impressions, row.clicks, row.verifiedOrders, row.verifiedRevenue,
        ]),
      });

      platforms.push({ platform: "google", days: daily.length, campaigns: campaigns.length });
    } catch (error) {
      platforms.push({
        platform: "google",
        days: 0,
        campaigns: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { rowsWritten, platforms };
}
