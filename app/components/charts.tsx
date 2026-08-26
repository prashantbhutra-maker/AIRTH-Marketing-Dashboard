import type { Day } from "@/lib/dashboard/types";
import { n } from "@/lib/dashboard/analytics";

type Series = { key: string; label: string; color: string };
const valueAt = (row: Day, path: string) => n(path.split(".").reduce<unknown>((value, key) => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : 0, row));

export function LineChart({ rows, series }: { rows: Day[]; series: Series[] }) {
  if (rows.length < 2) return <div className="chart-empty">Not enough data in this range</div>;
  const allValues = series.flatMap(item => rows.map(row => valueAt(row, item.key)));
  const min = Math.min(...allValues), max = Math.max(...allValues), range = Math.max(1, max - min);
  return <div className="line-chart"><div className="chart-caption">{series.map(item => <span key={item.key}><i style={{ background: item.color }}/>{item.label}<strong>{n(valueAt(rows.at(-1)!, item.key)).toLocaleString("en-IN")}</strong></span>)}</div><svg viewBox="0 0 100 100" preserveAspectRatio="none">{series.map(item => { const points = rows.map((row, index) => `${6 + index / (rows.length - 1) * 88},${88 - (valueAt(row, item.key) - min) / range * 70}`).join(" "); return <polyline key={item.key} points={points} fill="none" stroke={item.color} strokeWidth="1.5" vectorEffect="non-scaling-stroke"/>; })}</svg><div className="chart-axis"><span>{rows[0]?.date.slice(5)}</span><span>{rows.at(-1)?.date.slice(5)}</span></div></div>;
}

export function Bars({ items }: { items: Array<{ label: string; value: number; sub?: string }> }) {
  const max = Math.max(1, ...items.map(item => item.value));
  return <div className="bars">{items.map(item => <div key={item.label}><header><span>{item.label}</span><b>{item.value.toLocaleString("en-IN")}</b></header><i><em style={{ width: `${item.value / max * 100}%` }}/></i>{item.sub && <small>{item.sub}</small>}</div>)}</div>;
}
