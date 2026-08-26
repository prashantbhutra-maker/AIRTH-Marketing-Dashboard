/**
 * Turns metrics into decisions.
 *
 * Every rule here is deterministic and states its evidence. Nothing is inferred
 * from a model, and nothing is asserted as causal — a news headline that
 * coincides with a revenue dip is context, not an explanation.
 *
 * Two principles run through all of it:
 *
 *  1. Minimum volume before judgement. A 12× ROAS on ₹400 of spend, or a 40%
 *     conversion rate from five sessions, is noise. Every rule has a floor.
 *  2. Never recommend an irreversible action from aggregates alone. Rules point
 *     at what to examine and quantify what is at stake; pausing a campaign stays
 *     a human decision made with campaign-level evidence in hand.
 */

import type {
  CampaignSummary,
  GeoSummary,
  Recommendation,
  TrafficSummary,
} from "@/lib/dashboard/types";
import { blendedRoas, scaleCandidates, wastedSpend } from "@/lib/metrics/campaigns";
import { scalingCandidates, underperformers } from "@/lib/metrics/geo";
import { unattributedShare } from "@/lib/metrics/traffic";
import type { aggregate } from "@/lib/dashboard/analytics";

type Aggregate = ReturnType<typeof aggregate>;

const inr = (value: number) =>
  value >= 10_000_000
    ? `₹${(value / 10_000_000).toFixed(2)}Cr`
    : value >= 100_000
      ? `₹${(value / 100_000).toFixed(2)}L`
      : value >= 1_000
        ? `₹${(value / 1_000).toFixed(1)}K`
        : `₹${Math.round(value).toLocaleString("en-IN")}`;

const changePct = (current: number, previous: number) =>
  previous ? ((current - previous) / Math.abs(previous)) * 100 : current ? 100 : 0;

export type InsightInput = {
  current: Aggregate;
  previous: Aggregate;
  campaigns: CampaignSummary[];
  cities: GeoSummary[];
  traffic: TrafficSummary[];
  /** Days in the selected range, used to express impact as a run rate. */
  rangeDays: number;
};

