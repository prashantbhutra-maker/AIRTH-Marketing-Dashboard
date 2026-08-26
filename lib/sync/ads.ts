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
  platforms: Array<{
    platform: string;
    days: number;
    campaigns: number;
    terms?: number;
    regions?: number;
    error?: string;
  }>;
  warnings: string[];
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
  const warnings: string[] = [];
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
      // One call fetches all six reports. Daily and campaign are required; ad
      // groups, keywords, search terms and regions degrade to empty with a
      // warning, because Performance Max has no keywords and Google withholds
      // search terms below its privacy thresholds.
      const bundle = await googleAds.fetchAll(startDate, endDate);
      const { daily, campaigns } = bundle;
      warnings.push(...bundle.warnings.map((warning) => `Google Ads ${warning}`));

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

      // ---- regional delivery -------------------------------------------
      if (bundle.regions.length > 0) {
        const byRegion = new Map<string, { date: string; region: string; country: string; spend: number; impressions: number; clicks: number }>();
        for (const row of bundle.regions) {
          const regionKey = `${row.date}|${row.region}`;
          const entry = byRegion.get(regionKey) ?? {
            date: row.date, region: row.region, country: row.countryCode,
            spend: 0, impressions: 0, clicks: 0,
          };
          entry.spend += row.spend;
          entry.impressions += row.impressions;
          entry.clicks += row.clicks;
          byRegion.set(regionKey, entry);
        }
        await clearRange(sql, "platform_geo_daily", startDate, endDate, { column: "platform", value: "google" });
        rowsWritten += await upsert(sql, {
          table: "platform_geo_daily",
          columns: ["date", "platform", "region", "country_code", "spend", "impressions", "clicks"],
          conflict: ["date", "platform", "region"],
          rows: [...byRegion.values()].map((entry) => [
            entry.date, "google", entry.region, entry.country,
            entry.spend, entry.impressions, entry.clicks,
          ]),
        });
      }

      // ---- keywords and search terms -----------------------------------
      const terms = [
        ...bundle.keywords.map((row) => ({ ...row, kind: "keyword" as const })),
        ...bundle.searchTerms.map((row) => ({ ...row, kind: "search_term" as const })),
      ].filter((row) => row.term);

      if (terms.length > 0) {
        await clearRange(sql, "search_terms_daily", startDate, endDate, { column: "platform", value: "google" });
        rowsWritten += await upsert(sql, {
          table: "search_terms_daily",
          columns: [
            "date", "platform", "kind", "campaign_id", "campaign_name",
            "term", "match_type", "spend", "impressions", "clicks", "google_conversions",
          ],
          conflict: ["date", "platform", "kind", "campaign_id", "term", "match_type"],
          rows: terms.map((row) => [
            row.date, "google", row.kind, row.campaignId, row.campaignName,
            row.term, row.matchType, row.spend, row.impressions, row.clicks, row.googleConversions,
          ]),
        });
      }

      platforms.push({
        platform: "google",
        days: daily.length,
        campaigns: campaigns.length,
        terms: terms.length,
        regions: bundle.regions.length,
      });
    } catch (error) {
      platforms.push({
        platform: "google",
        days: 0,
        campaigns: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { rowsWritten, platforms, warnings };
}
