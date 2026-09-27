import type { Channel, Day } from "./types";

export const n = (value: unknown) => Number(value) || 0;
export const money = (value: number) => value >= 10_000_000 ? `₹${(value / 10_000_000).toFixed(2)}Cr` : value >= 100_000 ? `₹${(value / 100_000).toFixed(2)}L` : value >= 1_000 ? `₹${(value / 1_000).toFixed(1)}K` : `₹${Math.round(value).toLocaleString("en-IN")}`;
export const compact = (value: number) => Math.round(value).toLocaleString("en-IN");
export const pct = (value: number, digits = 1) => `${value.toFixed(digits)}%`;
/**
 * The change to display, or nothing when there is no earlier period.
 *
 * "All Time" has nothing before it, so every metric would be measured against
 * zero and reported as up 100%. Withholding the figure is the honest answer;
 * Metric already treats an absent change as nothing to draw.
 */
export const changeOf = (current: number, previous: number, comparable: boolean): number | undefined =>
  comparable ? delta(current, previous) : undefined;

export const delta = (current: number, previous: number) => previous ? (current - previous) / Math.abs(previous) * 100 : current ? 100 : 0;
export const parseDate = (value: string) => new Date(`${value}T00:00:00`);
// Date arithmetic lives in lib/dashboard/range.ts, which is UTC-in/UTC-out and
// tested under two timezones. `iso` and `shift` used to live here as a second,
// local-midnight implementation; mixing the two conventions is what put a day's
// revenue on the wrong date, so there is deliberately only one now.
export const dateLabel = (value: string) => value ? new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" }).format(parseDate(value)) : "—";

export function aggregate(rows: Day[]) {
  const revenue = rows.reduce((sum, row) => sum + n(row.revenue), 0);
  const orders = rows.reduce((sum, row) => sum + n(row.orders), 0);
  const sessions = rows.reduce((sum, row) => sum + n(row.sessions), 0);
  const spend = rows.reduce((sum, row) => sum + n(row.spend), 0);
  return { revenue, orders, sessions, spend, cvr: sessions ? orders / sessions * 100 : 0, aov: orders ? revenue / orders : 0, roas: spend ? revenue / spend : 0, cac: orders ? spend / orders : 0 };
}

export function channelAggregate(rows: Day[], key: "google" | "meta") {
  const total = rows.reduce((total, row) => {
    const channel: Channel = row[key] || {} as Channel;
    total.spend += n(channel.spend);
    total.revenue += n(channel.verifiedRevenue);
    total.orders += n(channel.verifiedOrders);
    total.clicks += n(channel.clicks);
    total.impressions += n(channel.impressions);
    return total;
  }, { spend: 0, revenue: 0, orders: 0, clicks: 0, impressions: 0 });
  return { ...total, roas: total.spend ? total.revenue / total.spend : 0, cac: total.orders ? total.spend / total.orders : 0, ctr: total.impressions ? total.clicks / total.impressions * 100 : 0 };
}

export function reason(current: number, previous: number, label: string) { const change = delta(current, previous); return `${label} ${change >= 0 ? "increased" : "decreased"} ${Math.abs(change).toFixed(1)}% from ${previous.toLocaleString("en-IN", { maximumFractionDigits: 2 })} to ${current.toLocaleString("en-IN", { maximumFractionDigits: 2 })}.`; }
