/**
 * GA4 Intelligence — live activity in the last 30 minutes, plus historical sessions.
 *
 * The Realtime API genuinely cannot report state or acquisition channel, so this
 * screen states that limitation rather than approximating it from city data.
 */

import { compact } from "@/lib/dashboard/analytics";
import type { Day, Realtime } from "@/lib/dashboard/types";
import { Bars, LineChart } from "../charts";
import { Metric, Panel, RankList, Unavailable } from "../ui";

export function GA4({ realtime, rows }: { realtime?: Realtime["ga4"]; rows: Day[] }) {
  const cities = (realtime?.cities || []).slice(0, 8).map((x) => ({ label: `${x.city}, ${x.country}`, value: x.activeUsers }));

  return <div className="page-stack">
    <div className="metric-grid"><Metric label="Active users" value={compact(realtime?.summary?.activeUsers || 0)} note="Last 30 min" /><Metric label="Views" value={compact(realtime?.summary?.views || 0)} note="Last 30 min" /><Metric label="Events" value={compact(realtime?.summary?.events || 0)} note="Last 30 min" /><Metric label="Key events" value={compact(realtime?.summary?.keyEvents || 0)} note="Last 30 min" /></div>
    <div className="two-col"><Panel title="Live cities"><Bars items={cities.length ? cities : [{ label: "No active city data", value: 0 }]} /></Panel><Panel title="Live pages"><RankList items={(realtime?.pages || []).map((x) => ({ label: x.page, value: x.activeUsers, suffix: " active" }))} /></Panel></div>
    <Panel title="Historical sessions"><LineChart rows={rows} series={[{ key: "sessions", label: "Sessions", color: "#ededed" }]} /></Panel>
    <Unavailable title="Realtime state and acquisition channel" text={realtime?.limitations?.states || "GA4 Realtime does not support state or acquisition dimensions. Use historical GA4 reports for those analyses."} />
  </div>;
}
