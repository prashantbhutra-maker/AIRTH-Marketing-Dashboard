/**
 * "Why did that day happen?"
 *
 * Leads with the answer — the largest factor — then shows the breakdown, then
 * coincident news. Factors the team can deliberately repeat are marked, because
 * the point is not to admire a good day but to cause another one.
 */

import { money, dateLabel } from "@/lib/dashboard/analytics";
import type { SpikeExplanationView } from "@/lib/dashboard/types";
import { Panel } from "../ui";

const share = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)}%`);

export function SpikePanel({ spikes }: { spikes: SpikeExplanationView[] }) {
  if (spikes.length === 0) return null;

  return <>
    {spikes.map((item) => {
      const up = item.spike.direction === "spike";
      return <Panel
        key={item.spike.date}
        title={`${dateLabel(item.spike.date)} — ${up ? "revenue spike" : "revenue slump"}`}
        subtitle={`${money(item.spike.revenue)} against a typical ${money(item.spike.expected)} for that weekday`}
      >
        <p className="spike-headline">{item.headline}</p>

        <div className="channel-table">
          <div className="table-row header"><span>Factor</span><span>What changed</span><span>Accounts for</span><span>Share</span><span>Repeatable</span><span /></div>
          {item.factors.map((factor, index) => <div className="table-row" key={`${factor.kind}-${index}`}>
            <span>{factor.label}</span>
            <span>{factor.detail}</span>
            <b className={(factor.contribution ?? 0) >= 0 ? undefined : "negative"}>{factor.contribution === null ? "—" : money(factor.contribution)}</b>
            <span>{share(factor.share)}</span>
            <span>{factor.actionable ? "yes" : "no"}</span>
            <span />
          </div>)}
        </div>

        {item.context.length > 0 && <>
          <p className="spike-context-label">What else was happening that day</p>
          <div className="news-list">{item.context.map((news) => <a key={news.url} href={news.url} target="_blank" rel="noreferrer noopener"><time>{news.state || "national"}</time>{news.title}<span>{news.coverage > 1 ? `${news.source} +${news.coverage - 1} more` : news.source}</span></a>)}</div>
        </>}

        <p className="footnote">Factors account for parts of the movement arithmetically — they describe where the money came from, not what caused it. News is shown because it coincided, never as evidence it drove sales.</p>
      </Panel>;
    })}
  </>;
}
