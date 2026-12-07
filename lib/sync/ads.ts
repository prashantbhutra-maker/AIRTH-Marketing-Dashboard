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
import { upsert, clearRange, insertStatements, commitInOneTransaction, type Statement, type WriteFence } from "@/lib/db/upsert";
import { RepairRefusedError } from "./repair-guard";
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
  /** What a Meta repair wrote, for the caller to read back. Strict runs only. */
  written?: { daily: meta.MetaDailyRow[]; adRows: number };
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

export type AdsSyncOptions = {
  /**
   * A Meta repair: complete answers only, ad delivery adding up to account
   * delivery, the daily rows adding up to Meta's own total for the range (so a
   * day Meta omits is a day without delivery, not a lost one), attribution
   * actually fetched — or nothing is written. Google is not touched. The
   * scheduled run never sets this.
   */
  strict?: boolean;
  /** Ties the Meta write to an exact-row backup (see repair-guard.ts). */
  fence?: WriteFence;
};

type Delivery = { spend: number; impressions: number; clicks: number };
const addTo = (map: Map<string, Delivery>, key: string, row: Delivery) => {
  const sum = map.get(key) ?? { spend: 0, impressions: 0, clicks: 0 };
  map.set(key, { spend: sum.spend + row.spend, impressions: sum.impressions + row.impressions, clicks: sum.clicks + row.clicks });
};
const NONE: Delivery = { spend: 0, impressions: 0, clicks: 0 };

/**
 * Everything that stops a Meta repair, as sentences. Exported for testing without a network.
 *
 * Meta leaves out days on which nothing was delivered, so a missing date is
 * accepted as zero only when Meta's own total for the range (`totals`, a
 * separate request) equals the days it did return: then nothing can be missing.
 * Until 5 Dec 2026 every date had to show spend, which refused real months with
 * quiet days.
 */
export function metaRepairProblems(
  daily: meta.MetaDailyRow[],
  campaigns: meta.MetaCampaignRow[],
  startDate: string,
  endDate: string,
  totals: meta.MetaAccountTotal[],
): string[] {
  const problems: string[] = [];
  const inRange = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= startDate && date <= endDate;
  const accountDay = new Map<string, Delivery>();
  const accountSum = new Map<string, Delivery>();
  for (const row of daily) {
    if (!inRange(row.date)) { problems.push(`Meta returned ${row.date || "(no date)"}, outside the range`); continue; }
    const key = `${row.date}|${row.accountId}`;
    if (accountDay.has(key)) problems.push(`Meta returned ${row.date} twice for account ${row.accountId}`);
    accountDay.set(key, row);
    addTo(accountSum, row.accountId, row);
  }
  const adDay = new Map<string, Delivery>();
  for (const row of campaigns) {
    if (!inRange(row.date)) { problems.push(`Meta campaigns returned ${row.date || "(no date)"}, outside the range`); continue; }
    addTo(adDay, `${row.date}|${row.accountId}`, row);
  }
  for (const key of new Set([...accountDay.keys(), ...adDay.keys()])) {
    const account = accountDay.get(key) ?? NONE;
    const parts = adDay.get(key) ?? NONE;
    const [date, id] = key.split("|");
    // The ad-level rows are the account's delivery broken down; they must add up.
    if (Math.abs(account.spend - parts.spend) > 1) {
      problems.push(`${date}: account ${id} spent ${account.spend.toFixed(2)} but its ads add up to ${parts.spend.toFixed(2)}`);
    }
    if (account.impressions !== parts.impressions || account.clicks !== parts.clicks) {
      problems.push(`${date}: account ${id} had ${account.impressions} impressions / ${account.clicks} clicks but its ads add up to ${parts.impressions} / ${parts.clicks}`);
    }
  }
  const total = new Map<string, Delivery>();
  for (const row of totals) {
    if (row.since !== startDate || row.until !== endDate) {
      problems.push(`Meta's total for account ${row.accountId} covers ${row.since || "?"}..${row.until || "?"}, not ${startDate}..${endDate}`);
      continue;
    }
    if (total.has(row.accountId)) problems.push(`Meta returned two totals for account ${row.accountId}`);
    total.set(row.accountId, row);
  }
  for (const id of new Set([...accountSum.keys(), ...total.keys()])) {
    const days = accountSum.get(id) ?? NONE;
    const whole = total.get(id) ?? NONE;
    // A day lost from the daily answer shows here as a shortfall.
    if (Math.abs(days.spend - whole.spend) > 1 || days.impressions !== whole.impressions || days.clicks !== whole.clicks) {
      problems.push(
        `account ${id}: the daily rows add up to ${days.spend.toFixed(2)} / ${days.impressions} impressions / ${days.clicks} clicks, ` +
        `but Meta's total for ${startDate}..${endDate} is ${whole.spend.toFixed(2)} / ${whole.impressions} / ${whole.clicks}`,
      );
    }
  }
  // Nothing at all, from every account, cannot be told apart from an answer
  // that went missing whole; a repair never writes it as zero.
  if (daily.length === 0) problems.push(`Meta reported no delivery at all for ${startDate}..${endDate}; an entirely empty answer is not accepted as zero`);
  return problems;
}

