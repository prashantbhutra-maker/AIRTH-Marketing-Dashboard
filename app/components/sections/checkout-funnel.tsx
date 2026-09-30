"use client";

import { useEffect, useState } from "react";
import type { FunnelDay, FunnelSummary } from "@/lib/metrics/checkout-funnel";
import { Metric, Panel, Unavailable } from "../ui";

type Coverage = { first: string; last: string } | null;
type DayRow = FunnelDay & { summary: FunnelSummary };

type Payload = {
  available: boolean;
  coverage?: Coverage;
  totals: FunnelSummary;
  days: DayRow[];
};

const EMPTY_SUMMARY: FunnelSummary = {
  carts: 0, phone: 0, payment: 0, orders: 0, abandoned: 0, other: 0, events: 0,
  steps: [], overallRate: null, overallLost: 0, consistent: true,
};
const EMPTY: Payload = { available: false, coverage: null, totals: EMPTY_SUMMARY, days: [] };

/** A null rate means nothing entered the step — not that nothing converted. */
const pct = (value: number | null) => (value === null ? "—" : `${value.toFixed(1)}%`);
const n = (value: number) => value.toLocaleString("en-IN");
const day = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(new Date(`${iso}T00:00:00`));

export function CheckoutFunnel({ start, end }: { start: string; end: string }) {
  // The answer is stored with the question it answers, so one range's numbers
  // can never appear under another range's heading while a fetch is in flight.
  const requestKey = `${start}|${end}`;
  const [result, setResult] = useState<{ key: string; data: Payload }>({ key: "", data: EMPTY });
  const answered = result.key === requestKey;
  const data = answered ? result.data : EMPTY;
  const loading = Boolean(start && end) && !answered;

  // Which single day is being read on its own; empty means the whole range.
  const [picked, setPicked] = useState("");

  useEffect(() => {
    if (!start || !end) return;
    let cancelled = false;
    fetch(`/api/metrics/checkout-funnel?${new URLSearchParams({ start, end })}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => { if (!cancelled) setResult({ key: requestKey, data: body.available ? body : EMPTY }); })
      .catch(() => { if (!cancelled) setResult({ key: requestKey, data: EMPTY }); });
    return () => { cancelled = true; };
  }, [start, end, requestKey]);

  // Clearing the picked day during render rather than in an effect: an effect
  // would paint the old day's funnel under the new range first, then blank it.
  const [seenRange, setSeenRange] = useState(requestKey);
  if (seenRange !== requestKey) {
    setSeenRange(requestKey);
    setPicked("");
  }

  if (!data.available && !loading) {
    return <div className="page-stack"><Unavailable
      title="Checkout funnel"
      text="No checkout events are stored for this date range. The Fastrr webhook records them as they happen, so history begins when the webhook was first connected — it cannot be backfilled."
    /></div>;
  }

  const focused = picked ? data.days.find((row) => row.date === picked) : null;
  const view = focused ? focused.summary : data.totals;
  const scope = focused ? day(focused.date) : "selected range";

  return <div className="page-stack">
    <div className="metric-grid">
      <Metric label="Carts started" value={n(view.carts)} note={`Checkout opened · ${scope}`} />
      <Metric label="Phone entered" value={n(view.phone)} note={pct(view.steps[0]?.rate ?? null) + " of carts"} />
      <Metric label="Payment started" value={n(view.payment)} note={pct(view.steps[1]?.rate ?? null) + " of phone"} />
      <Metric label="Orders placed" value={n(view.orders)} note={pct(view.overallRate) + " of carts"} />
    </div>

    <Panel
      title={focused ? `Funnel on ${day(focused.date)}` : "Cart to order conversion"}
      subtitle={coverageNote(data.coverage, start, end)}
    >
      {/* The funnel is only readable as conversion while each stage outnumbers
          the next. If that inverts, the webhook has started sending something
          other than one event per stage, and every percentage below is
          meaningless — so say so rather than printing a confident 140%. */}
      {!view.consistent && <div className="source-tag"><i />
        A later stage outnumbers an earlier one, so these percentages are not conversion rates.
        The webhook is likely sending more than one event per checkout stage.
      </div>}

      <div className="live-today">
        <span>Carts<b>{n(view.carts)}</b></span>
        <span>Phone<b>{n(view.phone)}</b></span>
        <span>Payment<b>{n(view.payment)}</b></span>
        <span>Orders<b>{n(view.orders)}</b></span>
      </div>

      <div className="channel-table">
        <div className="table-row header"><span>Step</span><span>Entered</span><span>Reached</span><span>Conversion</span><span>Dropped off</span></div>
        {view.steps.map((step) => <div className="table-row" key={step.label}>
          <b>{step.label}</b>
          <span>{n(step.fromCount)}</span>
          <span>{n(step.toCount)}</span>
          <span>{pct(step.rate)}</span>
          <span>{step.lost >= 0 ? n(step.lost) : `+${n(-step.lost)}`}</span>
        </div>)}
        <div className="table-row">
          <b>Cart → Order</b>
          <span>{n(view.carts)}</span>
          <span>{n(view.orders)}</span>
          <span><b>{pct(view.overallRate)}</b></span>
          <span>{view.overallLost >= 0 ? n(view.overallLost) : `+${n(-view.overallLost)}`}</span>
        </div>
      </div>

      <p className="muted">
        {view.abandoned > 0 && `${n(view.abandoned)} events arrived tagged as abandoned. `}
        {view.other > 0 && `${n(view.other)} could not be placed at a stage. `}
        Counted by the day the event arrived, in IST. A cart opened near midnight
        and paid for after it falls on two different days, so single-day rates
        are same-day ratios rather than a tracked cohort.
      </p>
    </Panel>

    <Panel title="By day" subtitle={picked ? "Showing one day above — click it again to return to the whole range" : "Click a day to read its funnel on its own"}>
      <div className="channel-table">
        <div className="table-row header"><span>Day</span><span>Carts</span><span>Phone</span><span>Payment</span><span>Orders</span><span>Cart → Order</span></div>
        {data.days.map((row) => <div
          className={`table-row${picked === row.date ? " selected" : ""}`}
          key={row.date}
          onClick={() => setPicked(picked === row.date ? "" : row.date)}
          style={{ cursor: "pointer" }}
        >
          <b>{day(row.date)}</b>
          <span>{n(row.carts)}</span>
          <span>{n(row.phone)}</span>
          <span>{n(row.payment)}</span>
          <span>{n(row.orders)}</span>
          <span>{pct(row.summary.overallRate)}</span>
        </div>)}
      </div>
    </Panel>
  </div>;
}

/**
 * Says what the numbers actually cover.
 *
 * Checkout history starts when the webhook was connected, which is later than
 * most ranges the date bar offers. Asking for a year over three weeks of stored
 * events returns the three weeks — correctly, and with every figure identical
 * to the narrower range, which reads as a broken filter rather than a gap.
 */
function coverageNote(coverage: Coverage | undefined, start: string, end: string): string {
  const base = "Live checkout events from the Fastrr webhook";
  if (!coverage) return base;
  const partial = coverage.first > start || coverage.last < end;
  return partial
    ? `${base} · showing ${day(coverage.first)}–${day(coverage.last)}, the only checkout history stored inside this range`
    : base;
}
