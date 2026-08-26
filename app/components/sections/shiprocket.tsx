/**
 * Shiprocket & checkout.
 *
 * Shiprocket is the designated source of truth for settled orders and revenue.
 * The Fastrr funnel beside it is a live operational signal — useful for spotting
 * a checkout breaking right now, but never used to restate official sales.
 */

import { aggregate, compact, delta, money, pct } from "@/lib/dashboard/analytics";
import type { Day, Realtime } from "@/lib/dashboard/types";
import { Bars, LineChart } from "../charts";
import { Decision, Metric, Panel } from "../ui";

type Aggregate = ReturnType<typeof aggregate>;

export function Shiprocket({
  rows,
  current,
  previous,
  realtime,
}: {
  rows: Day[];
  current: Aggregate;
  previous: Aggregate;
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
    <div className="metric-grid"><Metric label="Official orders" value={compact(current.orders)} change={delta(current.orders, previous.orders)} note="Shiprocket designated source" /><Metric label="Official revenue" value={money(current.revenue)} change={delta(current.revenue, previous.revenue)} note={`AOV ${money(current.aov)}`} /></div>
    <Panel title="Official commerce trend"><LineChart rows={rows} series={[{ key: "revenue", label: "Revenue", color: "#ededed" }, { key: "orders", label: "Orders", color: "#818cf8" }]} /></Panel>
    <div className="two-col"><Panel title="Fastrr live funnel" subtitle="Aggregate stages only; no customer PII"><Bars items={items} /></Panel><Panel title="Checkout status"><Decision tone={realtime?.fastrr?.available ? "good" : "warn"} title={realtime?.fastrr?.available ? "Webhook is reporting" : "Webhook unavailable"} body={`Checkout CVR ${pct(realtime?.fastrr?.checkoutConversionRate || 0)}. Treat this as a live operational signal; settled orders remain official in Shiprocket.`} /></Panel></div>
  </div>;
}
