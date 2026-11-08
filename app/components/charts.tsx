"use client";

import { useCallback, useRef, useState } from "react";
import type { Day } from "@/lib/dashboard/types";
import { contiguousRuns } from "@/lib/dashboard/gaps";
import { n, money } from "@/lib/dashboard/analytics";

type Series = { key: string; label: string; color: string };

const valueAt = (row: Day, path: string) =>
  n(
    path
      .split(".")
      .reduce<unknown>(
        (value, key) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : 0),
        row,
      ),
  );

/** Rupee formatting for money series, plain counts otherwise. */
const isMoney = (key: string) => /revenue|spend|aov|cac/i.test(key);
const format = (key: string, value: number) =>
  isMoney(key) ? money(value) : Math.round(value).toLocaleString("en-IN");

const dayLabel = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, d)));
};

/** Geometry of the plot area, in the SVG's 0–100 coordinate space. */
const LEFT = 6;
const WIDTH = 88;
const TOP = 18;
const HEIGHT = 70;

/**
 * Daily line chart with hover readout.
 *
 * Reading a value off an unlabelled line is guesswork, so hovering anywhere
 * over the plot snaps to the nearest day and shows the exact date and every
 * series' value for it. The guide line and dots make it obvious which day is
 * being read, which matters most where two series cross.
 *
 * The axis is padded so a value at the very minimum still sits above the
 * baseline rather than being drawn on it.
 */
