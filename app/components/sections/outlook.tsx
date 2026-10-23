"use client";

import { useEffect, useState } from "react";
import { money } from "@/lib/dashboard/analytics";
import { Metric, Panel, Unavailable } from "../ui";
import { ForecastChart } from "../charts";

type ForecastDay = {
  date: string; weekday: number; festival: string | null;
  expected: number; low: number; high: number;
  seasonFactor: number; weekdayFactor: number; growth: number;
  observations: number; fromSeason: number;
};

type BacktestDay = {
  date: string; weekday: number; actual: number; expected: number;
  low: number; high: number; delta: number;
  verdict: "above" | "below" | "as expected"; festival: string | null;
};

type Totals = { revenue: number; orders: number; sessions: number; spend: number; daysWithData: number };

type YearRow = {
  yearsBack: number; start: string; end: string; totals: Totals;
  coverage: number; comparable: boolean; weekdayDrift: number;
  alignment: "calendar" | "festival";
  festival: { name: string; shiftDays: number } | null;
  priorFestivals: string[]; currentFestivals: string[];
  change: { revenue: number | null; orders: number | null; sessions: number | null; spend: number | null } | null;
};

type Payload = {
  available: boolean;
  align: "calendar" | "festival";
  forecast: {
    days: ForecastDay[]; total: { expected: number; low: number; high: number };
    lastYear: number | null; basis: "seasonal" | "trailing" | "none"; horizonDays: number;
  };
  backtest: BacktestDay[];
  history: Array<{ date: string; revenue: number }>;
  yearOnYear: { current: { start: string; end: string; totals: Totals; coverage: number }; years: YearRow[] } | null;
  annualGrowth: number | null;
};

