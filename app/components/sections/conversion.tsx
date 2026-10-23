/**
 * CVR & Geography — conversion health, and where orders go.
 *
 * The geography half used to rank cities by conversion rate. It no longer
 * does, and the reason is in lib/metrics/geo.ts: a place's orders come from
 * Shopify's delivery address and its sessions from GA4's guess at where the
 * visitor was, so the ratio was not a conversion rate. It printed 303.8% for
 * New Delhi.
 *
 * The two halves are now separate panels rather than adjacent columns. Sitting
 * side by side in one table, they invite exactly the division that was wrong —
 * a reader does the arithmetic the code stopped doing.
 *
 * The blended rate at the top of the screen stays. All orders over all
 * sessions is the ordinary ecommerce measure: delivery addresses and visitor
 * locations both wash out when nothing is grouped by place.
 */

import { aggregate, changeOf, money } from "@/lib/dashboard/analytics";
import type { Day, GeoSummary } from "@/lib/dashboard/types";
import { LineChart } from "../charts";
import { Metric, Panel, Unavailable } from "../ui";
import { PLACE_CVR_WITHHELD } from "@/lib/metrics/geo";

type Aggregate = ReturnType<typeof aggregate>;

/**
 * A rate, or an em dash when it cannot be one.
 *
 * Above 100% is impossible for a single population, so it is evidence the
 * numerator and denominator came from different ones. Printing it anyway is
 * what put 303.8% on screen, so this refuses at the last step as well as the
 * first.
 */
function ratePct(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (!Number.isFinite(value) || value > 100 || value < 0) return "—";
  return `${value.toFixed(2)}%`;
}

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
    <div className="metric-grid"><Metric label="Conversion rate" value={ratePct(current.cvr)} change={changeOf(current.cvr, previous.cvr, comparable)} note={`${ratePct(previous.cvr)} prior`} /><Metric label="Average order value" value={money(current.aov)} change={changeOf(current.aov, previous.aov, comparable)} note={`${money(previous.aov)} prior`} /></div>
    <div className="two-col"><Panel title="CVR trend"><LineChart rows={rows} series={[{ key: "cvr", label: "CVR %", color: "#ededed" }]} /></Panel><Panel title="AOV trend"><LineChart rows={rows} series={[{ key: "aov", label: "AOV", color: "#818cf8" }]} /></Panel></div>
    {geoAvailable
      ? <GeographyPanels cities={cities} states={states} />
      : <Unavailable title="State and city geography" text="Historical geography requires GA4 historical city/region sessions joined to official orders. Realtime GA4 city data is shown separately and must not be used as historical conversion truth." />}
  </div>;
}

function GeographyPanels({ cities, states }: { cities: GeoSummary[]; states: GeoSummary[] }) {
  // Sorted copies: `cities` arrives sorted by revenue and the visitor panel
  // needs its own order, so sorting in place would silently reorder the table
  // above it.
  const byVisits = [...cities].filter((city) => city.sessions > 0).sort((a, b) => b.sessions - a.sessions);
  const withOrders = cities.filter((city) => city.orders > 0);

  return <>
    <Panel title="Where orders are delivered" subtitle="Shipping destination on the order, from Shopify">
      <div className="table-scroll">
        <div className="table-row header"><span>City</span><span>Orders</span><span>Revenue</span><span>AOV</span></div>
        {withOrders.length
          ? withOrders.slice(0, 12).map((city) => <div className="table-row" key={`d-${city.state}-${city.city}`}><span>{city.city || "(unknown)"}</span><span>{city.orders.toLocaleString("en-IN")}</span><span>{money(city.revenue)}</span><span>{money(city.aov)}</span></div>)
          : <p className="muted">No orders in this range.</p>}
      </div>
    </Panel>

    <Panel title="Where visitors browse from" subtitle="Location inferred from the visitor's connection, from GA4">
      <div className="table-scroll">
        <div className="table-row header"><span>City</span><span>Visits</span></div>
        {byVisits.length
          ? byVisits.slice(0, 12).map((city) => <div className="table-row" key={`v-${city.state}-${city.city}`}><span>{city.city || "(unknown)"}</span><span>{city.sessions.toLocaleString("en-IN")}</span></div>)
          : <p className="muted">GA4 attributed no visits to a city in this range.</p>}
      </div>
    </Panel>

    <Panel title="Why these are two lists and not one" subtitle="Conversion rate per city is withheld">
      <p className="muted">{PLACE_CVR_WITHHELD}</p>
      <p className="muted">
        A purifier bought in Mumbai and shipped to parents in Delhi is one visit in Mumbai and
        one order in Delhi, and both are recorded correctly. Mobile networks also route through
        regional hubs, so a Noida visit often reports as Delhi. Dividing one list by the other
        produced rates above 100% for cities that receive more parcels than they generate visits.
      </p>
      <p className="muted">
        Average order value is shown because it divides a city&rsquo;s revenue by that same
        city&rsquo;s orders — one source, one address, one population.
      </p>
    </Panel>

    <Panel title="States by revenue delivered" subtitle="Shipping destination, from Shopify">
      <div className="table-scroll">
        <div className="table-row header"><span>State</span><span>Orders</span><span>Revenue</span><span>AOV</span></div>
        {states.slice(0, 10).map((state) => <div className="table-row" key={state.state}><span>{state.state || "(unknown)"}</span><span>{state.orders.toLocaleString("en-IN")}</span><span>{money(state.revenue)}</span><span>{money(state.aov)}</span></div>)}
      </div>
    </Panel>
  </>;
}
