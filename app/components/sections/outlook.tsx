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
      <Metric label="Sales in this period" value={yoy ? money(yoy.current.totals.revenue) : "—"}
        note={yoy ? `${n(yoy.current.totals.orders)} orders · ${day(yoy.current.start)} – ${day(yoy.current.end)}` : ""} />
      <Metric label={firstYear ? `Up or down vs ${firstYear.yearsBack} year${firstYear.yearsBack === 1 ? "" : "s"} ago` : "Compared with last year"}
        value={firstYear ? pct(firstYear.change!.revenue) : "—"}
        note={firstYear ? `${money(firstYear.totals.revenue)} back then · ${firstYear.alignment === "festival" ? "matched to the same festival" : "same dates on the calendar"}` : "we don\u2019t have enough of last year to compare"} />
      <Metric label="Orders, up or down" value={firstYear ? pct(firstYear.change!.orders) : "—"}
        note={firstYear ? `${n(firstYear.totals.orders)} orders back then` : ""} />
      <Metric label="Growth per year" value={data.annualGrowth === null ? "—" : pct(data.annualGrowth)}
        note={data.annualGrowth === null ? "needs a full earlier year to work this out" : "average yearly growth over the period compared"} />
    </div>

    {yoy && <Panel title="The same dates in earlier years"
      subtitle={`${day(yoy.current.start)} – ${day(yoy.current.end)}${yoy.current.totals.daysWithData === 1 ? " — one day only, so treat it as a story rather than a trend" : ""}`}>
      <div className="geo-toolbar">
        <span>Match earlier years by</span>
        <button className={align === "festival" ? "active" : ""} onClick={() => setAlign("festival")}>Festival</button>
        <button className={align === "calendar" ? "active" : ""} onClick={() => setAlign("calendar")}>Same date</button>
      </div>
      <div className="geo-toolbar">
        <span>Show me</span>
        {YEAR_CHOICES.map((v) => <button key={v} className={years.includes(v) ? "active" : ""}
          onClick={() => setYears((c) => c.includes(v) ? (c.length > 1 ? c.filter((y) => y !== v) : c) : [...c, v].sort((a, b) => a - b))}>
          {v} year{v === 1 ? "" : "s"} ago
        </button>)}
      </div>

      <div className="channel-table">
        <div className="table-row header">
          <span>Dates</span><span>Festivals then</span><span>Sales</span><span>Orders</span><span>Visits</span><span>Days we have</span>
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
          <b>{day(y.start)} – {day(y.end)}<small> {y.yearsBack} year{y.yearsBack === 1 ? "" : "s"} ago</small></b>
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
        {" "}— Indian festivals move by about eleven days each year, so the same date in two years is
        rarely the same kind of day. Comparing last Diwali with an ordinary Wednesday this year would
        make a normal week look like a collapse.
      </div>}

      {yoy.years.some((y) => !y.comparable) && <div className="source-tag"><i />
        A year with no percentage beside it is one we don’t have enough days for. Comparing ten days
        of last November against a full thirty of this one would show a two-thirds drop that never
        happened, so we show nothing instead of something wrong.
      </div>}

      {yoy.current.totals.daysWithData === 1 && <p className="muted">
        One day against one day doesn’t tell you much — a different day of the week, or one large
        order, changes it completely. Pick a week or a month for something you can rely on.
      </p>}
    </Panel>}

    {recent.length > 0 && <Panel title="How recent days turned out"
      subtitle="Each day compared with what we would have expected, using only what we knew before that day">
      <div className="channel-table">
        <div className="table-row header">
          <span>Day</span><span>Festival</span><span>What happened</span><span>What we expected</span><span>Difference</span><span>Verdict</span>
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
        A day is only called above or below when it lands outside the normal range. Anything inside
        that range is &ldquo;as expected&rdquo; — sales move around a bit every day, and calling that news
        would mean crying wolf constantly.
      </p>
    </Panel>}

    <Panel title={`What the next ${f.horizonDays} days should bring`}
      subtitle="Based on the most recent data — this part does not change when you change the dates above">
      <div className="geo-toolbar">
        <span>Look ahead</span>
        {HORIZONS.map((v) => <button key={v} className={horizon === v ? "active" : ""} onClick={() => setHorizon(v)}>{v} days</button>)}
      </div>

      <div className="live-today">
        <span>We expect<b>{money(f.total.expected)}</b></span>
        <span>Normal range<b>{money(f.total.low)} – {money(f.total.high)}</b></span>
        <span>Same days last year<b>{f.lastYear === null ? "—" : money(f.lastYear)}</b></span>
        <span>Based on<b>{f.basis === "seasonal" ? "Last year\u2019s pattern" : f.basis === "trailing" ? "Recent weeks only" : "Nothing yet"}</b></span>
      </div>

      {f.basis === "trailing" && <div className="source-tag"><i />
        We don’t have last year to learn the seasonal pattern from, so these are just recent averages.
        They have no way of knowing November is your busiest month.
      </div>}

      {/* Above the table on purpose. Fourteen rows of expected-and-range is a
          table nobody reads twice; whether the band is wider than the rise it
          claims is visible in a second and inferable from two columns only
          with effort. */}
      <ForecastChart history={data.history} forecast={f.days} />

      <div className="channel-table">
        <div className="table-row header">
          <span>Day</span><span>Festival</span><span>We expect</span><span>Normal range</span><span>Busier than usual?</span><span>Based on</span>
        </div>
        {f.days.map((d) => <div className="table-row" key={d.date}>
          <b>{WEEKDAYS[d.weekday]} {day(d.date)}</b>
          <span>{d.festival ?? "—"}</span>
          <span>{money(d.expected)}</span>
          <span>{money(d.low)} – {money(d.high)}</span>
          <span>{d.seasonFactor === 1 ? "—" : `${d.seasonFactor.toFixed(1)}× a normal day`}</span>
          <span>{d.observations ? `${d.observations} similar days last year` : "—"}</span>
        </div>)}
      </div>

      <p className="muted">
        This is worked out from how you have been trading lately, what time of year it is, which day
        of the week it falls on, and how this year compares with last. It knows nothing about a
        campaign you start on Thursday or a price change — so it will be wrong whenever those happen.
        That is the useful part: when a day lands well outside this, something real caused it, and
        that is worth finding.
      </p>
    </Panel>
  </div>;
}
