/**
 * GA4 Intelligence.
 *
 * Built to read the way GA4's own reports do: a day, a medium, a number. The
 * screen answers three questions in order — how many sessions are arriving,
 * where they came from, and what changed this week — because that is the order
 * someone actually asks them in.
 *
 * Live activity sits at the bottom rather than the top. It is a thirty-minute
 * window, which is the right thing for spotting a checkout breaking right now
 * and the wrong thing to open a screen with: it moves constantly and means
 * almost nothing on its own.
 */

import { compact } from "@/lib/dashboard/analytics";
import type { ChannelDayView, ChannelTrendView, Day, Realtime } from "@/lib/dashboard/types";
import { Bars, LineChart } from "../charts";
import { Metric, Panel, RankList } from "../ui";

/** Enough hues to separate the channels kept, in the order they rank. */
const SERIES_COLOURS = ["#ededed", "#818cf8", "#45d483", "#f3b950", "#ff6464", "#38bdf8", "#a78bfa"];

export function GA4({
  realtime,
  rows,
  days = [],
  channels = [],
  trend = [],
}: {
  realtime?: Realtime["ga4"];
  rows: Day[];
  days?: ChannelDayView[];
  channels?: string[];
  trend?: ChannelTrendView[];
}) {
  const dates = [...new Set(days.map((row) => row.date))].sort();
  const latest = dates.at(-1) ?? "";

  const total = days.reduce((sum, row) => sum + row.sessions, 0);
  const onLatest = days.filter((row) => row.date === latest);
  const latestTotal = onLatest.reduce((sum, row) => sum + row.sessions, 0);

  // One row per day, one column per channel — the shape the chart expects.
  const stacked = dates.map((date) => {
    const entry: Record<string, string | number> = { date };
    for (const channel of channels) entry[channel] = 0;
    for (const row of days.filter((item) => item.date === date)) entry[row.channel] = row.sessions;
    return entry;
  });

  return <div className="page-stack">
    <div className="metric-grid">
      <Metric label="Sessions" value={compact(total)} note={dates.length ? `${dates.length} days` : "No data"} />
      <Metric label="Busiest channel" value={topChannel(days)} note="By sessions in range" />
      <Metric label="Latest day" value={compact(latestTotal)} note={latest ? formatDay(latest) : "—"} />
      <Metric label="Active now" value={compact(realtime?.summary?.activeUsers || 0)} note="Last 30 min" />
    </div>

    <Panel
      title="Sessions by day"
      subtitle={channels.length ? `Split by ${channels.length} channels` : "GA4 sessions"}
    >
      {stacked.length > 1 && channels.length > 0
        ? <LineChart
            rows={stacked as unknown as Day[]}
            series={channels.map((channel, index) => ({
              key: channel,
              label: channel,
              color: SERIES_COLOURS[index % SERIES_COLOURS.length],
            }))}
          />
        : <LineChart rows={rows} series={[{ key: "sessions", label: "Sessions", color: "#ededed" }]} />}
    </Panel>

    <ByMedium days={days} dates={dates} />
    <Trend trend={trend} />

    <div className="two-col">
      <Panel title="Live cities" subtitle="Last 30 minutes">
        <Bars items={(realtime?.cities || []).slice(0, 8).map((city) => ({ label: `${city.city}, ${city.country}`, value: city.activeUsers }))} />
      </Panel>
      <Panel title="Live pages" subtitle="Last 30 minutes">
        <RankList items={(realtime?.pages || []).map((page) => ({ label: page.page, value: page.activeUsers, suffix: " active" }))} />
      </Panel>
    </div>
  </div>;
}

const formatDay = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(new Date(`${iso}T00:00:00`));

function topChannel(days: ChannelDayView[]): string {
  const totals = new Map<string, number>();
  for (const row of days) totals.set(row.channel, (totals.get(row.channel) ?? 0) + row.sessions);
  const best = [...totals.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : "—";
}

/**
 * Sessions by medium, one row per day.
 *
 * The most recent day first, because that is the one being asked about. Each
 * channel's share is drawn as a bar rather than only stated as a number: the
 * question is usually "what is this day made of", and proportion answers that
 * faster than five figures do.
 */
function ByMedium({ days, dates }: { days: ChannelDayView[]; dates: string[] }) {
  if (!days.length) {
    return <Panel title="Sessions by medium" subtitle="Where each day's visitors came from">
      <p className="footnote">No session data for this range. GA4 finishes processing a day up to 48 hours later.</p>
    </Panel>;
  }

  const recent = [...dates].reverse().slice(0, 14);

  return <Panel title="Sessions by medium" subtitle="Where each day's visitors came from, newest first">
    <div className="medium-days">
      {recent.map((date) => {
        const onDay = days.filter((row) => row.date === date && row.sessions > 0)
          .sort((a, b) => b.sessions - a.sessions);
        const dayTotal = onDay.reduce((sum, row) => sum + row.sessions, 0);
        if (!dayTotal) return null;

        return <div className="medium-day" key={date}>
          <div className="medium-day-head">
            <strong>{formatDay(date)}</strong>
            <span>{compact(dayTotal)} sessions</span>
          </div>
          <div className="medium-split" aria-hidden="true">
            {onDay.map((row, index) => <i
              key={row.channel}
              style={{
                width: `${(row.sessions / dayTotal) * 100}%`,
                background: SERIES_COLOURS[index % SERIES_COLOURS.length],
              }}
            />)}
          </div>
          <div className="medium-legend">
            {onDay.map((row, index) => <span key={row.channel}>
              <i style={{ background: SERIES_COLOURS[index % SERIES_COLOURS.length] }} />
              {row.channel} <b>{compact(row.sessions)}</b>
              <em>{Math.round((row.sessions / dayTotal) * 100)}%</em>
            </span>)}
          </div>
        </div>;
      })}
    </div>
  </Panel>;
}

/**
 * What changed this week, by channel.
 *
 * Three days against the three before them. A single day is mostly noise — a
 * weekend, a paused campaign — and is exactly the kind of thing that gets
 * over-read as a trend.
 */
function Trend({ trend }: { trend: ChannelTrendView[] }) {
  if (!trend.length) {
    return <Panel title="What changed" subtitle="Last 3 days against the 3 before">
      <p className="footnote">Six days of history are needed before a trend means anything. Pick a wider range.</p>
    </Panel>;
  }

  const rising = trend.filter((row) => row.delta > 0);
  const falling = trend.filter((row) => row.delta < 0);
  const headline = falling[0] && rising[0]
    ? `${falling[0].channel} is down and ${rising[0].channel} is up`
    : falling[0] ? `${falling[0].channel} is down` : rising[0] ? `${rising[0].channel} is up` : "Little movement";

  return <Panel title="What changed" subtitle={`Last 3 days against the 3 before · ${headline}`}>
    <div className="trend-list">
      {trend.slice(0, 8).map((row) => {
        const down = row.delta < 0;
        return <div className="trend-row" key={row.channel}>
          <span className="trend-channel">{row.channel}</span>
          <span className="trend-figures">{compact(row.earlier)} → {compact(row.recent)}</span>
          <b className={down ? "negative" : undefined}>
            {down ? "−" : "+"}{compact(Math.abs(row.delta))}
          </b>
          <span className="trend-pct">
            {row.changePct === null ? "new" : `${row.changePct >= 0 ? "+" : "−"}${Math.abs(Math.round(row.changePct))}%`}
          </span>
        </div>;
      })}
    </div>
    <p className="footnote">Totals over three days, not daily averages. A channel appearing for the first time shows no percentage, because there is nothing to compare it against.</p>
  </Panel>;
}
