/**
 * Meta and Google Ads centres.
 *
 * One component serves both: the two screens differ only in which channel they
 * read, and keeping them together guarantees the two platforms are always judged
 * by identical maths.
 *
 * Spend is platform truth. Orders and revenue are the verified commerce figures,
 * never the platform's self-reported conversions — mixing the two under one
 * label is how a dashboard quietly doubles its own ROAS.
 */

import { channelAggregate, changeOf, money, compact } from "@/lib/dashboard/analytics";
import type { CampaignSummary, Day, SearchTermSummaryView } from "@/lib/dashboard/types";
import { Bars, LineChart } from "../charts";
import { Decision, Metric, Panel, Unavailable } from "../ui";
import { CampaignTable } from "./campaign-table";
import { SearchTermPanels } from "./search-terms-panel";

export function AdsCenter({
  type,
  rows,
  previousRows,
  comparable,
  campaigns,
  campaignsAvailable,
  searchTerms = [],
  wastedTerms = [],
  wastedTermSpend = 0,
}: {
  type: "meta" | "google";
  rows: Day[];
  previousRows: Day[];
  /** False when the range has no earlier period, e.g. All Time. */
  comparable: boolean;
  campaigns: CampaignSummary[];
  campaignsAvailable: boolean;
  /** Google Ads only — Meta has no query-level equivalent. */
  searchTerms?: SearchTermSummaryView[];
  wastedTerms?: SearchTermSummaryView[];
  wastedTermSpend?: number;
}) {
  const now = channelAggregate(rows, type);
  const before = channelAggregate(previousRows, type);
  const label = type === "meta" ? "Meta" : "Google";

  return <div className="page-stack">
    <div className="metric-grid"><Metric label={`${label} spend`} value={money(now.spend)} change={changeOf(now.spend, before.spend, comparable)} invert note="Platform spend" /><Metric label="Verified revenue" value={money(now.revenue)} change={changeOf(now.revenue, before.revenue, comparable)} note="Commerce-attributed" /><Metric label="Verified orders" value={compact(now.orders)} change={changeOf(now.orders, before.orders, comparable)} note={`CAC ${money(now.cac)}`} /><Metric label="Verified ROAS" value={`${now.roas.toFixed(2)}×`} change={changeOf(now.roas, before.roas, comparable)} note="Revenue ÷ spend" /></div>
    <Panel title={`${label} verified economics`} subtitle="Spend is platform truth; orders and revenue use verified commerce attribution"><LineChart rows={rows} series={[{ key: `${type}.spend`, label: "Spend", color: "#818cf8" }, { key: `${type}.verifiedRevenue`, label: "Verified revenue", color: "#ededed" }]} /></Panel>
    <div className="two-col"><Panel title="Efficiency"><Bars items={[{ label: "ROAS", value: now.roas }, { label: "CAC ÷ 100", value: now.cac / 100 }, { label: "CTR %", value: now.ctr }]} /></Panel><Panel title="Decision note"><Decision tone={now.roas >= before.roas ? "good" : "warn"} title={now.roas >= before.roas ? "Efficiency improved" : "Efficiency weakened"} body={`${label} verified ROAS is ${now.roas.toFixed(2)}× versus ${before.roas.toFixed(2)}× in the comparison period. Review campaign/ad-level sheets before changing budgets.`} /></Panel></div>
    {campaignsAvailable
      ? <CampaignTable campaigns={campaigns} label={label} />
      : <Unavailable title="Campaign, ad set, creative and geography breakdowns" text="The daily API contract currently exposes channel totals. Detailed campaign and regional sheets must be added to the API contract before this screen can rank or recommend individual ads safely." />}
    {type === "google" && <SearchTermPanels terms={searchTerms} wasted={wastedTerms} wastedTotal={wastedTermSpend} />}
  </div>;
}
