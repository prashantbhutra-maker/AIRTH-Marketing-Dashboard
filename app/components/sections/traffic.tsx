/** Traffic Center — demand volume and its commercial quality. */

import { aggregate, compact, changeOf, money } from "@/lib/dashboard/analytics";
import type { ChannelShift, Day, TrafficSummary } from "@/lib/dashboard/types";
import { LineChart } from "../charts";
import { Metric, Panel, Unavailable } from "../ui";
import { unattributedShare } from "@/lib/metrics/traffic";

type Aggregate = ReturnType<typeof aggregate>;

export function Traffic({
  rows,
  previous,
  comparable,
  channels,
  shifts,
  channelsAvailable,
}: {
  rows: Day[];
  previous: Aggregate;
  /** False when the range has no earlier period, e.g. All Time. */
  comparable: boolean;
  channels: TrafficSummary[];
  shifts: ChannelShift[];
  channelsAvailable: boolean;
}) {
  const now = aggregate(rows);
  const revenuePerSession = now.sessions ? now.revenue / now.sessions : 0;
  const previousRevenuePerSession = previous.sessions ? previous.revenue / previous.sessions : 0;

  return <div className="page-stack">
    <div className="metric-grid"><Metric label="Sessions" value={compact(now.sessions)} change={changeOf(now.sessions, previous.sessions, comparable)} note="GA4" /><Metric label="Revenue / session" value={money(revenuePerSession)} change={changeOf(revenuePerSession, previousRevenuePerSession, comparable)} note="Commercial quality" /></div>
    <Panel title="Sessions trend" subtitle="GA4 sessions for the selected range"><LineChart rows={rows} series={[{ key: "sessions", label: "Sessions", color: "#ededed" }]} /></Panel>
    {shifts.length > 0 && <SessionShift shifts={shifts} />}
    {channelsAvailable
      ? <ChannelBreakdown channels={channels} />
      : <Unavailable title="Source / medium intelligence" text="Source, medium, landing page and unattributed revenue are not yet exposed in the web-app payload. The UI intentionally does not invent a channel ranking." />}
  </div>;
}

/**
 * Which channels account for a change in traffic.
 *
 * Sessions halving is not itself actionable — one channel stopping is. Ranked
 * by how much each moved rather than how large it is, because a channel holding
 * steady is not an answer to where the traffic went, however big it is.
 *
 * Orders are shown beside sessions deliberately: traffic falling while orders
 * hold is a channel that was sending people who never bought, and that is a
 * different situation from losing customers.
 */
function SessionShift({ shifts }: { shifts: ChannelShift[] }) {
  const total = shifts.reduce((sum, row) => sum + row.delta, 0);
  const moved = shifts.filter((row) => Math.abs(row.delta) > 0).slice(0, 8);
  const biggest = Math.max(...moved.map((row) => Math.abs(row.delta)), 1);

  return <Panel
    title="Where the sessions went"
    subtitle={`Against the previous period of equal length · net ${total >= 0 ? "+" : "−"}${compact(Math.abs(total))} sessions`}
  >
    <div className="shift-list">
      {moved.map((row) => {
        const down = row.delta < 0;
        return <div className="shift-row" key={row.channel}>
          <span className="shift-channel">{row.channel}</span>
          <span className="shift-bar" aria-hidden="true">
            <i
              className={down ? "down" : "up"}
              style={{ width: `${(Math.abs(row.delta) / biggest) * 100}%` }}
            />
          </span>
          <b className={down ? "negative" : undefined}>
            {down ? "−" : "+"}{compact(Math.abs(row.delta))}
          </b>
          <span className="shift-meta">
            {compact(row.priorSessions)} → {compact(row.sessions)}
            {row.changePct === null ? " · new" : ` · ${row.changePct >= 0 ? "+" : "−"}${Math.abs(Math.round(row.changePct))}%`}
          </span>
          <span className="shift-orders">
            {row.priorOrders} → {row.orders} orders
          </span>
        </div>;
      })}
    </div>
    <p className="footnote">Ranked by how much each channel moved, not by size. A channel with no sessions in the earlier period shows no percentage, because there is nothing to divide by.</p>
  </Panel>;
}

function ChannelBreakdown({ channels }: { channels: TrafficSummary[] }) {
  const unattributed = unattributedShare(channels);

  return <Panel title="Source and medium" subtitle={`Ranked by revenue · ${unattributed.toFixed(1)}% of revenue unattributed`}>
    <div className="channel-table">
      <div className="table-row header"><span>Source / medium</span><span>Sessions</span><span>Orders</span><span>Revenue</span><span>CVR</span><span>Rev / session</span></div>
      {channels.slice(0, 12).map((channel) => <div className="table-row" key={`${channel.source}-${channel.medium}`}><span>{channel.source} / {channel.medium}</span><span>{channel.sessions.toLocaleString("en-IN")}</span><span>{channel.orders.toLocaleString("en-IN")}</span><span>{money(channel.revenue)}</span><b>{channel.cvr.toFixed(2)}%</b><span>{money(channel.revenuePerSession)}</span></div>)}
    </div>
    <p className="footnote">Unattributed revenue is shown as its own row rather than being redistributed. Hiding it would overstate every attributed channel above.</p>
  </Panel>;
}
