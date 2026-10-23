"use client";

import { useEffect, useMemo, useState } from "react";
import { money } from "@/lib/dashboard/analytics";
import type { OrderGeoRank, OrderGeoSummary } from "@/lib/metrics/order-geography";
import { Metric, Panel, Unavailable } from "../ui";

type Coverage = { first: string; last: string; days: number } | null;

type Mismatch = {
  here: { orders: number; revenue: number };
  ledger: { orders: number; revenue: number };
} | null;

type Payload = {
  available: boolean;
  mismatch?: Mismatch;
  repair?: "started" | "in-progress" | "too-wide" | "throttled" | "unavailable" | null;
  coverage?: Coverage;
  source?: "shopify" | "shiprocket";
  totals: { orders: number; revenue: number; aov: number; cancelled: number; returned: number };
  states: OrderGeoSummary[];
  cities: OrderGeoSummary[];
  pincodes: OrderGeoSummary[];
};
const EMPTY: Payload = { available: false, coverage: null, mismatch: null, repair: null, source: "shopify", totals: { orders: 0, revenue: 0, aov: 0, cancelled: 0, returned: 0 }, states: [], cities: [], pincodes: [] };

export function OrderGeography({ start, end }: { start: string; end: string }) {
  const [rank, setRank] = useState<OrderGeoRank>("orders");
  const [state, setState] = useState("");
  const [city, setCity] = useState("");

  // The answer is stored with the question it answers. Loading is then derived
  // rather than tracked, which removes a second setState and — more usefully —
  // makes it impossible to show one date range's numbers under another's
  // heading while a new request is in flight.
  const requestKey = `${start}|${end}|${rank}`;
  const [result, setResult] = useState<{ key: string; data: Payload }>({ key: "", data: EMPTY });
  const answered = result.key === requestKey;
  const data = answered ? result.data : EMPTY;
  const loading = Boolean(start && end) && !answered;

  useEffect(() => {
    if (!start || !end) return;
    let cancelled = false;
    fetch(`/api/metrics/order-geography?${new URLSearchParams({ start, end, rank })}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => { if (!cancelled) setResult({ key: requestKey, data: body.available ? body : EMPTY }); })
      .catch(() => { if (!cancelled) setResult({ key: requestKey, data: EMPTY }); });
    return () => { cancelled = true; };
  }, [start, end, rank, requestKey]);

  // Clearing the drill-down when the dates change, adjusted during render
  // rather than in an effect: an effect would paint the old state's cities
  // under the new range first, then blank them on a second pass.
  const range = `${start}|${end}`;
  const [seenRange, setSeenRange] = useState(range);
  if (seenRange !== range) {
    setSeenRange(range);
    setState("");
    setCity("");
  }
  const cities = useMemo(() => data.cities.filter((item) => !state || item.state === state), [data.cities, state]);
  const pincodes = useMemo(() => data.pincodes.filter((item) => (!state || item.state === state) && (!city || item.city === city)), [data.pincodes, state, city]);
  const places = useMemo(() => ({ states: new Set(data.states.map(x => x.state).filter(Boolean)).size, cities: new Set(data.cities.map(x => `${x.state}|${x.city}`).filter(Boolean)).size, pincodes: new Set(data.pincodes.map(x => x.pincode).filter(Boolean)).size }), [data]);

  if (!data.available && !loading) return <div className="page-stack"><Unavailable title="Order Geography" text="No Shiprocket pincode history is stored for this date range yet. Run the commerce historical backfill once; scheduled commerce syncs will keep it updated after that." /></div>;

  return <div className="page-stack">
    <div className="metric-grid">
      <Metric label="Successful orders" value={data.totals.orders.toLocaleString("en-IN")} note={`${places.states} states · ${places.cities} cities`} />
      <Metric label="Revenue" value={money(data.totals.revenue)} note={`AOV ${money(data.totals.aov)}`} />
      <Metric label="Pincodes" value={places.pincodes.toLocaleString("en-IN")} note="Shopify shipping addresses" />
      <Metric label="Cancelled / RTO" value={`${data.totals.cancelled.toLocaleString("en-IN")} / ${data.totals.returned.toLocaleString("en-IN")}`} note="Excluded from successful revenue" />
    </div>

    {/* Said plainly where it happens, rather than left to be noticed as an
        implausible average. These two screens read different tables, and only
        the ledger corrects itself when an order stops qualifying. */}
    {data.mismatch && <div className="notice warn">
      <strong>These figures are being corrected.</strong>{" "}
      This page shows {data.mismatch.here.orders.toLocaleString("en-IN")} orders worth{" "}
      {money(data.mismatch.here.revenue)}; the Overview shows{" "}
      {data.mismatch.ledger.orders.toLocaleString("en-IN")} worth {money(data.mismatch.ledger.revenue)} for
      the same dates. The Overview is the one to trust.
      {" "}
      {data.repair === "started" || data.repair === "in-progress"
        ? "These dates are being re-fetched now — wait a moment and press ↻ above."
        : data.repair === "too-wide"
          ? "This range is too long to mend on the spot; open a month or two at a time and it will fix itself, or re-fetch it from Maintenance."
          : data.repair === "throttled"
            ? "A repair of these dates ran very recently. Press ↻ in a minute."
            : "Re-fetch these dates from Maintenance → Orders and revenue."}
    </div>}

    <Panel
      title="Best order locations"
      subtitle={coverageNote(data.coverage, start, end)}
    >
      {/* Named, because the two sources disagree by about 2.5%: Shopify counts
          orders Shiprocket never shipped. Anyone reconciling these against the
          revenue screens needs to know which they are looking at. */}
      <div className="source-tag">
        <i />
        {data.source === "shiprocket"
          ? "Shiprocket · official orders, roughly the last two months"
          : "Shopify · shipping-address pincodes, two years of history"}
      </div>
      {/* Plain links rather than a fetch: the request carries the session
          cookie, the browser handles the download, and nothing has to be held
          in memory to hand a spreadsheet to someone. */}
      <div className="export-row">
        <span>Export</span>
        <a className="ghost-button" href={`/api/metrics/order-geography/export?${new URLSearchParams({ start, end })}`}>
          Summary CSV
        </a>
        <a className="ghost-button" href={`/api/metrics/order-geography/export?${new URLSearchParams({ start, end, granularity: "daily" })}`}>
          Daily CSV
        </a>
        <small>One row per pincode for the selected range, or one row per pincode per day.</small>
      </div>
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

/**
 * Says what the numbers below actually cover.
 *
 * Pincode history starts when Shiprocket was first synced, which is later than
 * the ranges the date bar offers. Asking for six months over a month of stored
 * data returns the month — correctly, and with every figure identical to the
 * narrower range, which reads as a broken filter rather than a gap in history.
 */
function coverageNote(coverage: Coverage | undefined, start: string, end: string): string {
  const base = "Online orders · click a state, then a city, to drill down to pincode";
  if (!coverage) return base;

  const day = (iso: string) =>
    new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(new Date(`${iso}T00:00:00`));

  // Only worth saying when the stored data is narrower than what was asked for.
  const partial = coverage.first > start || coverage.last < end;
  return partial
    ? `${base} · showing ${day(coverage.first)}–${day(coverage.last)}, the only pincode history stored inside this range`
    : base;
}

function GeoList({ title, rows, rank, selected = "", onPick, label }: { title: string; rows: OrderGeoSummary[]; rank: OrderGeoRank; selected?: string; onPick?: (value: string) => void; label: (row: OrderGeoSummary) => string }) {
  return <div className="geo-column"><h3>{title}</h3><div className="rank-list">{rows.slice(0, 15).map((row, index) => { const name = label(row); const value = rank === "orders" ? row.orders.toLocaleString("en-IN") : money(rank === "revenue" ? row.revenue : row.aov); return <button key={`${row.state}-${row.city}-${row.pincode}-${index}`} className={selected === name ? "selected" : ""} onClick={() => onPick?.(name)} disabled={!onPick}><b>{index + 1}</b><span>{name}<small>{row.share.toFixed(1)}% of orders</small></span><strong>{value}</strong></button>; })}</div></div>;
}
