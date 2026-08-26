/**
 * Campaign ranking — "which ads are working".
 *
 * Built from the existing `.channel-table` / `.table-row` styles rather than new
 * ones, so a screen that never had a table still looks native to the design.
 *
 * Sorted by spend, not by ROAS: the campaigns worth your attention first are the
 * ones moving the most money, and a 12× ROAS on ₹400 is not a finding.
 */

import { money } from "@/lib/dashboard/analytics";
import type { CampaignSummary } from "@/lib/dashboard/types";
import { blendedRoas } from "@/lib/metrics/campaigns";
import { Panel } from "../ui";

export function CampaignTable({
  campaigns,
  label,
}: {
  campaigns: CampaignSummary[];
  label: string;
}) {
  if (campaigns.length === 0) {
    return <Panel title={`${label} campaigns`} subtitle="No campaign rows in this range"><p className="muted">No campaign activity was recorded for the selected period.</p></Panel>;
  }

  const target = blendedRoas(campaigns);

  return <Panel title={`${label} campaigns`} subtitle={`Ranked by spend · account average ${target.toFixed(2)}× ROAS`}>
    <div className="channel-table">
      <div className="table-row header"><span>Campaign</span><span>Spend</span><span>Verified revenue</span><span>Orders</span><span>ROAS</span><span>CAC</span></div>
      {campaigns.slice(0, 12).map((campaign) => <div className="table-row" key={`${campaign.platform}-${campaign.campaignId}`}><span>{campaign.campaignName}</span><span>{money(campaign.spend)}</span><span>{money(campaign.revenue)}</span><span>{campaign.orders.toLocaleString("en-IN")}</span><b className={campaign.roas >= target ? undefined : "negative"}>{campaign.roas.toFixed(2)}×</b><span>{campaign.orders ? money(campaign.cac) : "—"}</span></div>)}
    </div>
    <p className="footnote">Spend is platform-reported. Orders and revenue are verified against commerce data, so they will not match the numbers shown inside Meta or Google Ads.</p>
  </Panel>;
}
