/**
 * Insights & actions.
 *
 * The original screen compared a handful of aggregates. This keeps those
 * comparisons and adds the recommendation engine on top, so the screen answers
 * "what should we do" rather than only "what changed".
 */

import { aggregate, channelAggregate, dateLabel, delta, reason } from "@/lib/dashboard/analytics";
import type { Day, NewsItem, Recommendation, SpikeExplanationView } from "@/lib/dashboard/types";
import { Decision, Panel, RankList, Unavailable } from "../ui";
import { SpikePanel } from "./spike-panel";

type Aggregate = ReturnType<typeof aggregate>;

const money = (value: number) =>
  value >= 10_000_000
    ? `₹${(value / 10_000_000).toFixed(2)}Cr`
    : value >= 100_000
      ? `₹${(value / 100_000).toFixed(2)}L`
      : value >= 1_000
        ? `₹${(value / 1_000).toFixed(1)}K`
        : `₹${Math.round(value).toLocaleString("en-IN")}`;

/** Recommendation kinds map onto the three tones the design already defines. */
const TONE: Record<Recommendation["kind"], "good" | "warn" | "neutral"> = {
  scale: "good",
  cut: "warn",
  investigate: "warn",
  watch: "neutral",
};

export function Insights({
  rows,
  current,
  previous,
  recommendations,
  news,
  spikes,
  spikesChecked,
}: {
  rows: Day[];
  current: Aggregate;
  previous: Aggregate;
  recommendations: Recommendation[];
  news: NewsItem[];
  spikes: SpikeExplanationView[];
  spikesChecked: boolean;
}) {
  const meta = channelAggregate(rows, "meta");
  const google = channelAggregate(rows, "google");

  const actions = [
    { tone: current.roas < previous.roas ? "warn" : "good", title: `Blended ROAS ${current.roas < previous.roas ? "declined" : "improved"}`, body: reason(current.roas, previous.roas, "Blended ROAS") },
    { tone: current.cvr < previous.cvr ? "warn" : "good", title: `CVR ${current.cvr < previous.cvr ? "needs attention" : "is supporting growth"}`, body: reason(current.cvr, previous.cvr, "CVR") },
    { tone: meta.roas >= google.roas ? "good" : "neutral", title: `${meta.roas >= google.roas ? "Meta" : "Google"} leads verified ROAS`, body: `Meta ${meta.roas.toFixed(2)}× versus Google ${google.roas.toFixed(2)}×. Confirm campaign-level distribution before reallocating spend.` },
  ];

  return <div className="page-stack">
    <SpikePanel spikes={spikes} />
    {spikesChecked && spikes.length === 0 && (
      <Unavailable title="No unusual days found" text="Every day in the loaded history sits within normal variation for its weekday. Once more history is synced, days that genuinely stand out will be explained here — what moved, which states and campaigns accounted for it, and what was happening that day." />
    )}
    <div className="insight-grid">{actions.map((a) => <Decision key={a.title} tone={a.tone as "good" | "warn" | "neutral"} title={a.title} body={a.body} />)}</div>
    <Panel title="Daily anomaly scan" subtitle="Largest revenue movements inside the selected period"><RankList items={rows.slice(1).map((row, index) => ({ label: dateLabel(row.date), value: Math.abs(delta(row.revenue, rows[index].revenue)), suffix: "% movement" })).sort((a, b) => b.value - a.value).slice(0, 8)} /></Panel>
    {recommendations.length > 0
      ? <RecommendationList recommendations={recommendations} />
      : <Unavailable title="Automated pause recommendations" text="No campaign should be paused from channel-level aggregates. Recommendations will become actionable only after campaign/ad payloads include spend, verified sales, attribution window and minimum-volume safeguards." />}
    {news.length > 0 && <NewsPanel news={news} />}
  </div>;
}

function RecommendationList({ recommendations }: { recommendations: Recommendation[] }) {
  const quantified = recommendations.reduce((sum, item) => sum + (item.impact ?? 0), 0);

  return <Panel title="What needs attention" subtitle={quantified > 0 ? `${money(quantified)} of quantified impact across ${recommendations.length} findings` : `${recommendations.length} findings from the selected period`}>
    {recommendations.map((item) => <div className="decision-block" key={item.id}>
      <Decision tone={TONE[item.kind]} title={item.impact ? `${item.title} · ${money(item.impact)}` : item.title} body={item.body} />
      <ul className="evidence">{item.evidence.map((line) => <li key={line}>{line}</li>)}</ul>
    </div>)}
    <p className="footnote">Findings are deterministic and volume-gated. Nothing here is auto-applied — confirm at campaign or ad level before changing budgets.</p>
  </Panel>;
}

function NewsPanel({ news }: { news: NewsItem[] }) {
  return <Panel title="Market context" subtitle="Headlines only — context for interpreting a movement, never proof of its cause">
    <div className="news-list">{news.slice(0, 8).map((item) => <a key={item.url} href={item.url} target="_blank" rel="noreferrer noopener"><time>{item.publishedAt ? dateLabel(item.publishedAt.slice(0, 10)) : "—"}</time>{item.title}<span>{item.source}</span></a>)}</div>
  </Panel>;
}