export function LineChart({ rows, series }: { rows: Day[]; series: Series[] }) {
  const [active, setActive] = useState<number | null>(null);
  const frame = useRef<HTMLDivElement>(null);

  const onMove = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const element = frame.current;
      if (!element || rows.length < 2) return;
      const box = element.getBoundingClientRect();
      // Convert the cursor to the SVG's coordinate space, then to an index.
      const svgX = ((event.clientX - box.left) / box.width) * 100;
      const ratio = (svgX - LEFT) / WIDTH;
      const index = Math.round(ratio * (rows.length - 1));
      setActive(Math.max(0, Math.min(rows.length - 1, index)));
    },
    [rows.length],
  );

  if (rows.length === 0) return <div className="chart-empty">No data in this range</div>;

  // A line needs two points. Rather than claiming there is no data — the metric
  // cards above are populated from these very rows — show the single day's
  // values and say plainly that a trend needs a wider range.
  if (rows.length === 1) {
    const only = rows[0];
    return (
      <div className="chart-single">
        <p className="chart-single-date">{dayLabel(only.date)}</p>
        <div className="chart-single-values">
          {series.map((item) => (
            <span key={item.key}>
              <i style={{ background: item.color }} />
              {item.label}
              <b>{format(item.key, valueAt(only, item.key))}</b>
            </span>
          ))}
        </div>
        <p className="chart-single-note">Pick 7D or a wider range to see a trend.</p>
      </div>
    );
  }

  const allValues = series.flatMap((item) => rows.map((row) => valueAt(row, item.key)));
  const rawMin = Math.min(...allValues);
  const rawMax = Math.max(...allValues);
  // A flat series would otherwise divide by zero and collapse onto one line.
  const span = Math.max(1, rawMax - rawMin);
  const min = rawMin - span * 0.08;
  const range = Math.max(1, rawMax + span * 0.08 - min);

  const xOf = (index: number) => LEFT + (index / (rows.length - 1)) * WIDTH;
  // Computed once per render: a date comparison per row, which is nothing
  // beside the value formatting already happening per row.
  const runs = contiguousRuns(rows);
  const yOf = (value: number) => TOP + HEIGHT - ((value - min) / range) * HEIGHT;

  // Hovering reads that day; otherwise the caption shows the latest value.
  const readIndex = active ?? rows.length - 1;
  const readRow = rows[readIndex];

  return (
    <div className="line-chart">
      <div className="chart-caption">
        {series.map((item) => (
          <span key={item.key}>
            <i style={{ background: item.color }} />
            {item.label}
            <strong>{format(item.key, valueAt(readRow, item.key))}</strong>
          </span>
        ))}
        <em className={active === null ? "chart-hint" : "chart-hint reading"}>
          {active !== null
            ? dayLabel(readRow.date)
            : runs.length > 1
              // Named rather than merely drawn: a reader looking at a total
              // needs to know it covers fewer days than the range implies.
              ? `${runs.length - 1} gap${runs.length > 2 ? "s" : ""} in this range — no data, not zero sales`
              : "hover to read a day"}
        </em>
      </div>

      <div className="chart-frame" ref={frame} onMouseMove={onMove} onMouseLeave={() => setActive(null)}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {active !== null && (
            <line
              className="chart-guide"
              x1={xOf(active)}
              x2={xOf(active)}
              y1={TOP - 4}
              y2={TOP + HEIGHT}
              vectorEffect="non-scaling-stroke"
            />
          )}
          {series.flatMap((item) =>
            runs.map(({ from, to }) => (
              <polyline
                key={`${item.key}-${from}`}
                points={rows
                  .slice(from, to + 1)
                  .map((row, offset) => `${xOf(from + offset)},${yOf(valueAt(row, item.key))}`)
                  .join(" ")}
                fill="none"
                stroke={item.color}
                strokeWidth="1.6"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            )),
          )}
          {/*
            * A banded marker at each break.
            *
            * The dashed line alone was too easy to miss. This axis is ORDINAL
            * — one slot per day that has data — so two runs separated by eight
            * months sit 1.3 viewBox units apart, about twelve pixels. The
            * break is real and the line marked it, but nothing about twelve
            * pixels says "eight months".
            *
            * A band of fixed width does not fix that either: no width is
            * proportionate on an ordinal axis. What it does is make the break
            * impossible to overlook, and the caption and the hover readout
            * carry the duration. Widening the band with the gap's length would
            * be worse — it would imply the axis is a timeline when it is not.
            */}
          {runs.slice(1).map(({ from }) => (
            <g key={`gap-${from}`}>
              <rect
                className="chart-gap-band"
                x={xOf(from - 0.5) - 1.1}
                y={TOP - 4}
                width={2.2}
                height={HEIGHT + 4}
              />
              <line
                className="chart-gap"
                x1={xOf(from - 0.5)}
                x2={xOf(from - 0.5)}
                y1={TOP - 4}
                y2={TOP + HEIGHT}
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
          {active !== null &&
            series.map((item) => (
              <circle
                key={item.key}
                cx={xOf(active)}
                cy={yOf(valueAt(rows[active], item.key))}
                r="2.2"
                fill={item.color}
                stroke="#0d0d0d"
                strokeWidth="1"
                vectorEffect="non-scaling-stroke"
              />
            ))}
        </svg>

        {active !== null && (
          <div
            className="chart-tooltip"
            style={{
              left: `${xOf(active)}%`,
              // Flip to the left of the cursor near the right edge so the
              // tooltip never runs outside the panel.
              transform: xOf(active) > 62 ? "translate(calc(-100% - 12px), 0)" : "translate(12px, 0)",
            }}
          >
            <strong>{dayLabel(rows[active].date)}</strong>
            {series.map((item) => (
              <span key={item.key}>
                <i style={{ background: item.color }} />
                {item.label}
                <b>{format(item.key, valueAt(rows[active], item.key))}</b>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="chart-axis">
        <span>{rows[0]?.date.slice(5)}</span>
        <span>{rows.at(-1)?.date.slice(5)}</span>
      </div>
    </div>
  );
}

export function Bars({ items }: { items: Array<{ label: string; value: number; sub?: string }> }) {
  const max = Math.max(1, ...items.map((item) => item.value));
  return (
    <div className="bars">
      {items.map((item) => (
        <div key={item.label}>
          <header>
            <span>{item.label}</span>
            <b>{item.value.toLocaleString("en-IN")}</b>
          </header>
          <i>
            <em style={{ width: `${(item.value / max) * 100}%` }} />
          </i>
          {item.sub && <small>{item.sub}</small>}
        </div>
      ))}
    </div>
  );
}

/**
 * History and projection in one frame, with the uncertainty drawn rather than
 * tabulated.
 *
 * Fourteen rows of expected-and-range is a table nobody reads twice. The shape
 * is the point: whether the coming fortnight continues the line or departs
 * from it, and how wide the band is relative to the movement being claimed. A
 * forecast whose band is wider than its rise is saying very little, and that
 * should be visible at a glance rather than inferred from two columns.
 *
 * Actuals are solid, the projection dashed, and the join between them marked —
 * so nobody reads a prediction as something that happened.
 */
export function ForecastChart({
  history,
  forecast,
}: {
  history: Array<{ date: string; revenue: number }>;
  forecast: Array<{ date: string; expected: number; low: number; high: number; festival: string | null }>;
}) {
  const [active, setActive] = useState<number | null>(null);
  const frame = useRef<HTMLDivElement>(null);

  const points = [
    ...history.map((row) => ({ date: row.date, actual: row.revenue, expected: null as number | null, low: 0, high: 0, festival: null as string | null })),
    ...forecast.map((row) => ({ date: row.date, actual: null as number | null, expected: row.expected, low: row.low, high: row.high, festival: row.festival })),
  ];

  const onMove = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const element = frame.current;
      if (!element || points.length < 2) return;
      const box = element.getBoundingClientRect();
      const svgX = ((event.clientX - box.left) / box.width) * 100;
      const ratio = (svgX - LEFT) / WIDTH;
      setActive(Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1)))));
    },
    [points.length],
  );

  if (points.length < 2) return <div className="chart-empty">Not enough history to project from</div>;

  // The band is part of the vertical extent: scaling to the lines alone would
  // clip the uncertainty, which is the one thing this chart exists to show.
  const values = points.flatMap((p) => [p.actual, p.expected, p.high || null].filter((v): v is number => v !== null));
  const max = Math.max(...values, 1);
  const x = (index: number) => LEFT + (index / (points.length - 1)) * WIDTH;
  const y = (value: number) => TOP + HEIGHT - (value / (max * 1.1)) * HEIGHT;

  const firstForecast = history.length;
  const path = (pick: (p: (typeof points)[number]) => number | null) => {
    const segments: string[] = [];
    let open = false;
    points.forEach((point, index) => {
      const value = pick(point);
      if (value === null) { open = false; return; }
      segments.push(`${open ? "L" : "M"}${x(index).toFixed(2)} ${y(value).toFixed(2)}`);
      open = true;
    });
    return segments.join(" ");
  };

  // The band, drawn as one closed shape: along the highs, back along the lows.
  const bandTop = forecast.map((row, index) => `${x(firstForecast + index).toFixed(2)} ${y(row.high).toFixed(2)}`);
  const bandBottom = [...forecast].reverse().map((row, index) =>
    `${x(points.length - 1 - index).toFixed(2)} ${y(row.low).toFixed(2)}`);
  const band = bandTop.length ? `M${bandTop.join(" L")} L${bandBottom.join(" L")} Z` : "";

  const reading = active === null ? null : points[active];

  return <div className="line-chart">
    <div className="chart-caption">
      <span><i style={{ background: "#ededed" }} />Actual</span>
      <span><i className="legend-dashed" style={{ background: "#52a8ff" }} />Projected</span>
      {reading ? <em className="chart-hint reading">
        {dayLabel(reading.date)}
        {reading.actual !== null
          ? ` · actual ${money(reading.actual)}`
          : ` · expected ${money(reading.expected ?? 0)} (${money(reading.low)} – ${money(reading.high)})`}
        {reading.festival ? ` · ${reading.festival}` : ""}
      </em> : <em className="chart-hint">
        Hover to read a day. Solid is what happened; dashed is projected, with its ordinary range shaded.
      </em>}
    </div>
    <div className="chart-frame" ref={frame} onMouseMove={onMove} onMouseLeave={() => setActive(null)}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none">
        {band && <path d={band} className="forecast-band" />}
      {/* Where measurement ends and projection begins. */}
        {forecast.length > 0 && history.length > 0 && (
        <line x1={x(firstForecast - 0.5)} y1={TOP} x2={x(firstForecast - 0.5)} y2={TOP + HEIGHT} className="forecast-divider" />
      )}
        <path d={path((p) => p.actual)} className="forecast-actual" />
        <path d={path((p) => p.expected)} className="forecast-expected" />
      {/* A festival is usually the reason a projected day is high. */}
        {forecast.map((row, index) => row.festival ? (
        <circle key={row.date} cx={x(firstForecast + index)} cy={y(row.expected)} r="0.9" className="forecast-festival" />
      ) : null)}
        {active !== null && <line x1={x(active)} y1={TOP} x2={x(active)} y2={TOP + HEIGHT} className="chart-guide" />}
      </svg>
    </div>
  </div>;
}
