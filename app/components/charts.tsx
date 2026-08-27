"use client";

import { useCallback, useRef, useState } from "react";
import type { Day } from "@/lib/dashboard/types";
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
          {active === null ? "hover to read a day" : dayLabel(readRow.date)}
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
          {series.map((item) => (
            <polyline
              key={item.key}
              points={rows.map((row, index) => `${xOf(index)},${yOf(valueAt(row, item.key))}`).join(" ")}
              fill="none"
              stroke={item.color}
              strokeWidth="1.6"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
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
