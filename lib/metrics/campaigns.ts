/** Campaign rollups and the spend-efficiency judgements built on them. */

import type { CampaignRow, CampaignSummary } from "@/lib/dashboard/types";

/** Groups ad-level rows up to campaign level and derives efficiency once. */
export function summariseCampaigns(rows: CampaignRow[]): CampaignSummary[] {
  const groups = new Map<string, CampaignSummary>();

  for (const row of rows) {
    const key = `${row.platform}:${row.campaignId}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        platform: row.platform,
        campaignId: row.campaignId,
        campaignName: row.campaignName || row.campaignId || "(unnamed)",
        spend: 0,
        impressions: 0,
        clicks: 0,
        orders: 0,
        revenue: 0,
        roas: 0,
        cac: 0,
        ctr: 0,
      };
      groups.set(key, entry);
    }
    entry.spend += row.spend;
    entry.impressions += row.impressions;
    entry.clicks += row.clicks;
    entry.orders += row.verifiedOrders;
    entry.revenue += row.verifiedRevenue;
  }

  const summaries = [...groups.values()];
  for (const entry of summaries) {
    entry.roas = entry.spend ? entry.revenue / entry.spend : 0;
    entry.cac = entry.orders ? entry.spend / entry.orders : 0;
    entry.ctr = entry.impressions ? (entry.clicks / entry.impressions) * 100 : 0;
  }

  return summaries.sort((a, b) => b.spend - a.spend);
}

/** Weighted blended ROAS across a set of campaigns. */
export function blendedRoas(summaries: CampaignSummary[]): number {
  const spend = summaries.reduce((sum, entry) => sum + entry.spend, 0);
  const revenue = summaries.reduce((sum, entry) => sum + entry.revenue, 0);
  return spend ? revenue / spend : 0;
}

/**
 * Campaigns burning money.
 *
 * Two distinct failures, both real: spend with zero attributed orders, and spend
 * converting far below the account average. `minSpend` keeps trivial test
 * campaigns out — a campaign that spent ₹200 and made nothing is not a finding.
 *
 * Returned sorted by wasted rupees, because that is the order to act in.
 */
export function wastedSpend(
  summaries: CampaignSummary[],
  options: { minSpend?: number; targetRoas?: number } = {},
): Array<CampaignSummary & { wasted: number; reason: string }> {
  const minSpend = options.minSpend ?? 2_000;
  const target = options.targetRoas ?? blendedRoas(summaries);
  if (target <= 0) return [];

  return summaries
    .filter((entry) => entry.spend >= minSpend && entry.roas < target)
    .map((entry) => {
      // Spend that would have been needed to produce this revenue at target
      // efficiency; the excess is what the campaign is costing beyond its worth.
      const justifiedSpend = entry.revenue / target;
      return {
        ...entry,
        wasted: Math.max(0, entry.spend - justifiedSpend),
        reason:
          entry.orders === 0
            ? "Spending with no verified orders attributed."
            : `ROAS ${entry.roas.toFixed(2)}x against a ${target.toFixed(2)}x account average.`,
      };
    })
    .sort((a, b) => b.wasted - a.wasted);
}

/**
 * Campaigns worth more budget: beating the account average with enough volume
 * behind them to believe the number.
 */
export function scaleCandidates(
  summaries: CampaignSummary[],
  options: { minOrders?: number; targetRoas?: number } = {},
): CampaignSummary[] {
  const minOrders = options.minOrders ?? 10;
  const target = options.targetRoas ?? blendedRoas(summaries);
  if (target <= 0) return [];

  return summaries
    .filter((entry) => entry.orders >= minOrders && entry.roas > target * 1.15)
    .sort((a, b) => b.roas - a.roas);
}
