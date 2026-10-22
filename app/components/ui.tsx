/**
 * Shared presentational primitives.
 *
 * Every section is built from these, so a spacing or state-colour change happens
 * once here rather than in nine places. The markup is deliberately unchanged
 * from the original inline definitions — the CSS in styles/ targets these exact
 * element shapes, and altering the nesting would silently restyle the dashboard.
 */

import type { ReactNode } from "react";
import { compact, delta, money, reason } from "@/lib/dashboard/analytics";
import type { aggregate } from "@/lib/dashboard/analytics";
import { channelAggregate } from "@/lib/dashboard/analytics";
import type { Day } from "@/lib/dashboard/types";

type Aggregate = ReturnType<typeof aggregate>;

/** A headline number with its period-over-period movement. */
export function Metric({
  label,
  value,
  change,
  note,
  invert,
}: {
  label: string;
  value: string;
  change?: number;
  note?: string;
  /** For cost metrics, where a decrease is the good direction. */
  invert?: boolean;
}) {
  const good = change === undefined ? true : invert ? change <= 0 : change >= 0;
  return <article className="metric-card"><div><span>{label}</span><i /></div><strong>{value}</strong><footer>{change !== undefined && <b className={good ? "positive" : "negative"}>{change >= 0 ? "↗" : "↘"} {Math.abs(change).toFixed(1)}%</b>}<small>{note}</small></footer></article>;
}

export function Panel({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return <section className="panel"><header><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div></header>{children}</section>;
}

/** A judgement with a tone, not a raw metric. */
export function Decision({
  tone,
  title,
  body,
}: {
  tone: "good" | "warn" | "neutral";
  title: string;
  body: string;
}) {
  return <article className={`decision ${tone}`}><i /><div><h3>{title}</h3><p>{body}</p></div></article>;
}

export function RankList({ items }: { items: { label: string; value: number; suffix?: string }[] }) {
  return <div className="rank-list">{items.length ? items.map((item, index) => <div key={`${item.label}-${index}`}><b>{index + 1}</b><span>{item.label}</span><strong>{compact(item.value)}{item.suffix}</strong></div>) : <p className="muted">No data in this window.</p>}</div>;
}

/**
 * Shown where a screen deliberately declines to display something.
 * Naming the missing contract is more useful than an empty chart, and stops the
 * UI inventing a ranking it has no data to support.
 */
export function Unavailable({ title, text }: { title: string; text: string }) {
  return <div className="unavailable"><span>DATA CONTRACT</span><div><h3>{title}</h3><p>{text}</p></div></div>;
}

/**
 * Shown while the daily history is still in flight.
 *
 * Deliberately distinct from Empty(). The realtime poll resolves in about a
 * second while the history request can take far longer, and both used to drive
 * one shared status — so the fast one reported "live", which un-gated the empty
 * state and made the dashboard announce "No rows in this range" about data it
 * had not fetched yet. That reads as a date-range problem, and sends you
 * looking for a bug in the filter rather than waiting four more seconds.
 */
export function Loading() {
  return <div className="empty"><b>Loading…</b><p>Fetching the daily history.</p></div>;
}

export function Empty() {
  return <div className="empty"><b>No rows in this range</b><p>Choose a date range that overlaps the available source data.</p></div>;
}

/** The four headline movements, each with a plain-language explanation. */
export function DriverList({ current, previous }: { current: Aggregate; previous: Aggregate }) {
  const drivers: Array<[string, number, number]> = [
    ["Revenue", current.revenue, previous.revenue],
    ["Sessions", current.sessions, previous.sessions],
    ["Conversion rate", current.cvr, previous.cvr],
    ["Average order value", current.aov, previous.aov],
  ];
  return <div className="driver-list">{drivers.map(([label, a, b]) => { const d = delta(Number(a), Number(b)); return <div key={String(label)}><span>{label}</span><b className={d >= 0 ? "positive" : "negative"}>{d >= 0 ? "+" : ""}{d.toFixed(1)}%</b><small>{reason(Number(a), Number(b), String(label))}</small></div>; })}</div>;
}

export function ChannelPanel({ name, rows, type }: { name: string; rows: Day[]; type: "meta" | "google" }) {
  const x = channelAggregate(rows, type);
  return <Panel title={`${name} verified performance`}><div className="channel-stats"><b>{money(x.spend)}<span>spend</span></b><b>{money(x.revenue)}<span>verified revenue</span></b><b>{x.roas.toFixed(2)}×<span>ROAS</span></b><b>{money(x.cac)}<span>CAC</span></b></div></Panel>;
}
