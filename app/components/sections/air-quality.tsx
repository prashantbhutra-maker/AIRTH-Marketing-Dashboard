"use client";

import { useEffect, useState } from "react";
import { money } from "@/lib/dashboard/analytics";
import { coverageNote, emptyRangeMessage, type ZoneSummary } from "@/lib/metrics/air-quality";
import { todayInReportingZone } from "@/lib/dashboard/range";
import { Metric, Panel, Unavailable } from "../ui";

type Coverage = { first: string; last: string; days: number } | null;

type Zone = ZoneSummary & {
  orders: number;
  revenue: number;
  effect: { gapPoints: number; z: number; observations: number } | null;
  strength: string;
};

type Series = {
  zone: string;
  air: Array<{ date: string; pm25: number | null; peak: number | null }>;
  orders: Array<{ date: string; orders: number }>;
} | null;

type Payload = {
  available: boolean;
  coverage?: Coverage;
  overall: { zones: number; worst: Zone | null; cleanest: Zone | null; pm25Mean: number | null; unhealthyZones: number };
  zones: Zone[];
  series: Series;
};

const EMPTY: Payload = {
  available: false, coverage: null,
  overall: { zones: 0, worst: null, cleanest: null, pm25Mean: null, unhealthyZones: 0 },
  zones: [], series: null,
};

const pm = (value: number | null) => (value === null ? "—" : value.toFixed(1));
const n = (value: number) => value.toLocaleString("en-IN");
const day = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(new Date(`${iso}T00:00:00`));

/** CPCB bands carry their own colour language; reusing it avoids inventing one. */
function categoryClass(category: string | null): string {
  if (!category) return "";
  return `aqi-${category.toLowerCase().replace(/\s+/g, "-")}`;
}

