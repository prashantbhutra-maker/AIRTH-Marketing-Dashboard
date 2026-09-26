"use client";

import { useEffect, useMemo, useState } from "react";
import { money } from "@/lib/dashboard/analytics";
import type { OrderGeoRank, OrderGeoSummary } from "@/lib/metrics/order-geography";
import { Metric, Panel, Unavailable } from "../ui";

type Payload = {
  available: boolean;
  totals: { orders: number; revenue: number; aov: number; cancelled: number; returned: number };
  states: OrderGeoSummary[];
  cities: OrderGeoSummary[];
  pincodes: OrderGeoSummary[];
};
const EMPTY: Payload = { available: false, totals: { orders: 0, revenue: 0, aov: 0, cancelled: 0, returned: 0 }, states: [], cities: [], pincodes: [] };

export function OrderGeography({ start, end }: { start: string; end: string }) {
  const [rank, setRank] = useState<OrderGeoRank>("orders");
  const [data, setData] = useState<Payload>(EMPTY);
  const [loading, setLoading] = useState(false);
  const [state, setState] = useState("");
  const [city, setCity] = useState("");

  useEffect(() => {
    if (!start || !end) return;
    let cancelled = false;
    setLoading(true);
    fetch(`/api/metrics/order-geography?${new URLSearchParams({ start, end, rank })}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => { if (!cancelled) setData(body.available ? body : EMPTY); })
      .catch(() => { if (!cancelled) setData(EMPTY); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [start, end, rank]);

  useEffect(() => { setState(""); setCity(""); }, [start, end]);
  const cities = useMemo(() => data.cities.filter((item) => !state || item.state === state), [data.cities, state]);
  const pincodes = useMemo(() => data.pincodes.filter((item) => (!state || item.state === state) && (!city || item.city === city)), [data.pincodes, state, city]);
  const places = useMemo(() => ({ states: new Set(data.states.map(x => x.state).filter(Boolean)).size, cities: new Set(data.cities.map(x => `${x.state}|${x.city}`).filter(Boolean)).size, pincodes: new Set(data.pincodes.map(x => x.pincode).filter(Boolean)).size }), [data]);

  if (!data.available && !loading) return <div className="page-stack"><Unavailable title="Order Geography" text="No Shiprocket pincode history is stored for this date range yet. Run the commerce historical backfill once; scheduled commerce syncs will keep it updated after that." /></div>;

  return <div className="page-stack">
    <div className="metric-grid">
      <Metric label="Successful orders" value={data.totals.orders.toLocaleString("en-IN")} note={`${places.states} states · ${places.cities} cities`} />
      <Metric label="Revenue" value={money(data.totals.revenue)} note={`AOV ${money(data.totals.aov)}`} />
      <Metric label="Pincodes" value={places.pincodes.toLocaleString("en-IN")} note="Shiprocket delivery geography" />
      <Metric label="Cancelled / RTO" value={`${data.totals.cancelled.toLocaleString("en-IN")} / ${data.totals.returned.toLocaleString("en-IN")}`} note="Excluded from successful revenue" />
    </div>

    <Panel title="Best order locations" subtitle="Shiprocket official orders · click a state, then a city, to drill down to pincode">
      <div className="geo-toolbar"><span>Rank by</span>{(["orders", "revenue", "aov"] as OrderGeoRank[]).map((item) => <button key={item} className={rank === item ? "active" : ""} onClick={() => setRank(item)}>{item === "aov" ? "AOV" : item[0].toUpperCase() + item.slice(1)}</button>)}</div>
      <div className="three-col geo-drilldown">
        <GeoList title="States" rows={data.states} rank={rank} selected={state} onPick={(value) => { setState(value); setCity(""); }} label={(x) => x.state || "(unknown)"} />
        <GeoList title={state ? `Cities in ${state}` : "Cities"} rows={cities} rank={rank} selected={city} onPick={setCity} label={(x) => x.city || "(unknown)"} />
        <GeoList title={city ? `Pincodes in ${city}` : "Pincodes"} rows={pincodes} rank={rank} label={(x) => x.pincode || "Unknown"} />
      </div>
    </Panel>

    <Panel title="Top pincodes" subtitle="Use this for city-level media planning, channel partners, inventory and installation capacity">
      <div className="channel-table"><div className="table-row header"><span>Pincode</span><span>City</span><span>State</span><span>Orders</span><span>Revenue</span><span>AOV</span></div>
        {data.pincodes.slice(0, 20).map((item) => <div className="table-row" key={`${item.state}-${item.city}-${item.pincode}`}><b>{item.pincode || "Unknown"}</b><span>{item.city || "—"}</span><span>{item.state || "—"}</span><span>{item.orders.toLocaleString("en-IN")}</span><span>{money(item.revenue)}</span><span>{money(item.aov)}</span></div>)}
      </div>
    </Panel>
  </div>;
}

function GeoList({ title, rows, rank, selected = "", onPick, label }: { title: string; rows: OrderGeoSummary[]; rank: OrderGeoRank; selected?: string; onPick?: (value: string) => void; label: (row: OrderGeoSummary) => string }) {
  return <div className="geo-column"><h3>{title}</h3><div className="rank-list">{rows.slice(0, 15).map((row, index) => { const name = label(row); const value = rank === "orders" ? row.orders.toLocaleString("en-IN") : money(rank === "revenue" ? row.revenue : row.aov); return <button key={`${row.state}-${row.city}-${row.pincode}-${index}`} className={selected === name ? "selected" : ""} onClick={() => onPick?.(name)} disabled={!onPick}><b>{index + 1}</b><span>{name}<small>{row.share.toFixed(1)}% of orders</small></span><strong>{value}</strong></button>; })}</div></div>;
}