const EMPTY: Payload = {
  available: false, align: "festival",
  forecast: { days: [], total: { expected: 0, low: 0, high: 0 }, lastYear: null, basis: "none", horizonDays: 0 },
  backtest: [], history: [], yearOnYear: null, annualGrowth: null,
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HORIZONS = [7, 14, 30];
const YEAR_CHOICES = [1, 2, 3];

const n = (v: number) => Math.round(v).toLocaleString("en-IN");
const pct = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`);
const day = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "2-digit" }).format(new Date(`${iso}T00:00:00`));

export function Outlook({ start, end }: { start: string; end: string }) {
  const [horizon, setHorizon] = useState(14);
  const [years, setYears] = useState<number[]>([1, 2]);
  const [align, setAlign] = useState<"festival" | "calendar">("festival");

  const requestKey = `${start}|${end}|${horizon}|${years.join(",")}|${align}`;
  const [result, setResult] = useState<{ key: string; data: Payload }>({ key: "", data: EMPTY });
  const answered = result.key === requestKey;
  const data = answered ? result.data : EMPTY;
  const loading = Boolean(start && end) && !answered;

  useEffect(() => {
    if (!start || !end) return;
    let cancelled = false;
    const query = new URLSearchParams({ start, end, horizon: String(horizon), years: years.join(","), align });
    fetch(`/api/insights/outlook?${query}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((body) => { if (!cancelled) setResult({ key: requestKey, data: body.ok ? body : EMPTY }); })
      .catch(() => { if (!cancelled) setResult({ key: requestKey, data: EMPTY }); });
    return () => { cancelled = true; };
  }, [start, end, horizon, years, align, requestKey]);

  if (!data.available && !loading) {
    return <div className="page-stack"><Unavailable
      title="Outlook"
      text="No daily history is loaded yet, so there is nothing to project forward or compare against."
    /></div>;
  }

  const { forecast: f, yearOnYear: yoy, backtest: recent } = data;
  const firstYear = yoy?.years.find((y) => y.comparable) ?? null;

  return <div className="page-stack">
    {/* These four answer the selected range. Everything about the forecast
        lives in its own panel below and is labelled as range-independent —
        tiles that never move while the date bar changes read as broken. */}
    <div className="metric-grid">
      <Metric label="Selected period" value={yoy ? money(yoy.current.totals.revenue) : "—"}
        note={yoy ? `${n(yoy.current.totals.orders)} orders · ${day(yoy.current.start)} – ${day(yoy.current.end)}` : ""} />
      <Metric label={firstYear ? `vs ${firstYear.yearsBack} year back` : "vs last year"}
        value={firstYear ? pct(firstYear.change!.revenue) : "—"}
        note={firstYear ? `${money(firstYear.totals.revenue)} then · ${firstYear.alignment === "festival" ? "festival-aligned" : "same dates"}` : "no comparable prior year"} />
      <Metric label="Orders change" value={firstYear ? pct(firstYear.change!.orders) : "—"}
        note={firstYear ? `${n(firstYear.totals.orders)} then` : ""} />
      <Metric label="Annual growth" value={data.annualGrowth === null ? "—" : pct(data.annualGrowth)}
        note={data.annualGrowth === null ? "needs a comparable prior year" : "compounded over the span compared"} />
    </div>

    {yoy && <Panel title="This period, in other years"
      subtitle={`${day(yoy.current.start)} – ${day(yoy.current.end)}${yoy.current.totals.daysWithData === 1 ? " — a single day, so read it as an anecdote" : ""}`}>
      <div className="geo-toolbar">
        <span>Align by</span>
        <button className={align === "festival" ? "active" : ""} onClick={() => setAlign("festival")}>Festival</button>
        <button className={align === "calendar" ? "active" : ""} onClick={() => setAlign("calendar")}>Calendar date</button>
      </div>
      <div className="geo-toolbar">
        <span>Compare with</span>
        {YEAR_CHOICES.map((v) => <button key={v} className={years.includes(v) ? "active" : ""}
          onClick={() => setYears((c) => c.includes(v) ? (c.length > 1 ? c.filter((y) => y !== v) : c) : [...c, v].sort((a, b) => a - b))}>
          {v} year{v === 1 ? "" : "s"} back
        </button>)}
      </div>

      <div className="channel-table">
        <div className="table-row header">
          <span>Period</span><span>Festivals</span><span>Revenue</span><span>Orders</span><span>Sessions</span><span>Coverage</span>
        </div>
        <div className="table-row">
          <b>{day(yoy.current.start)} – {day(yoy.current.end)}</b>
          <span>{yoy.years[0]?.currentFestivals.join(", ") || "—"}</span>
          <span>{money(yoy.current.totals.revenue)}</span>
          <span>{n(yoy.current.totals.orders)}</span>
          <span>{n(yoy.current.totals.sessions)}</span>
          <span>{Math.round(yoy.current.coverage * 100)}%</span>
        </div>
        {yoy.years.map((y) => <div className="table-row" key={y.yearsBack}>
          <b>{day(y.start)} – {day(y.end)}<small> {y.yearsBack}y back</small></b>
          <span>{y.priorFestivals.join(", ") || "—"}</span>
          <span>{money(y.totals.revenue)}{y.comparable && <small> {pct(y.change!.revenue)}</small>}</span>
          <span>{n(y.totals.orders)}{y.comparable && <small> {pct(y.change!.orders)}</small>}</span>
          <span>{n(y.totals.sessions)}{y.comparable && <small> {pct(y.change!.sessions)}</small>}</span>
          <span>{Math.round(y.coverage * 100)}%</span>
        </div>)}
      </div>

      {/* The reason this section exists, said plainly where it applies. */}
      {yoy.years.some((y) => y.alignment === "festival" && y.festival) && <div className="source-tag"><i />
        {yoy.years.filter((y) => y.festival).map((y) =>
          `${y.yearsBack}y back moved ${Math.abs(y.festival!.shiftDays)} days to meet ${y.festival!.name}`).join("; ")}
        {" "}— Hindu festivals follow a lunar calendar and drift about eleven days a year, so the same
        calendar date in two years is rarely the same kind of day.
      </div>}

      {yoy.years.some((y) => !y.comparable) && <div className="source-tag"><i />
        A year showing no percentages is one the data does not cover well enough. Comparing a partial
        period against a whole one reports a collapse that did not happen.
      </div>}

      {yoy.current.totals.daysWithData === 1 && <p className="muted">
        One day against one day is an anecdote, not a trend: a single weekday difference or one
        bulk order moves it entirely. Pick a week or a month to compare something stable.
      </p>}
    </Panel>}

    {recent.length > 0 && <Panel title="How the last days actually went"
      subtitle="Each day scored against what the model expected of it, using only what was known before that day">
      <div className="channel-table">
        <div className="table-row header">
          <span>Day</span><span>Festival</span><span>Actual</span><span>Expected</span><span>Gap</span><span>Reading</span>
        </div>
        {[...recent].reverse().map((d) => <div className="table-row" key={d.date}>
          <b>{WEEKDAYS[d.weekday]} {day(d.date)}</b>
          <span>{d.festival ?? "—"}</span>
          <span>{money(d.actual)}</span>
          <span>{money(d.expected)}</span>
          <span className={d.delta >= 0 ? undefined : "negative"}>{d.delta >= 0 ? "+" : ""}{money(d.delta)}</span>
          <span>{d.verdict}</span>
        </div>)}
      </div>
      <p className="muted">
        A day is only called above or below when it falls outside the ordinary range. Within the band
        it is &ldquo;as expected&rdquo;, because the band exists so that normal variation is not reported as news.
      </p>
    </Panel>}

    <Panel title={`What the next ${f.horizonDays} days should bring`}
      subtitle="Projected from the latest data — this panel does not change with the date range above">
      <div className="geo-toolbar">
        <span>Horizon</span>
        {HORIZONS.map((v) => <button key={v} className={horizon === v ? "active" : ""} onClick={() => setHorizon(v)}>{v} days</button>)}
      </div>

      <div className="live-today">
        <span>Expected<b>{money(f.total.expected)}</b></span>
        <span>Ordinary range<b>{money(f.total.low)} – {money(f.total.high)}</b></span>
        <span>Same stretch last year<b>{f.lastYear === null ? "—" : money(f.lastYear)}</b></span>
        <span>Basis<b>{f.basis === "seasonal" ? "Seasonal" : f.basis === "trailing" ? "Trailing" : "None"}</b></span>
      </div>

      {f.basis === "trailing" && <div className="source-tag"><i />
        No prior year to learn a season from, so these are trailing averages. They cannot know about November.
      </div>}

      {/* Above the table on purpose. Fourteen rows of expected-and-range is a
          table nobody reads twice; whether the band is wider than the rise it
          claims is visible in a second and inferable from two columns only
          with effort. */}
      <ForecastChart history={data.history} forecast={f.days} />

      <div className="channel-table">
        <div className="table-row header">
          <span>Day</span><span>Festival</span><span>Expected</span><span>Ordinary range</span><span>Season</span><span>Backed by</span>
        </div>
        {f.days.map((d) => <div className="table-row" key={d.date}>
          <b>{WEEKDAYS[d.weekday]} {day(d.date)}</b>
          <span>{d.festival ?? "—"}</span>
          <span>{money(d.expected)}</span>
          <span>{money(d.low)} – {money(d.high)}</span>
          <span>{d.seasonFactor === 1 ? "—" : `${d.seasonFactor.toFixed(2)}×`}</span>
          <span>{d.observations ? `${d.observations} days` : "—"}</span>
        </div>)}
      </div>

      <p className="muted">
        This knows the trailing level, the time of year, the weekday, and how this year compares with
        last. It knows nothing about a campaign starting on Thursday or a price change, and will be
        wrong whenever those happen — which is the use of it. A forecast earns its place because
        departures from it are informative, not because it is right.
      </p>
    </Panel>
  </div>;
}