export async function syncAds(
  startDate: string,
  endDate: string,
  options: AdsSyncOptions = {},
): Promise<AdsSyncResult> {
  const sql = requireSql();
  const platforms: AdsSyncResult["platforms"] = [];
  const warnings: string[] = [];
  let rowsWritten = 0;
  const strict = options.strict === true;
  const what = `Meta ${startDate} to ${endDate}`;
  if (strict && !meta.configured()) throw new RepairRefusedError(`${what} repair`, ["Meta is not configured"]);

  // Fetched once and shared: both platforms attribute against the same orders,
  // and Shopify's order history is the slowest call in this job.
  let attribution: VerifiedAttribution = new Map();
  try {
    attribution = await fetchAttribution(startDate, endDate);
  } catch (error) {
    // A repair exists to correct the attributed revenue as much as the spend;
    // writing zeros for it would be the error it was meant to fix.
    if (strict) {
      throw new RepairRefusedError(`${what} repair`, [
        `Shopify attribution could not be read — ${error instanceof Error ? error.message : String(error)}`,
      ]);
    }
    // Without attribution, spend is still worth recording — the screens will
    // simply show zero verified revenue rather than nothing at all.
    console.error("[sync:ads] attribution unavailable:", error);
  }

  // ---------------------------------------------------------------- meta
  if (meta.configured()) {
    let daily: meta.MetaDailyRow[];
    let campaigns: meta.MetaCampaignRow[];
    let totals: meta.MetaAccountTotal[] = [];
    try {
      [daily, campaigns, totals] = await Promise.all([
        meta.fetchAccountDaily(startDate, endDate, { complete: strict }),
        meta.fetchCampaignDaily(startDate, endDate, { complete: strict }),
        strict ? meta.fetchAccountTotals(startDate, endDate) : Promise.resolve([]),
      ]);
    } catch (error) {
      if (strict) {
        throw new RepairRefusedError(`${what} repair`, [`Meta could not be read — ${error instanceof Error ? error.message : String(error)}`]);
      }
      daily = [];
      campaigns = [];
      platforms.push({ platform: "meta", days: 0, campaigns: 0, error: error instanceof Error ? error.message : String(error) });
    }

    const fetchedMeta = !platforms.some((entry) => entry.platform === "meta");
    if (fetchedMeta && strict) {
      const problems = metaRepairProblems(daily, campaigns, startDate, endDate, totals);
      if (problems.length) throw new RepairRefusedError(`${what} repair`, problems);
    }

    // An empty answer over a range that holds Meta rows is a truncated
    // response, not a sudden end to advertising. Before, it deleted the range;
    // now it is refused and the stored rows stand.
    let emptyOverStored = false;
    if (fetchedMeta && daily.length === 0) {
      const held = (await sql.query(
        `SELECT count(*)::int AS n FROM platform_daily WHERE platform = 'meta' AND date BETWEEN $1::date AND $2::date`,
        [startDate, endDate],
      )) as Array<{ n?: unknown }>;
      const n = Number(held?.[0]?.n);
      if (!Number.isFinite(n) || n > 0) {
        emptyOverStored = true;
        platforms.push({
          platform: "meta", days: 0, campaigns: 0,
          error: `Meta returned nothing for ${startDate}..${endDate}, which holds spend; the stored rows were left as they are.`,
        });
      }
    }

    if (fetchedMeta && !emptyOverStored) {
      // Built in full, then sent as ONE transaction: both tables' rows for the
      // range are replaced together or not at all. Until 28 Nov 2026 this was a
      // delete and an insert per table, four requests, and a failure after a
      // delete left the range without spend.
      const dailyVerified = apportion(daily, attribution, "meta");
      const campaignVerified = apportion(campaigns, attribution, "meta");
      const write: Statement[] = [
        {
          text: `DELETE FROM platform_daily WHERE date BETWEEN $1::date AND $2::date AND platform = 'meta'`,
          values: [startDate, endDate],
        },
        ...insertStatements({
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
        }),
        {
          text: `DELETE FROM campaign_daily WHERE date BETWEEN $1::date AND $2::date AND platform = 'meta'`,
          values: [startDate, endDate],
        },
        ...insertStatements({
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
        }),
      ];
      if (strict) {
        // Any failure here is the caller's to classify: definite or unknown.
        await commitInOneTransaction(sql, write, { what, fence: options.fence });
        rowsWritten += dailyVerified.length + campaignVerified.length;
        platforms.push({ platform: "meta", days: daily.length, campaigns: campaigns.length });
        const adKeys = new Set(campaigns.map((row) => [row.date, row.accountId, row.campaignId, row.adsetId, row.adId].join("|")));
        return { rowsWritten, platforms, warnings, written: { daily, adRows: adKeys.size } };
      } else {
        try {
          await commitInOneTransaction(sql, write, { what });
          rowsWritten += dailyVerified.length + campaignVerified.length;
          platforms.push({ platform: "meta", days: daily.length, campaigns: campaigns.length });
        } catch (error) {
          platforms.push({ platform: "meta", days: 0, campaigns: 0, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }

  // A Meta repair touches Meta's rows and nothing else.
  if (strict) return { rowsWritten, platforms, warnings };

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
