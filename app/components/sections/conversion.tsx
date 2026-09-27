/**
 * CVR & Geography — conversion health, and which places convert.
 *
 * The geography half stays hidden until real historical geo data exists.
 * GA4 Realtime city data is a live operational signal covering the last 30
 * minutes; presenting it as historical conversion truth would be wrong, so the
 * two are never mixed on this screen.
 */

import { aggregate, changeOf, money } from "@/lib/dashboard/analytics";
import type { Day, GeoSummary } from "@/lib/dashboard/types";
import { LineChart } from "../charts";
import { Metric, Panel, Unavailable } from "../ui";
import { scalingCandidates, underperformers } from "@/lib/metrics/geo";

type Aggregate = ReturnType<typeof aggregate>;

export function Conversion({
  rows,
  current,
  previous,
  comparable,
  cities,
  states,
  geoAvailable,
}: {
  rows: Day[];
  current: Aggregate;
  previous: Aggregate;
  /** False when the range has no earlier period, e.g. All Time. */
  comparable: boolean;
  cities: GeoSummary[];
  states: GeoSummary[];
  geoAvailable: boolean;
}) {
  return <div className="page-stack">
    <div className="metric-grid"><Metric label="Conversion rate" value={`${current.cvr.toFixed(2)}%`} change={changeOf(current.cvr, previous.cvr, comparable)} note={`${previous.cvr.toFixed(2)}% prior`} /><Metric label="Average order value" value={money(current.aov)} change={changeOf(current.aov, previous.aov, comparable)} note={`${money(previous.aov)} prior`} /></div>
    <div className="two-col"><Panel title="CVR trend"><LineChart rows={rows} series={[{ key: "cvr", label: "CVR %", color: "#ededed" }]} /></Panel><Panel title="AOV trend"><LineChart rows={rows} series={[{ key: "aov", label: "AOV", color: "#818cf8" }]} /></Panel></div>
    {geoAvailable
      ? <GeographyPanels cities={cities} states={states} />
      : <Unavailable title="State and city conversion trends" text="Historical geography requires GA4 historical city/region sessions joined to official orders. Realtime GA4 city data is shown separately and must not be used as historical conversion truth." />}
  </div>;
}

function GeographyPanels({ cities, states }: { cities: GeoSummary[]; states: GeoSummary[] }) {
  const scale = scalingCandidates(cities);
  const weak = underperformers(cities);

  return <>
    <Panel title="Cities by revenue" subtitle="Sessions from GA4, orders and revenue from official commerce data">
      <div className="channel-table">
        <div className="table-row header"><span>City</span><span>Sessions</span><span>Orders</span><span>Revenue</span><span>CVR</span><span>AOV</span></div>
        {cities.slice(0, 12).map((city) => <div className="table-row" key={`${city.state}-${city.city}`}><span>{city.city || "(unknown)"}</span><span>{city.sessions.toLocaleString("en-IN")}</span><span>{city.orders.toLocaleString("en-IN")}</span><span>{money(city.revenue)}</span><b>{city.cvr.toFixed(2)}%</b><span>{money(city.aov)}</span></div>)}
      </div>
    </Panel>
    <div className="two-col">
      <Panel title="Converting above average" subtitle="At least 250 sessions, CVR 20% above the blended rate">
        <div className="rank-list">{scale.length ? scale.slice(0, 8).map((city, index) => <div key={`${city.state}-${city.city}`}><b>{index + 1}</b><span>{city.city || city.state}</span><strong>{city.cvr.toFixed(2)}%</strong></div>) : <p className="muted">No city clears the volume and efficiency threshold in this range.</p>}</div>
      </Panel>
      <Panel title="Absorbing traffic, converting poorly" subtitle="At least 250 sessions, CVR 20% below the blended rate">
        <div className="rank-list">{weak.length ? weak.slice(0, 8).map((city, index) => <div key={`${city.state}-${city.city}`}><b>{index + 1}</b><span>{city.city || city.state}</span><strong>{city.cvr.toFixed(2)}%</strong></div>) : <p className="muted">No city is materially underperforming in this range.</p>}</div>
      </Panel>
    </div>
    <Panel title="States by revenue">
      <div className="channel-table">
        <div className="table-row header"><span>State</span><span>Sessions</span><span>Orders</span><span>Revenue</span><span>CVR</span><span>AOV</span></div>
        {states.slice(0, 10).map((state) => <div className="table-row" key={state.state}><span>{state.state || "(unknown)"}</span><span>{state.sessions.toLocaleString("en-IN")}</span><span>{state.orders.toLocaleString("en-IN")}</span><span>{money(state.revenue)}</span><b>{state.cvr.toFixed(2)}%</b><span>{money(state.aov)}</span></div>)}
      </div>
    </Panel>
  </>;
}
