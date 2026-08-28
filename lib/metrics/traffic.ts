/** Source and medium rollups, including the unattributed bucket. */

import { today } from "@/lib/metrics/range";
import type { TrafficRow, TrafficSummary } from "@/lib/dashboard/types";

/**
 * Groups traffic by source and medium.
 *
 * Blank source or medium becomes an explicit "(unattributed)" row rather than
 * being dropped. Silently discarding it makes attributed channels look like they
 * cover all revenue, which is how a dashboard talks its owner into over-crediting
 * paid media.
 */
export function summariseTraffic(rows: TrafficRow[]): TrafficSummary[] {
  const groups = new Map<string, TrafficSummary>();

  for (const row of rows) {
    const source = row.source.trim() || "(unattributed)";
    const medium = row.medium.trim() || "(none)";
    const key = `${source}|${medium}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = { source, medium, sessions: 0, orders: 0, revenue: 0, cvr: 0, revenuePerSession: 0 };
      groups.set(key, entry);
    }
    entry.sessions += row.sessions;
    entry.orders += row.orders;
    entry.revenue += row.revenue;
  }

  const summaries = [...groups.values()];
  for (const entry of summaries) {
    entry.cvr = entry.sessions ? (entry.orders / entry.sessions) * 100 : 0;
    entry.revenuePerSession = entry.sessions ? entry.revenue / entry.sessions : 0;
  }

  return summaries.sort((a, b) => b.revenue - a.revenue);
}

/** Share of revenue with no usable attribution — a data-quality signal. */
export function unattributedShare(summaries: TrafficSummary[]): number {
  const total = summaries.reduce((sum, entry) => sum + entry.revenue, 0);
  if (!total) return 0;
  const unattributed = summaries
    .filter((entry) => entry.source === "(unattributed)")
    .reduce((sum, entry) => sum + entry.revenue, 0);
  return (unattributed / total) * 100;
}

// ---------------------------------------------------------------------------
// Where the sessions went
// ---------------------------------------------------------------------------

/**
 * A readable channel name for a source/medium pair.
 *
 * GA4 reports dozens of source/medium combinations, which is the right level
 * for auditing a campaign and the wrong one for the question actually being
 * asked — traffic halved, what stopped? Grouping to the handful of channels a
 * marketing team recognises is what makes that answerable at a glance.
 *
 * Paid and organic Google are deliberately separate. They rise and fall for
 * completely different reasons, and merging them hides a budget cut behind
 * steady SEO, or the reverse.
 */
export function channelOf(source: string, medium: string): string {
  const s = source.trim().toLowerCase();
  const m = medium.trim().toLowerCase();

  if (!s || s === "(direct)" || s === "direct" || s === "(none)") return "Direct";
  if (/facebook|instagram|meta|^fb$|^ig$|fbads|igads/.test(s)) return "Meta";
  if (/google/.test(s)) {
    return /cpc|ppc|paid|sem/.test(m) ? "Google Ads" : "Google organic";
  }
  if (/whatsapp/.test(s)) return "WhatsApp";
  if (/youtube/.test(s)) return "YouTube";
  if (/bing|yahoo|duckduckgo/.test(s)) return "Other search";
  // GA4 writes several placeholders for traffic it could not attribute:
  // "(not set)", "(data not available)", "(none)". They are one thing.
  if (/^\(.*\)$/.test(s) || /not set|not available|unknown/.test(s)) return "Unattributed";
  if (/cpc|ppc|paid|display|cpm/.test(m)) return `${source.trim()} (paid)`;
  return source.trim();
}

export type ChannelShift = {
  channel: string;
  sessions: number;
  priorSessions: number;
  /** Signed change in sessions. */
  delta: number;
  /** Change as a percentage of the prior period. Null when the channel is new. */
  changePct: number | null;
  /** Share of the total movement this channel accounts for, 0 to 1. */
  shareOfMove: number;
  orders: number;
  priorOrders: number;
};

/**
 * Which channels account for a change in traffic, largest mover first.
 *
 * Ranked by absolute movement rather than size, because the question is what
 * changed. A channel holding steady at 400 sessions is not the answer to
 * "where did the traffic go", however large it is.
 */
export function compareTraffic(now: TrafficRow[], prior: TrafficRow[]): ChannelShift[] {
  const totals = new Map<string, { sessions: number; priorSessions: number; orders: number; priorOrders: number }>();

  const add = (rows: TrafficRow[], key: "sessions" | "priorSessions") => {
    const orderKey = key === "sessions" ? "orders" : "priorOrders";
    for (const row of rows) {
      const channel = channelOf(row.source, row.medium);
      const entry = totals.get(channel)
        ?? { sessions: 0, priorSessions: 0, orders: 0, priorOrders: 0 };
      entry[key] += Number(row.sessions) || 0;
      entry[orderKey] += Number(row.orders) || 0;
      totals.set(channel, entry);
    }
  };
  add(now, "sessions");
  add(prior, "priorSessions");

  // The denominator is the total movement, not the total sessions: a channel
  // "accounts for 60% of the drop" is the useful statement, and it only makes
  // sense against how much moved.
  const totalMove = [...totals.values()]
    .reduce((sum, entry) => sum + Math.abs(entry.sessions - entry.priorSessions), 0);

  return [...totals.entries()]
    .map(([channel, entry]) => {
      const delta = entry.sessions - entry.priorSessions;
      return {
        channel,
        sessions: entry.sessions,
        priorSessions: entry.priorSessions,
        delta,
        changePct: entry.priorSessions > 0 ? (delta / entry.priorSessions) * 100 : null,
        shareOfMove: totalMove > 0 ? Math.abs(delta) / totalMove : 0,
        orders: entry.orders,
        priorOrders: entry.priorOrders,
      };
    })
    .filter((row) => row.sessions > 0 || row.priorSessions > 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}

/** Sessions for one channel on one day. */
export type ChannelDay = { date: string; channel: string; sessions: number };

/**
 * Sessions per channel per day, for the channels that actually matter.
 *
 * GA4's own reports work this way — a day, a medium, a number — and it is the
 * shape a person reads without being taught anything. Everything below the top
 * few channels is collapsed into "Other", because a legend with twenty entries
 * is a legend nobody reads.
 */
export function dailyByChannel(rows: TrafficRow[], topN = 6): { days: ChannelDay[]; channels: string[] } {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const channel = channelOf(row.source, row.medium);
    totals.set(channel, (totals.get(channel) ?? 0) + (Number(row.sessions) || 0));
  }

  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const kept = new Set(ranked.slice(0, topN).map(([channel]) => channel));
  const hasRest = ranked.length > topN;

  const grid = new Map<string, number>();
  for (const row of rows) {
    const raw = channelOf(row.source, row.medium);
    const channel = kept.has(raw) ? raw : "Other";
    const key = `${row.date}|${channel}`;
    grid.set(key, (grid.get(key) ?? 0) + (Number(row.sessions) || 0));
  }

  const days: ChannelDay[] = [...grid.entries()].map(([key, sessions]) => {
    const [date, channel] = key.split("|");
    return { date, channel, sessions };
  }).sort((a, b) => a.date.localeCompare(b.date) || b.sessions - a.sessions);

  return {
    days,
    channels: [...ranked.slice(0, topN).map(([channel]) => channel), ...(hasRest ? ["Other"] : [])],
  };
}

export type ChannelTrend = {
  channel: string;
  recent: number;
  earlier: number;
  delta: number;
  changePct: number | null;
};

/**
 * Each channel's last three days against the three before them.
 *
 * Three days rather than one because a single day is mostly noise — a weekend,
 * a paused campaign, a slow news day — and mostly what a reader would
 * over-interpret. Three is short enough to catch something turning this week
 * and long enough that one quiet Sunday does not invent a trend.
 */
export function channelTrend(rows: TrafficRow[], windowDays = 3, todayDate = today()): ChannelTrend[] {
  // Today is still being counted — GA4 keeps processing a day for up to 48
  // hours, and a partial day at the end of the window makes every channel look
  // like it is falling, every day. Comparing complete days is the only version
  // of this that is not misleading by construction.
  const dates = [...new Set(rows.map((row) => row.date))].filter((date) => date < todayDate).sort();
  if (dates.length < windowDays * 2) return [];

  const recentDates = new Set(dates.slice(-windowDays));
  const earlierDates = new Set(dates.slice(-windowDays * 2, -windowDays));

  const totals = new Map<string, { recent: number; earlier: number }>();
  for (const row of rows) {
    const bucket = recentDates.has(row.date) ? "recent" : earlierDates.has(row.date) ? "earlier" : null;
    if (!bucket) continue;
    const channel = channelOf(row.source, row.medium);
    const entry = totals.get(channel) ?? { recent: 0, earlier: 0 };
    entry[bucket] += Number(row.sessions) || 0;
    totals.set(channel, entry);
  }

  return [...totals.entries()]
    .map(([channel, entry]) => ({
      channel,
      recent: entry.recent,
      earlier: entry.earlier,
      delta: entry.recent - entry.earlier,
      changePct: entry.earlier > 0 ? ((entry.recent - entry.earlier) / entry.earlier) * 100 : null,
    }))
    .filter((row) => row.recent > 0 || row.earlier > 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}
