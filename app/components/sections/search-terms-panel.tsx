/**
 * Search-term panels for the Google Ads Center.
 *
 * Two questions, kept separate because they are genuinely different: what you
 * chose to bid on (keywords), and what people actually typed (search terms).
 * The waste panel leads, because it is the one with money attached.
 *
 * Built from the existing `.channel-table` styles, so a screen that never had
 * these panels still looks native to the design.
 */

import { money } from "@/lib/dashboard/analytics";
import type { SearchTermSummary } from "@/lib/metrics/search-terms";
import { Panel } from "../ui";

export function SearchTermPanels({
  terms,
  wasted,
  wastedTotal,
}: {
  terms: SearchTermSummary[];
  wasted: SearchTermSummary[];
  wastedTotal: number;
}) {
  if (terms.length === 0 && wasted.length === 0) return null;

  return <>
    {wasted.length > 0 && (
      <Panel
        title="Queries spending without converting"
        subtitle={`${money(wastedTotal)} across ${wasted.length} search term${wasted.length === 1 ? "" : "s"} over ₹500 with no recorded conversion`}
      >
        <div className="channel-table">
          <div className="table-row header"><span>Search term</span><span>Campaign</span><span>Spend</span><span>Clicks</span><span>CPC</span><span>CTR</span></div>
          {wasted.map((entry) => <div className="table-row" key={`${entry.term}-${entry.matchType}`}><span>{entry.term}</span><span>{entry.campaignName}</span><b className="negative">{money(entry.spend)}</b><span>{entry.clicks.toLocaleString("en-IN")}</span><span>{money(entry.cpc)}</span><span>{entry.ctr.toFixed(2)}%</span></div>)}
        </div>
        <p className="footnote">Zero conversions here means zero <em>Google-recorded</em> conversions — UTM attribution does not reach individual queries, so this is the one place the platform&rsquo;s own count is the only evidence available. Treat it as a prompt to review, not proof of waste, and check the query is genuinely irrelevant before adding a negative keyword.</p>
      </Panel>
    )}

    {terms.length > 0 && (
      <Panel title="Search terms by spend" subtitle="What people actually typed, ranked by what it cost you">
        <div className="channel-table">
          <div className="table-row header"><span>Search term</span><span>Campaign</span><span>Spend</span><span>Clicks</span><span>CPC</span><span>Conv.</span></div>
          {terms.slice(0, 15).map((entry) => <div className="table-row" key={`${entry.term}-${entry.matchType}`}><span>{entry.term}</span><span>{entry.campaignName}</span><span>{money(entry.spend)}</span><span>{entry.clicks.toLocaleString("en-IN")}</span><span>{money(entry.cpc)}</span><b>{entry.googleConversions.toFixed(1)}</b></div>)}
        </div>
      </Panel>
    )}
  </>;
}