export function AirQuality({ start, end }: { start: string; end: string }) {
  const [focus, setFocus] = useState("");
  const requestKey = `${start}|${end}|${focus}`;
  const [result, setResult] = useState<{ key: string; data: Payload }>({ key: "", data: EMPTY });
  const answered = result.key === requestKey;
  const data = answered ? result.data : EMPTY;
  const loading = Boolean(start && end) && !answered;

  useEffect(() => {
    if (!start || !end) return;
    let cancelled = false;
    const query = new URLSearchParams({ start, end });
    if (focus) query.set("zone", focus);
    fetch(`/api/metrics/air-quality?${query}`, { cache: "no-store" })
      .then((response) => response.json())
      // Coverage is kept even when the range has nothing: it is what lets the
      // empty state say "collection stopped on the 12th" instead of "nothing
      // is stored", which are different facts with different remedies.
      .then((body) => { if (!cancelled) setResult({ key: requestKey, data: body.available ? body : { ...EMPTY, coverage: body.coverage ?? null } }); })
      .catch(() => { if (!cancelled) setResult({ key: requestKey, data: EMPTY }); });
    return () => { cancelled = true; };
  }, [start, end, focus, requestKey]);

  // Clearing the focused zone when the dates change, during render rather than
  // in an effect, so the old zone's series never paints under the new range.
  const range = `${start}|${end}`;
  const [seenRange, setSeenRange] = useState(range);
  if (seenRange !== range) {
    setSeenRange(range);
    setFocus("");
  }

  if (!data.available && !loading) {
    return <div className="page-stack"><Unavailable
      title="Air quality"
      text={emptyRangeMessage(data.coverage ?? null, start, end, todayInReportingZone())}
    /></div>;
  }

  const { overall } = data;

  return <div className="page-stack">
    <div className="metric-grid">
      <Metric label="Zones measured" value={n(overall.zones)} note={`${overall.unhealthyZones} averaging Poor or worse`} />
      <Metric label="Average PM2.5" value={pm(overall.pm25Mean)} note="µg/m³ across every zone" />
      <Metric label="Worst air" value={overall.worst?.zone ?? "—"} note={overall.worst ? `${pm(overall.worst.pm25Mean)} µg/m³ average` : ""} />
      <Metric label="Cleanest" value={overall.cleanest?.zone ?? "—"} note={overall.cleanest ? `${pm(overall.cleanest.pm25Mean)} µg/m³ average` : ""} />
    </div>

    <Panel title="Air quality by zone" subtitle={coverageNote(data.coverage ?? null, start, end, todayInReportingZone())}>
      <div className="source-tag">
        <i />
        Open-Meteo · hourly PM2.5 reduced to a daily mean and peak · CPCB bands
      </div>
      <div className="channel-table">
        <div className="table-row header">
          <span>Zone</span><span>State</span><span>Avg PM2.5</span><span>Worst day</span>
          <span>Peak</span><span>Poor+ days</span><span>Latest</span>
        </div>
        {data.zones.map((zone) => <div
          className={`table-row${focus === zone.zone ? " selected" : ""}`}
          key={zone.zone}
          onClick={() => setFocus(focus === zone.zone ? "" : zone.zone)}
          style={{ cursor: "pointer" }}
        >
          <b>{zone.zone}</b>
          <span>{zone.state || "—"}</span>
          <span>{pm(zone.pm25Mean)}</span>
          <span>{zone.worstDay ? `${pm(zone.worstDay.pm25)} · ${day(zone.worstDay.date)}` : "—"}</span>
          <span>{pm(zone.peak)}</span>
          <span>{zone.days ? `${zone.unhealthyDays} / ${zone.days}` : "—"}</span>
          <span className={categoryClass(zone.latest?.category ?? null)}>
            {zone.latest?.category ?? "—"}
          </span>
        </div>)}
      </div>
      <p className="muted">
        PM2.5 in µg/m³. CPCB bands: Good ≤30, Satisfactory ≤60, Moderate ≤90, Poor ≤120,
        Very Poor ≤250, Severe above. &ldquo;Poor+ days&rdquo; counts days a customer would notice.
        Click a zone for its daily series.
      </p>
    </Panel>

    {data.series && <Panel
      title={`${data.series.zone} — day by day`}
      subtitle="Daily mean and peak PM2.5, with orders from the same zone beside them"
    >
      <div className="channel-table">
        <div className="table-row header"><span>Day</span><span>Mean PM2.5</span><span>Peak</span><span>Orders</span></div>
        {data.series.air.slice(-45).reverse().map((row) => {
          const orders = data.series?.orders.find((o) => o.date === row.date)?.orders ?? 0;
          return <div className="table-row" key={row.date}>
            <b>{day(row.date)}</b>
            <span>{pm(row.pm25)}</span>
            <span>{pm(row.peak)}</span>
            <span>{orders ? n(orders) : "—"}</span>
          </div>;
        })}
      </div>
      <p className="muted">Most recent 45 days of the selected range, newest first.</p>
    </Panel>}

    <Panel
      title="Does bad air actually sell purifiers here?"
      subtitle="Measured per zone against a seasonal control, not assumed"
    >
      {/* The honest part. Both air and demand worsen in November, so an
          uncontrolled correlation credits the air for the calendar. Each day
          is compared only against other days in its own month — and on two
          years of history, one zone of twenty cleared the bar. */}
      <div className="channel-table">
        <div className="table-row header">
          <span>Zone</span><span>Orders in range</span><span>Revenue</span>
          <span>Gap on bad-air days</span><span>Evidence</span>
        </div>
        {data.zones.filter((zone) => zone.effect || zone.orders > 0).map((zone) => <div className="table-row" key={zone.zone}>
          <b>{zone.zone}</b>
          <span>{zone.orders ? n(zone.orders) : "—"}</span>
          <span>{zone.revenue ? money(zone.revenue) : "—"}</span>
          <span>{zone.effect ? `${zone.effect.gapPoints >= 0 ? "+" : ""}${zone.effect.gapPoints.toFixed(1)} pts` : "—"}</span>
          <span>{zone.strength}</span>
        </div>)}
      </div>
      <p className="muted">
        The gap is how much more often orders beat their own median on days when that zone&rsquo;s air
        was worse than its monthly median. &ldquo;Indistinguishable from noise&rdquo; is the expected
        result for most zones — roughly one zone in twenty clears two standard errors by chance
        alone, so a single strong-looking result is not yet a finding.
      </p>
    </Panel>
  </div>;
}
