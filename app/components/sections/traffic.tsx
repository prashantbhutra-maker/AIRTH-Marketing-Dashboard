/** Traffic Center — demand volume and its commercial quality. */

import { aggregate, compact, delta, money } from "@/lib/dashboard/analytics";
import type { Day, TrafficSummary } from "@/lib/dashboard/types";
import { LineChart } from "../charts";
import { Metric, Panel, Unavailable } from "../ui";
import { unattributedShare } from "@/lib/metrics/traffic";

type Aggregate = ReturnType<typeof aggregate>;

export function Traffic({
  rows,
  previous,
  channels,
  channelsAvailable,
}: {
  rows: Day[];
  previous: Aggregate;
  channels: TrafficSummary[];
  channelsAvailable: boolean;
}) {
  const now = aggregate(rows);
  const revenuePerSession = now.sessions ? now.revenue / now.sessions : 0;
  const previousRevenuePerSession = previous.sessions ? previous.revenue / previous.sessions : 0;

  return <div className="page-stack">
    <div className="metric-grid"><Metric label="Sessions" value={compact(now.sessions)} change={delta(now.sessions, previous.sessions)} note="GA4" /><Metric label="Revenue / session" value={money(revenuePerSession)} change={delta(revenuePerSession, previousRevenuePerSession)} note="Commercial quality" /></div>
    <Panel title="Sessions trend" subtitle="GA4 sessions for the selected range"><LineChart rows={rows} series={[{ key: "sessions", label: "Sessions", color: "#ededed" }]} /></Panel>
    {channelsAvailable
      ? <ChannelBreakdown channels={channels} />
      : <Unavailable title="Source / medium intelligence" text="Source, medium, landing page and unattributed revenue are not yet exposed in the web-app payload. The UI intentionally does not invent a channel ranking." />}
  </div>;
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
