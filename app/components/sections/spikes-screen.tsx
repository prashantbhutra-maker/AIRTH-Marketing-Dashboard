/**
 * "Why did that day happen?"
 *
 * Charts first, explanations underneath. A spike is a shape before it is a
 * number — seeing revenue jump on the 21st while spend stayed flat is what
 * makes the decomposition below worth reading. Reversing the order means
 * reading conclusions about days you have not looked at yet.
 *
 * The charts show the selected range; the explanations look across all loaded
 * history, since an unusual day is only unusual relative to its own weekday.
 */

import { aggregate, changeOf, money } from "@/lib/dashboard/analytics";
import type { Day, SpikeExplanationView } from "@/lib/dashboard/types";
import { LineChart } from "../charts";
import { Metric, Panel, Unavailable } from "../ui";
import { SpikePanel } from "./spike-panel";

type Aggregate = ReturnType<typeof aggregate>;

export function SpikesScreen({
  rows,
  current,
  previous,
  comparable,
  spikes,
  spikesChecked,
}: {
  rows: Day[];
  current: Aggregate;
  previous: Aggregate;
  /** False when the range has no earlier period, e.g. All Time. */
  comparable: boolean;
  spikes: SpikeExplanationView[];
  spikesChecked: boolean;
}) {
  // Only spikes inside the selected range, so the charts above and the
  // explanations below describe the same period.
  const from = rows[0]?.date ?? "";
  const to = rows.at(-1)?.date ?? "";
  const inRange = spikes.filter((item) => item.spike.date >= from && item.spike.date <= to);
  const outside = spikes.length - inRange.length;

  const best = rows.reduce<Day | null>((top, row) => (!top || row.revenue > top.revenue ? row : top), null);
  const worst = rows.reduce<Day | null>((low, row) => (!low || row.revenue < low.revenue ? row : low), null);

  return <div className="page-stack">
    <div className="metric-grid">
      <Metric label="Revenue" value={money(current.revenue)} change={changeOf(current.revenue, previous.revenue, comparable)} note={`${rows.length} days`} />
      <Metric label="Best day" value={best ? money(best.revenue) : "—"} note={best ? best.date : "no data"} />
      <Metric label="Weakest day" value={worst ? money(worst.revenue) : "—"} note={worst ? worst.date : "no data"} />
      <Metric label="Unusual days" value={String(inRange.length)} note={outside > 0 ? `${outside} more outside this range` : "in this range"} />
    </div>

    <Panel title="Revenue and spend" subtitle="Hover any point to read that day exactly">
      <LineChart rows={rows} series={[
        { key: "revenue", label: "Revenue", color: "#ededed" },
        { key: "spend", label: "Ad spend", color: "#818cf8" },
      ]} />
    </Panel>

    <div className="two-col">
      <Panel title="Orders and sessions" subtitle="Demand volume against traffic">
        <LineChart rows={rows} series={[
          { key: "orders", label: "Orders", color: "#45d483" },
          { key: "sessions", label: "Sessions", color: "#52a8ff" },
        ]} />
      </Panel>
      <Panel title="Conversion and basket" subtitle="The two rates behind every revenue movement">
        <LineChart rows={rows} series={[
          { key: "cvr", label: "CVR %", color: "#f3b950" },
          { key: "aov", label: "AOV", color: "#ededed" },
        ]} />
      </Panel>
    </div>

    {inRange.length > 0 && <SpikePanel spikes={inRange} />}

    {spikesChecked && inRange.length === 0 && (
      <Unavailable
        title={outside > 0 ? "No unusual days in this range" : "No unusual days found"}
        text={
          outside > 0
            ? `Every day in the selected range sits within normal variation for its weekday. ${outside} unusual day${outside === 1 ? " was" : "s were"} found elsewhere in the loaded history — widen the range to see ${outside === 1 ? "it" : "them"}.`
            : "Every day in the loaded history sits within normal variation for its weekday. A day is only judged once four comparable same-weekday days sit behind it, so this stays quiet rather than calling ordinary movement a spike."
        }
      />
    )}

    {!spikesChecked && (
      <Unavailable title="Looking for unusual days" text="Comparing each day against what that weekday normally earns." />
    )}

    <p className="footnote">
      Comparisons use a per-weekday baseline: Saturday is measured against other Saturdays, not against a flat average, so the normal weekly rhythm is not mistaken for a spike. Deviation uses median absolute deviation, which a handful of big days cannot inflate the way a standard deviation can.
    </p>
  </div>;
}
