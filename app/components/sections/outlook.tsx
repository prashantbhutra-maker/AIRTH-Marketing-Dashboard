"use client";

import { useEffect, useState } from "react";
import { money } from "@/lib/dashboard/analytics";
import { Metric, Panel, Unavailable } from "../ui";

type ForecastDay = {
  date: string; weekday: number; expected: number; low: number; high: number;
  seasonFactor: number; weekdayFactor: number; growth: number;
  observations: number; fromSeason: number;
};

type YearRow = {
  yearsBack: number; start: string; end: string;
  totals: { revenue: number; orders: number; sessions: number; spend: number; daysWithData: number };
  coverage: number; comparable: boolean; weekdayDrift: number;
  change: { revenue: number | null; orders: number | null; sessions: number | null; spend: number | null } | null;
};

type Payload = {
  available: boolean;
  forecast: {
    days: ForecastDay[];
    total: { expected: number; low: number; high: number };
    lastYear: number | null;
    basis: "seasonal" | "trailing" | "none";
    horizonDays: number;
  };
  yearOnYear: {
    current: { start: string; end: string; totals: YearRow["totals"]; coverage: number };
    years: YearRow[];
  } | null;
  annualGrowth: number | null;
};

const EMPTY: Payload = {
  available: false,
  forecast: { days: [], total: { expected: 0, low: 0, high: 0 }, lastYear: null, basis: "none", horizonDays: 0 },
  yearOnYear: null, annualGrowth: null,
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HORIZONS = [7, 14, 30];
const YEAR_CHOICES = [1, 2, 3];

const n = (value: number) => Math.round(value).toLocaleString("en-IN");
const pct = (value: number | null) =>
  value === null ? "—" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
const day = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(new Date(`${iso}T00:00:00`));

export function Outlook({ start, end }: { start: string; end: string }) {
  const [horizon, setHorizon] = useState(14);
  const [years, setYears] = useState<number[]>([1, 2]);

  const requestKey = `${start}|${end}|${horizon}|${years.join(",")}`;
  const [result, setResult] = useState<{ key: string; data: Payload }>({ key: "", data: EMPTY });
  const answered = result.key === requestKey;
  const data = answered ? result.data : EMPTY;
  const loading = Boolean(start && end) && !answered;

  useEffect(() => {
    if (!start || !end) return;
    let cancelled = false;
    const query = new URLSearchParams({ start, end, horizon: String(horizon), years: years.join(",") });
    fetch(`/api/insights/outlook?${query}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => { if (!cancelled) setResult({ key: requestKey, data: body.ok ? body : EMPTY }); })
      .catch(() => { if (!cancelled) setResult({ key: requestKey, data: EMPTY }); });
    return () => { cancelled = true; };
  }, [start, end, horizon, years, requestKey]);

  if (!data.available && !loading) {
    return <div className="page-stack"><Unavailable
      title="Outlook"
      text="No daily history is loaded yet, so there is nothing to project forward or compare against."
    /></div>;
  }

  const { forecast: f, yearOnYear: yoy } = data;
  const vsLastYear = f.lastYear && f.lastYear > 0 ? (f.total.expected - f.lastYear) / f.lastYear : null;

  return <div className="page-stack">
    <div className="metric-grid">
      <Metric label={`Next ${f.horizonDays} days`} value={money(f.total.expected)}
        note={`${money(f.total.low)} – ${money(f.total.high)} on an ordinary run`} />
      <Metric label="Same stretch last year" value={f.lastYear === null ? "—" : money(f.lastYear)}
        note={vsLastYear === null ? "not enough prior history" : `${pct(vsLastYear)} against it`} />
      <Metric label="Basis" value={f.basis === "seasonal" ? "Seasonal" : f.basis === "trailing" ? "Trailing" : "None"}
        note={f.basis === "seasonal" ? "season, weekday and growth" : "recent average only — no prior year"} />
      <Metric label="Annual growth" value={data.annualGrowth === null ? "—" : pct(data.annualGrowth)}
        note={data.annualGrowth === null ? "needs a comparable prior year" : "compounded over the span compared"} />
    </div>

    <Panel title="What the next days should bring"
      subtitle="The same seasonal model the spike detector judges days against, pointed forwards">
      <div className="geo-toolbar">
        <span>Horizon</span>
        {HORIZONS.map((value) => <button key={value} className={horizon === value ? "active" : ""}
          onClick={() => setHorizon(value)}>{value} days</button>)}
      </div>

      {f.basis === "trailing" && <div className="source-tag"><i />
        No prior year to learn a season from, so these are trailing averages. They cannot know about November.
      </div>}

      <div className="channel-table">
        <div className="table-row header">
          <span>Day</span><span>Expected</span><span>Ordinary range</span>
          <span>Season</span><span>Of which seasonal</span><span>Backed by</span>
        </div>
        {f.days.map((d) => <div className="table-row" key={d.date}>
          <b>{WEEKDAYS[d.weekday]} {day(d.date)}</b>
          <span>{money(d.expected)}</span>
          <span>{money(d.low)} – {money(d.high)}</span>
          <span>{d.seasonFactor === 1 ? "—" : `${d.seasonFactor.toFixed(2)}×`}</span>
          <span>{d.fromSeason > 0 ? money(d.fromSeason) : "—"}</span>
          <span>{d.observations ? `${d.observations} days` : "—"}</span>
        </div>)}
      </div>

      {/* The honest caveat, stated once rather than implied by a tidy table. */}
      <p className="muted">
        This knows the trailing level, the time of year, the day of the week, and how this year compares
        with last. It knows nothing about a campaign starting on Thursday or a price change, and will be
        wrong whenever those happen — which is the use of it. A forecast earns its place because
        departures from it are informative, not because it is right. The range is where most ordinary
        days of this kind have landed, not a confidence interval.
      </p>
    </Panel>

    {yoy && <Panel title="This period, in other years"
      subtitle={`${day(yoy.current.start)} – ${day(yoy.current.end)} against the same calendar dates`}>
      <div className="geo-toolbar">
        <span>Compare with</span>
        {YEAR_CHOICES.map((value) => <button key={value}
          className={years.includes(value) ? "active" : ""}
          onClick={() => setYears((current) => current.includes(value)
            ? (current.length > 1 ? current.filter((y) => y !== value) : current)
            : [...current, value].sort((a, b) => a - b))}>
          {value} year{value === 1 ? "" : "s"} back
        </button>)}
      </div>

      <div className="channel-table">
        <div className="table-row header">
          <span>Period</span><span>Revenue</span><span>Orders</span><span>Sessions</span><span>Spend</span><span>Coverage</span>
        </div>
        <div className="table-row">
          <b>{day(yoy.current.start)} – {day(yoy.current.end)}</b>
          <span>{money(yoy.current.totals.revenue)}</span>
          <span>{n(yoy.current.totals.orders)}</span>
          <span>{n(yoy.current.totals.sessions)}</span>
          <span>{money(yoy.current.totals.spend)}</span>
          <span>{Math.round(yoy.current.coverage * 100)}%</span>
        </div>
        {yoy.years.map((year) => <div className="table-row" key={year.yearsBack}>
          <b>{day(year.start)} – {day(year.end)}</b>
          <span>{money(year.totals.revenue)}{year.comparable && <small> {pct(year.change!.revenue)}</small>}</span>
          <span>{n(year.totals.orders)}{year.comparable && <small> {pct(year.change!.orders)}</small>}</span>
          <span>{n(year.totals.sessions)}{year.comparable && <small> {pct(year.change!.sessions)}</small>}</span>
          <span>{money(year.totals.spend)}{year.comparable && <small> {pct(year.change!.spend)}</small>}</span>
          <span>{Math.round(year.coverage * 100)}%</span>
        </div>)}
      </div>

      {yoy.years.some((year) => !year.comparable) && <div className="source-tag"><i />
        A year showing no percentages is one the data does not cover well enough. Comparing a partial
        period against a whole one reports a collapse that did not happen.
      </div>}

      {yoy.years.some((year) => year.comparable && Math.abs(year.weekdayDrift) >= 2) && <p className="muted">
        The same calendar dates fall on different weekdays each year. {yoy.years
          .filter((year) => year.comparable && Math.abs(year.weekdayDrift) >= 2)
          .map((year) => `${year.yearsBack} year${year.yearsBack === 1 ? "" : "s"} back starts ${Math.abs(year.weekdayDrift)} day${Math.abs(year.weekdayDrift) === 1 ? "" : "s"} ${year.weekdayDrift > 0 ? "later" : "earlier"} in the week`)
          .join("; ")} — enough to move a weekend in or out of the period, which on this business is
        worth more than most of what is being measured.
      </p>}
    </Panel>}
  </div>;
}
