/** Source and medium rollups, including the unattributed bucket. */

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