export function buildRecommendations(input: InsightInput): Recommendation[] {
  const { current, previous, campaigns, cities, traffic, rangeDays } = input;
  const found: Recommendation[] = [];

  // ------------------------------------------------------------ wasted spend
  const wasted = wastedSpend(campaigns);
  const totalWasted = wasted.reduce((sum, entry) => sum + entry.wasted, 0);

  if (wasted.length > 0 && totalWasted > 0) {
    const worst = wasted.slice(0, 3);
    found.push({
      id: "wasted-spend",
      kind: "cut",
      severity: totalWasted > current.spend * 0.15 ? "high" : "medium",
      title: `${inr(totalWasted)} in underperforming spend`,
      body:
        `${wasted.length} campaign${wasted.length === 1 ? "" : "s"} spent below the ` +
        `${blendedRoas(campaigns).toFixed(2)}× account average over ${rangeDays} days. ` +
        `Reallocating that budget at the account average would be worth roughly ` +
        `${inr(totalWasted * blendedRoas(campaigns))} in revenue. Verify at ad level before cutting.`,
      impact: totalWasted,
      evidence: worst.map(
        (entry) => `${entry.campaignName}: ${inr(entry.spend)} spent, ${entry.roas.toFixed(2)}× — ${entry.reason}`,
      ),
    });
  }

  // ------------------------------------------------------------ scale budget
  const scalable = scaleCandidates(campaigns);
  if (scalable.length > 0) {
    const top = scalable.slice(0, 3);
    found.push({
      id: "scale-campaigns",
      kind: "scale",
      severity: "medium",
      title: `${scalable.length} campaign${scalable.length === 1 ? "" : "s"} beating the account average`,
      body:
        `These are converting above the ${blendedRoas(campaigns).toFixed(2)}× blended rate with enough ` +
        `order volume to be trusted. Raise budgets incrementally — a step change in spend usually ` +
        `moves the audience and resets the efficiency you are trying to buy more of.`,
      impact: null,
      evidence: top.map(
        (entry) => `${entry.campaignName}: ${entry.roas.toFixed(2)}× on ${inr(entry.spend)}, ${entry.orders} orders`,
      ),
    });
  }

  // ------------------------------------------------------------- geography
  const geoScale = scalingCandidates(cities);
  if (geoScale.length > 0) {
    found.push({
      id: "geo-scale",
      kind: "scale",
      severity: "medium",
      title: `${geoScale.length} cit${geoScale.length === 1 ? "y" : "ies"} converting well above average`,
      body:
        "These cities already convert materially better than the blended rate at meaningful volume. " +
        "Geo-weighted budget or a city-specific creative test is the cheapest way to buy more of what " +
        "is already working.",
      impact: null,
      evidence: geoScale
        .slice(0, 4)
        .map((city) => `${city.city || city.state}: ${city.cvr.toFixed(2)}% CVR on ${city.sessions.toLocaleString("en-IN")} sessions`),
    });
  }

  const geoWeak = underperformers(cities);
  if (geoWeak.length > 0) {
    const wastedSessions = geoWeak.reduce((sum, city) => sum + city.sessions, 0);
    found.push({
      id: "geo-weak",
      kind: "investigate",
      severity: "medium",
      title: `${wastedSessions.toLocaleString("en-IN")} sessions converting below average`,
      body:
        "High traffic with weak conversion usually means one of three things: delivery is slow or " +
        "unavailable there, the creative is mismatched to the audience, or the traffic is low intent. " +
        "Check serviceability first — it is the cheapest to rule out.",
      impact: null,
      evidence: geoWeak
        .slice(0, 4)
        .map((city) => `${city.city || city.state}: ${city.cvr.toFixed(2)}% CVR on ${city.sessions.toLocaleString("en-IN")} sessions`),
    });
  }

  // --------------------------------------------------- efficiency movement
  const roasChange = changePct(current.roas, previous.roas);
  if (Math.abs(roasChange) >= 10 && previous.roas > 0) {
    const declining = roasChange < 0;
    found.push({
      id: "roas-movement",
      kind: declining ? "investigate" : "watch",
      severity: declining && Math.abs(roasChange) >= 25 ? "high" : "low",
      title: `Blended ROAS ${declining ? "fell" : "rose"} ${Math.abs(roasChange).toFixed(1)}%`,
      body:
        `${previous.roas.toFixed(2)}× to ${current.roas.toFixed(2)}× against the comparison period. ` +
        (declining
          ? "Check whether spend grew faster than revenue, or whether conversion rate moved — the two have different fixes."
          : "Confirm this is efficiency rather than a seasonal demand spike before treating it as headroom to spend into."),
      impact: null,
      evidence: [
        `Spend ${inr(previous.spend)} → ${inr(current.spend)}`,
        `Revenue ${inr(previous.revenue)} → ${inr(current.revenue)}`,
      ],
    });
  }

  // -------------------------------------------- spend up, revenue flat/down
  const spendChange = changePct(current.spend, previous.spend);
  const revenueChange = changePct(current.revenue, previous.revenue);
  if (spendChange >= 15 && revenueChange < spendChange * 0.5 && previous.spend > 0) {
    found.push({
      id: "spend-outpacing-revenue",
      kind: "cut",
      severity: "high",
      title: "Spend is growing faster than revenue",
      body:
        `Spend rose ${spendChange.toFixed(1)}% while revenue moved ${revenueChange.toFixed(1)}%. ` +
        "Additional budget is buying materially less than existing budget did, which usually means " +
        "the efficient audience is saturated. Hold spend flat until efficiency recovers.",
      impact: Math.max(0, current.spend - previous.spend),
      evidence: [
        `Spend ${inr(previous.spend)} → ${inr(current.spend)} (${spendChange >= 0 ? "+" : ""}${spendChange.toFixed(1)}%)`,
        `Revenue ${inr(previous.revenue)} → ${inr(current.revenue)} (${revenueChange >= 0 ? "+" : ""}${revenueChange.toFixed(1)}%)`,
      ],
    });
  }

  // --------------------------------------------------- conversion movement
  const cvrChange = changePct(current.cvr, previous.cvr);
  if (cvrChange <= -10 && previous.cvr > 0) {
    found.push({
      id: "cvr-decline",
      kind: "investigate",
      severity: Math.abs(cvrChange) >= 20 ? "high" : "medium",
      title: `Conversion rate fell ${Math.abs(cvrChange).toFixed(1)}%`,
      body:
        `${previous.cvr.toFixed(2)}% to ${current.cvr.toFixed(2)}%. With sessions at ` +
        `${current.sessions.toLocaleString("en-IN")}, recovering the previous rate would be worth roughly ` +
        `${inr(((previous.cvr - current.cvr) / 100) * current.sessions * current.aov)} over this period. ` +
        "Check the checkout funnel before the ad accounts — a site problem looks exactly like a media problem here.",
      impact: ((previous.cvr - current.cvr) / 100) * current.sessions * current.aov,
      evidence: [
        `Sessions ${previous.sessions.toLocaleString("en-IN")} → ${current.sessions.toLocaleString("en-IN")}`,
        `Orders ${previous.orders.toLocaleString("en-IN")} → ${current.orders.toLocaleString("en-IN")}`,
      ],
    });
  }

  // ------------------------------------------------------- attribution gap
  const unattributed = unattributedShare(traffic);
  if (unattributed >= 25) {
    found.push({
      id: "attribution-gap",
      kind: "investigate",
      severity: unattributed >= 40 ? "high" : "medium",
      title: `${unattributed.toFixed(1)}% of revenue has no attribution`,
      body:
        "That much unattributed revenue makes every channel ROAS on this dashboard a lower bound, " +
        "and makes budget decisions between channels unreliable. Check UTM tagging on paid links and " +
        "whether the checkout is preserving referrer data.",
      impact: null,
      evidence: [`Unattributed share of revenue: ${unattributed.toFixed(1)}%`],
    });
  }

  const severityRank = { high: 0, medium: 1, low: 2 };
  return found.sort((a, b) => {
    const bySeverity = severityRank[a.severity] - severityRank[b.severity];
    if (bySeverity !== 0) return bySeverity;
    // Within a severity, lead with the biggest quantified rupee impact.
    return (b.impact ?? 0) - (a.impact ?? 0);
  });
}
