/**
 * "Why did that day happen?"
 *
 * Leads with the answer — the largest factor — then shows the breakdown, then
 * coincident news. Factors the team can deliberately repeat are marked, because
 * the point is not to admire a good day but to cause another one.
 */

import { money, dateLabel } from "@/lib/dashboard/analytics";
import type { SpikeComparisonView, SpikeExplanationView } from "@/lib/dashboard/types";
import { Panel } from "../ui";

const share = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)}%`);

const signed = (value: number) => `${value >= 0 ? "+" : "−"}${money(Math.abs(value))}`;

/**
 * Both readings of the same day, because they answer different questions and
 * routinely disagree.
 *
 *   against last year   is this good *for November*?
 *   against two months  is this good compared with how we have been running?
 *
 * Entering the season a day is far above recent weeks and merely ordinary for
 * the time of year. Showing only the first hides that the business is climbing;
 * showing only the second calls the whole season a success. The gap between
 * them is the useful part.
 */
function Comparisons({ season, trend }: { season: SpikeComparisonView | null; trend: SpikeComparisonView | null }) {
  const row = (label: string, note: string, reading: SpikeComparisonView | null) => (
    <div className="spike-comparison">
      <span className="spike-comparison-label">{label}</span>
      {reading ? <>
        <b className={reading.delta >= 0 ? undefined : "negative"}>{signed(reading.delta)}</b>
        <span className="spike-comparison-meta">
          expected {money(reading.expected)} · {reading.changePct >= 0 ? "+" : "−"}
          {Math.abs(Math.round(reading.changePct))}% · {Math.abs(reading.score).toFixed(1)}σ
        </span>
      </> : <>
        <b className="spike-comparison-absent">—</b>
        <span className="spike-comparison-meta">{note}</span>
      </>}
    </div>
  );

  return <div className="spike-comparisons">
    {row("Compared with the same time last year", "we don\u2019t have last year for this date yet", season)}
    {row("Compared with the last two months", "fewer than four similar days to compare against", trend)}
  </div>;
}

/**
 * The one question worth answering first: was that us, or was it the calendar?
 *
 * Air purifiers sell on air quality, so a good November is not an achievement
 * and a quiet July is not a failure. The bar splits the day's gap over the
 * current run rate into the part the time of year predicted and the part left
 * over — and only the second part is worth trying to repeat.
 */
function SeasonSplit({ split }: { split: NonNullable<SpikeExplanationView["seasonal"]> }) {
  const seasonSize = Math.abs(split.fromSeason);
  const ownSize = Math.abs(split.beyondSeason);
  const total = seasonSize + ownSize || 1;
  const beat = split.beyondSeason >= 0;

  return <div className="season-split">
    <p className="season-split-label">How much was the time of year, and how much was you</p>
    <div className="season-bar">
      <span className="from-season" style={{ width: `${(seasonSize / total) * 100}%` }} />
      <span className={beat ? "beyond" : "beyond negative"} style={{ width: `${(ownSize / total) * 100}%` }} />
    </div>
    <div className="season-legend">
      <span><i className="from-season" />Expected at this time of year <b>{money(split.fromSeason)}</b></span>
      <span>
        <i className={beat ? "beyond" : "beyond negative"} />
        {beat ? "Better than the season alone" : "Below what the season alone suggested"} <b>{money(Math.abs(split.beyondSeason))}</b>
      </span>
      <span className="season-level">Your usual day lately <b>{money(split.level)}</b> a day</span>
    </div>
  </div>;
}

export function SpikePanel({ spikes }: { spikes: SpikeExplanationView[] }) {
  if (spikes.length === 0) return null;

  return <>
    {spikes.map((item) => {
      const up = item.spike.direction === "spike";
      return <Panel
        key={item.spike.date}
        title={`${dateLabel(item.spike.date)} — ${up ? "a much better day than usual" : "a much worse day than usual"}`}
        subtitle={`${money(item.spike.revenue)} on a day we would normally expect ${money(item.spike.expected)}, going by ${item.seasonal ? "this time of year" : "that day of the week"}`}
      >
        <p className="spike-headline">{item.headline}</p>

        {/* Before anything else, and before the money. If the checkout broke,
            every line in the table below describes the fault rather than a
            finding — and the response is to page somebody, not to read on. */}
        {item.checkout && <div className={`spike-diagnosis${item.checkout.operational ? " urgent" : ""}`}>
          <strong>{item.checkout.operational ? "Check this first — it may be a fault" : "What kind of day this was"}</strong>
          <b>{item.checkout.headline}</b>
          <p>{item.checkout.detail}</p>
        </div>}

        {/* Then whether it was bought. A rise on doubled spend is a purchase,
            and reading it as a win is how a business congratulates itself for
            spending money. */}
        {item.spendMove && item.spendMove.verdict !== "unclear" && <div className="spike-diagnosis">
          <strong>Did you buy this, or earn it?</strong>
          <b>{item.spendMove.headline}</b>
          <p>{item.spendMove.detail}</p>
        </div>}

        <Comparisons season={item.spike.season} trend={item.spike.trend} />
        {item.seasonal && <SeasonSplit split={item.seasonal} />}

        <div className="channel-table">
          <div className="table-row header"><span>What moved</span><span>How it changed</span><span>Worth</span><span>Share of the day</span><span>Can you repeat it?</span><span /></div>
          {item.factors.map((factor, index) => <div className="table-row" key={`${factor.kind}-${index}`}>
            <span>{factor.label}</span>
            <span>{factor.detail}</span>
            <b className={(factor.contribution ?? 0) >= 0 ? undefined : "negative"}>{factor.contribution === null ? "—" : money(factor.contribution)}</b>
            <span>{share(factor.share)}</span>
            <span>{factor.actionable ? "Yes" : "Not directly"}</span>
            <span />
          </div>)}
        </div>

        {item.context.length > 0 && <>
          <p className="spike-context-label">What else was in the news that day</p>
          <div className="news-list">{item.context.map((news) => <a key={news.url} href={news.url} target="_blank" rel="noreferrer noopener"><time>{news.state || "national"}</time>{news.title}<span>{news.coverage > 1 ? `${news.source} +${news.coverage - 1} more` : news.source}</span></a>)}</div>
        </>}

        <p className="footnote">{item.seasonal
          ? "The seasonal share is measured against the same dates last year, rescaled for how much the business has grown since. "
          : "There is no prior year for this date yet, so the comparison is to recent weeks and cannot separate a seasonal rise from a real one. "}
          Factors account for parts of the movement arithmetically — they describe where the money came from, not what caused it. News is shown because it coincided, never as evidence it drove sales.</p>
      </Panel>;
    })}
  </>;
}
