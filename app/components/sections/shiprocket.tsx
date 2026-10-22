/**
 * Shiprocket & checkout.
 *
 * Shiprocket is the designated source of truth for settled orders and revenue.
 * The Fastrr funnel beside it is a live operational signal — useful for spotting
 * a checkout breaking right now, but never used to restate official sales.
 */

import { aggregate, compact, changeOf, dateLabel, money, pct } from "@/lib/dashboard/analytics";
import type { Day, Realtime } from "@/lib/dashboard/types";
import { Bars, LineChart } from "../charts";
import { Decision, Metric, Panel } from "../ui";

type Aggregate = ReturnType<typeof aggregate>;

export function Shiprocket({
  rows,
  current,
  previous,
  comparable,
  realtime,
}: {
  rows: Day[];
  current: Aggregate;
  previous: Aggregate;
  /** False when the range has no earlier period, e.g. All Time. */
  comparable: boolean;
  realtime?: Realtime;
}) {
  const funnel = realtime?.fastrr?.funnel;
  const items = [
    { label: "Cart initiated", value: funnel?.cartInitiated || 0 },
    { label: "Phone received", value: funnel?.phoneReceived || 0 },
    { label: "Payment initiated", value: funnel?.paymentInitiated || 0 },
    { label: "Order placed", value: funnel?.orderPlaced || 0 },
  ];

  return <div className="page-stack">
    <div className="metric-grid"><Metric label="Official orders" value={compact(current.orders)} change={changeOf(current.orders, previous.orders, comparable)} note="Shiprocket designated source" /><Metric label="Official revenue" value={money(current.revenue)} change={changeOf(current.revenue, previous.revenue, comparable)} note={`AOV ${money(current.aov)}`} /></div>
    <Panel title="Official commerce trend"><LineChart rows={rows} series={[{ key: "revenue", label: "Revenue", color: "#ededed" }, { key: "orders", label: "Orders", color: "#818cf8" }]} /></Panel>
    <Cancellations rows={rows} />
    <div className="two-col"><Panel title="Fastrr live funnel" subtitle="Aggregate stages only; no customer PII"><Bars items={items} /></Panel><Panel title="Checkout status"><Decision tone={realtime?.fastrr?.available ? "good" : "warn"} title={realtime?.fastrr?.available ? "Webhook is reporting" : "Webhook unavailable"} body={`Checkout CVR ${pct(realtime?.fastrr?.checkoutConversionRate || 0)}. Treat this as a live operational signal; settled orders remain official in Shiprocket.`} /></Panel></div>
  </div>;
}

/**
 * What the confirmation calls took back.
 *
 * COD orders are re-confirmed by phone the next day and some are cancelled on
 * that call. Revenue already excludes them, so the daily total was never wrong
 * — but the amount withdrawn appeared nowhere, and it is not small: a quarter
 * of August's gross. A number that large should be looked at, not merely
 * subtracted.
 *
 * The value now comes from Shopify, which is the source of orders and revenue.
 * Shopify zeroes a cancelled order's *current* total, which is why this figure
 * used to be Shiprocket's alone — the amount is taken from the total as
 * placed instead, so a cancellation reports what was actually lost.
 */
export function Cancellations({ rows }: { rows: Day[] }) {
  const days = rows
    .filter((row) => (row.cancelled ?? 0) > 0)
    .sort((a, b) => b.date.localeCompare(a.date));

  const orders = rows.reduce((sum, row) => sum + (row.cancelled ?? 0), 0);
  const value = rows.reduce((sum, row) => sum + (row.cancelledRevenue ?? 0), 0);
  const kept = rows.reduce((sum, row) => sum + (Number(row.revenue) || 0), 0);
  const gross = kept + value;
  const sharePct = gross > 0 ? (value / gross) * 100 : 0;

  if (!orders) {
    return <Panel title="Cancellations" subtitle="Orders withdrawn after they were placed">
      <p className="footnote">No cancellations recorded in this range.</p>
    </Panel>;
  }

  return <Panel
    title="Cancellations"
    subtitle={`${compact(orders)} orders worth ${money(value)} — ${pct(sharePct)} of gross`}
  >
    <div className="channel-table">
      <div className="table-row header">
        <span>Day</span><span>Kept</span><span>Cancelled</span><span>Value lost</span><span>Share of that day</span><span />
      </div>
      {days.map((row) => {
        const dayKept = Number(row.revenue) || 0;
        const lost = row.cancelledRevenue ?? 0;
        const dayGross = dayKept + lost;
        return <div className="table-row" key={row.date}>
          <span>{dateLabel(row.date)}</span>
          <span>{compact(row.orders)} · {money(dayKept)}</span>
          <span>{compact(row.cancelled ?? 0)} orders</span>
          <b className="negative">{money(lost)}</b>
          <span>{dayGross > 0 ? pct((lost / dayGross) * 100) : "—"}</span>
          <span />
        </div>;
      })}
    </div>
    <p className="footnote">Revenue above already excludes these, so nothing here is double-counted — this is what was withdrawn, not a correction to apply. Amounts come from Shiprocket; Shopify records that an order was cancelled but zeroes its value.</p>
  </Panel>;
}
