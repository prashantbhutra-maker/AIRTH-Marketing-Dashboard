"use client";

/** Date range presets and the custom range / comparison pickers. */

import type { Preset } from "@/lib/dashboard/types";
import { PRESETS, formatDate, type AvailableRange } from "@/lib/dashboard/range";

export { PRESETS };

// PRESETS now lives in lib/dashboard/range so the resolver and the UI cannot
// disagree about what "7D" means.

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
  /** Earliest and latest dates with data, used to bound the pickers. */
  bounds: AvailableRange;
}) {
  return <section className="range-panel">
    <div className="preset-group">{PRESETS.map((item) => <button key={item.id} className={props.preset === item.id ? "active" : ""} onClick={() => props.setPreset(item.id)}>{item.label}</button>)}<button className={props.preset === "custom" ? "active" : ""} onClick={() => props.setPreset("custom")}>Custom</button></div>
    {props.preset === "custom" && <div className="date-fields">
      {/* Advancing focus to the end field mirrors how the team fills these in. */}
      <label>From<input type="date" min={props.bounds?.first} max={props.bounds?.last} value={props.start} onChange={(e) => { props.setStart(e.target.value); requestAnimationFrame(() => document.getElementById("range-end")?.focus()); }} /></label>
      <label>To<input id="range-end" type="date" min={props.start || props.bounds?.first} max={props.bounds?.last} value={props.end} onChange={(e) => props.setEnd(e.target.value)} /></label>
      <span className="compare-label">Compare</span>
      <label>From<input type="date" min={props.bounds?.first} max={props.bounds?.last} value={props.compareStart} onChange={(e) => { props.setCompareStart(e.target.value); requestAnimationFrame(() => document.getElementById("compare-end")?.focus()); }} /></label>
      <label>To<input id="compare-end" type="date" min={props.compareStart || props.bounds?.first} max={props.bounds?.last} value={props.compareEnd} onChange={(e) => props.setCompareEnd(e.target.value)} /></label>
    </div>}
    <p className="range-caption"><strong>{formatDate(props.range.start)} – {formatDate(props.range.end)}</strong><span>vs {formatDate(props.range.priorStart || "")} – {formatDate(props.range.priorEnd || "")}</span></p>
  </section>;
}
