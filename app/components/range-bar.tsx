"use client";

/** Date range presets and the custom range / comparison pickers. */

import { dateLabel } from "@/lib/dashboard/analytics";
import type { Preset } from "@/lib/dashboard/types";

export const PRESETS: { id: Preset; label: string; days: number }[] = [
  { id: "today", label: "Today", days: 1 },
  { id: "7d", label: "7D", days: 7 },
  { id: "14d", label: "14D", days: 14 },
  { id: "30d", label: "30D", days: 30 },
];

export function RangeBar(props: {
  preset: Preset;
  setPreset: (v: Preset) => void;
  start: string;
  end: string;
  setStart: (v: string) => void;
  setEnd: (v: string) => void;
  compareStart: string;
  compareEnd: string;
  setCompareStart: (v: string) => void;
  setCompareEnd: (v: string) => void;
  range: { start: string; end: string; priorStart?: string; priorEnd?: string };
}) {
  return <section className="range-panel">
    <div className="preset-group">{PRESETS.map((item) => <button key={item.id} className={props.preset === item.id ? "active" : ""} onClick={() => props.setPreset(item.id)}>{item.label}</button>)}<button className={props.preset === "custom" ? "active" : ""} onClick={() => props.setPreset("custom")}>Custom</button></div>
    {props.preset === "custom" && <div className="date-fields">
      {/* Advancing focus to the end field mirrors how the team fills these in. */}
      <label>From<input type="date" value={props.start} onChange={(e) => { props.setStart(e.target.value); requestAnimationFrame(() => document.getElementById("range-end")?.focus()); }} /></label>
      <label>To<input id="range-end" type="date" min={props.start} value={props.end} onChange={(e) => props.setEnd(e.target.value)} /></label>
      <span className="compare-label">Compare</span>
      <label>From<input type="date" value={props.compareStart} onChange={(e) => { props.setCompareStart(e.target.value); requestAnimationFrame(() => document.getElementById("compare-end")?.focus()); }} /></label>
      <label>To<input id="compare-end" type="date" min={props.compareStart} value={props.compareEnd} onChange={(e) => props.setCompareEnd(e.target.value)} /></label>
    </div>}
    <p className="range-caption"><strong>{dateLabel(props.range.start)} – {dateLabel(props.range.end)}</strong><span>vs {dateLabel(props.range.priorStart || "")} – {dateLabel(props.range.priorEnd || "")}</span></p>
  </section>;
}
