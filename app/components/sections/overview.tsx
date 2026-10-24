/** Executive dashboard — the four headline numbers and what moved them. */

import { aggregate, compact, changeOf, money } from "@/lib/dashboard/analytics";
import type { Day, Realtime } from "@/lib/dashboard/types";
import { LineChart } from "../charts";
import { ChannelPanel, DriverList, Metric, Panel } from "../ui";
import { Cancellations } from "./shiprocket";

type Aggregate = ReturnType<typeof aggregate>;

export function Overview({
  rows,
  previousRows,
  current,
  previous,
  comparable,
  realtime,
}: {
  rows: Day[];
  previousRows: Day[];
  current: Aggregate;
  previous: Aggregate;
  /** False when the range has no earlier period, e.g. All Time. */
  comparable: boolean;
  realtime?: Realtime;
}) {
  const cancelledOrders = rows.reduce((sum, row) => sum + (Number(row.cancelled) || 0), 0);
  const cancelledValue = rows.reduce((sum, row) => sum + (Number(row.cancelledRevenue) || 0), 0);
  const previousCancelled = previousRows.reduce((sum, row) => sum + (Number(row.cancelled) || 0), 0);

  const metrics = [
    { label: "Official revenue", value: money(current.revenue), change: changeOf(current.revenue, previous.revenue, comparable), note: "Shopify · online orders only" },
    { label: "Official orders", value: compact(current.orders), change: changeOf(current.orders, previous.orders, comparable), note: `AOV ${money(current.aov)}` },
    { label: "GA4 sessions", value: compact(current.sessions), change: changeOf(current.sessions, previous.sessions, comparable), note: `${current.cvr.toFixed(2)}% CVR` },
    // Spend rising is not automatically good news, so this card inverts the tone.
    { label: "Total ad spend", value: money(current.spend), change: changeOf(current.spend, previous.spend, comparable), note: `${current.roas.toFixed(2)}× blended ROAS`, invert: true },
    // Revenue already excludes these, so the total was never wrong — but the
    // amount withdrawn appeared nowhere on the opening screen, and a quarter
    // of one month's gross went back on confirmation calls.
    {
      label: "Cancelled",
      value: compact(cancelledOrders),
      change: changeOf(cancelledOrders, previousCancelled, comparable),
      note: cancelledValue > 0 ? `${money(cancelledValue)} withdrawn` : "none in this range",
      invert: true,
    },
  ];

  return <div className="page-stack">
    <div className="metric-grid">{metrics.map((metric) => <Metric key={metric.label} {...metric} />)}</div>
    <Cancellations rows={rows} />
    <div className="two-col wide-left">
      <Panel title="Revenue and spend" subtitle="Daily official revenue against paid-media investment"><LineChart rows={rows} series={[{ key: "revenue", label: "Revenue", color: "#ededed" }, { key: "spend", label: "Spend", color: "#818cf8" }]} /></Panel>
      <Panel title="Live now" subtitle="Last 30 minutes / checkout webhook">
        <div className="live-kpis"><b>{realtime?.ga4?.summary?.activeUsers ?? 0}<span>active users</span></b><b>{realtime?.fastrr?.funnel?.cartInitiated ?? 0}<span>carts</span></b><b>{realtime?.fastrr?.funnel?.orderPlaced ?? 0}<span>orders</span></b></div>
        <p className="live-today-label">Today so far</p>
        <div className="live-today"><span>Carts<b>{realtime?.fastrr?.today?.cartInitiated ?? 0}</b></span><span>Phone<b>{realtime?.fastrr?.today?.phoneReceived ?? 0}</b></span><span>Payment<b>{realtime?.fastrr?.today?.paymentInitiated ?? 0}</b></span><span>Orders<b>{realtime?.fastrr?.today?.orderPlaced ?? 0}</b></span></div>
        <p className="muted">{realtime?.fastrr?.lastEventAt ? `Last checkout event ${new Date(realtime.fastrr.lastEventAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}. ` : ""}Live figures refresh about every 45 seconds. Historical source refreshes remain scheduled separately.</p>
      </Panel>
    </div>
    <div className="two-col"><ChannelPanel name="Meta" rows={rows} type="meta" /><ChannelPanel name="Google" rows={rows} type="google" /></div>
    <Panel title="What changed" subtitle="Deterministic signals from the selected and comparison periods"><DriverList current={current} previous={previous} /></Panel>
  </div>;
}
