"use client";

/**
 * Maintenance — jobs you can run yourself.
 *
 * Kept apart from Data health deliberately. That screen is read by anyone
 * signed in and shows only whether a source is connected; this one performs
 * work. Nothing here displays business data, credentials, or error text, so the
 * separation costs nothing and keeps each screen's purpose obvious.
 *
 * The point of it existing at all: filling a gap in history should never
 * require a developer's laptop. A laptop is not part of the system, cannot be
 * audited, and leaves no record of what was run.
 */

import { useCallback, useRef, useState } from "react";
import { Panel } from "../ui";
import { Rebuild } from "./rebuild";

type Phase = "idle" | "running" | "done" | "stopped";

const CONNECTORS = [
  { id: "commerce", label: "Orders and revenue", note: "Shiprocket and Shopify" },
  { id: "analytics", label: "Sessions and geography", note: "GA4" },
  { id: "ads", label: "Ad spend", note: "Meta and Google" },
  { id: "air-quality", label: "Air quality", note: "PM2.5 by city zone" },
  {
    id: "zone-air-response",
    label: "Air-quality effect on sales",
    note: "measured over all history, runs once",
    /**
     * Not a window, so the month loop does not apply.
     *
     * This measures a relationship across everything stored. Run month by
     * month it would do the full two-year computation twelve times for a year
     * of months and store the same answer twelve times — slower, and with
     * nothing to show for it.
     */
    wholeHistory: true,
  },
] as const;

/** Every month from `from` to `to`, as first/last day pairs. */
function months(from: string, to: string): Array<{ label: string; start: string; end: string }> {
  const out: Array<{ label: string; start: string; end: string }> = [];
  let [year, month] = from.split("-").map(Number);
  const [endYear, endMonth] = to.split("-").map(Number);
  if (!year || !month || !endYear || !endMonth) return out;
  const pad = (n: number) => String(n).padStart(2, "0");

  while (year < endYear || (year === endYear && month <= endMonth)) {
    out.push({
      label: `${year}-${pad(month)}`,
      start: `${year}-${pad(month)}-01`,
      end: `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`,
    });
    if (++month > 12) { month = 1; year++; }
  }
  return out;
}

const thisMonth = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};

export function Maintenance() {
  const [connector, setConnector] = useState<string>("commerce");
  const [from, setFrom] = useState("2024-08");
  const [to, setTo] = useState(thisMonth());
  const [phase, setPhase] = useState<Phase>("idle");
  const [log, setLog] = useState<string[]>([]);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  /**
   * Check each month against Shopify after writing it.
   *
   * A rebuild that only reports rows written says nothing about whether the
   * month is now right. This re-reads the same month from Shopify and compares
   * it with what was just stored, so a month that did not land is named while
   * the operator is still looking — rather than discovered weeks later.
   *
   * It doubles the Shopify work for the months it covers, which is the correct
   * trade for a one-time historical rebuild and the reason it can be turned
   * off for an ordinary refresh.
   */
  const [verify, setVerify] = useState(true);
  const stop = useRef(false);

  const append = useCallback((line: string) => setLog((prev) => [line, ...prev].slice(0, 16)), []);

  const run = useCallback(async () => {
    // One pass for anything measured over all history, rather than one per
    // month. The end date is still taken from the range, because that is what
    // the stored measurement records as the window it covers.
    const wholeHistory = CONNECTORS.some(
      (item) => item.id === connector && "wholeHistory" in item && item.wholeHistory,
    );
    const windows = wholeHistory
      ? months(to, to)
      : months(from, to);
    if (!windows.length) { append("That range covers no months."); return; }

    stop.current = false;
    setPhase("running");
    setLog([]);
    setDone(0);
    setTotal(windows.length);

    let written = 0;
    let verified = 0;
    let disagreed = 0;
    for (const window of windows) {
      if (stop.current) {
        append(`Stopped. ${written.toLocaleString("en-IN")} rows written; re-running is safe.`);
        setPhase("stopped");
        return;
      }
      try {
        const response = await fetch("/api/admin/backfill", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ connector, start: window.start, end: window.end }),
        });
        const body = await response.json();
        if (!response.ok || !body.ok) {
          append(`${window.label} — failed: ${body.error ?? response.status}`);
        } else {
          written += body.rowsWritten;
          append(`${window.label} — ${body.rowsWritten.toLocaleString("en-IN")} rows, ${(body.durationMs / 1000).toFixed(1)}s`);
          // What the sync decided, not only how much it wrote. The commerce
          // sync names every channel it counted and every one it excluded;
          // without that on screen, a wrong total is just a number to argue
          // with rather than something anyone can act on.
          for (const warning of (body.warnings ?? []) as string[]) append(`    ${warning}`);

          // Reconciled against Shopify itself, not against another of our own
          // tables. Only the commerce connector writes orders, so only it has
          // anything to reconcile.
          if (verify && connector === "commerce") {
            try {
              const check = await fetch(
                `/api/admin/reconcile?start=${window.start}&end=${window.end}`,
                { cache: "no-store" },
              );
              const r = await check.json();
              if (!check.ok || !r.ok) {
                append(`    not verified: ${r.error ?? check.status}`);
              } else {
                const shopify = Number(r.fetched?.countedRevenue ?? 0);
                const stored = Number(r.stored?.revenue ?? 0);
                const orderGap = Number(r.fetched?.countedOrders ?? 0) - Number(r.stored?.orders ?? 0);
                const revenueGap = Math.round((shopify - stored) * 100) / 100;
                // A rupee of tolerance: both sides are numeric(14,2) summed and
                // cast, which can leave a hair that is not a disagreement.
                if (orderGap === 0 && Math.abs(revenueGap) <= 1) {
                  verified += 1;
                  append(`    reconciles with Shopify: ${r.stored?.orders ?? 0} orders, ₹${stored.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
                } else {
                  disagreed += 1;
                  append(
                    `    DOES NOT RECONCILE: Shopify ${r.fetched?.countedOrders ?? 0} orders / ` +
                    `₹${shopify.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, ` +
                    `stored ${r.stored?.orders ?? 0} / ₹${stored.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` +
                    `(${orderGap >= 0 ? "+" : ""}${orderGap} orders, ${revenueGap >= 0 ? "+" : ""}₹${revenueGap.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`,
                  );
                }
              }
            } catch {
              append(`    not verified: could not reach the server`);
            }
          }
        }
      } catch {
        append(`${window.label} — failed: could not reach the server`);
      }
      setDone((value) => value + 1);
    }

    append(
      wholeHistory
        ? `Finished. ${written.toLocaleString("en-IN")} zones measured over all stored history.`
        : `Finished. ${written.toLocaleString("en-IN")} rows across ${windows.length} months.`,
    );
    // Said last, so it is the line left on screen. A rebuild that wrote every
    // month and reconciled none of them is not a finished rebuild.
    if (verify && connector === "commerce" && verified + disagreed > 0) {
      append(
        disagreed === 0
          ? `All ${verified} month(s) reconcile with Shopify.`
          : `${disagreed} month(s) DO NOT reconcile with Shopify and ${verified} do. ` +
            `The failing months are named above; re-running them is safe.`,
      );
    }
    setPhase("done");
  }, [connector, from, to, append, verify]);

  const running = phase === "running";

  return <div className="page-stack">
    {/*
      * First, because it is the one to reach for.
      *
      * The panel below drives its loop from this browser, which is right for a
      * month or two and wrong for three years: closing the laptop stops it. The
      * rebuild queues the work in the database instead, so the server carries
      * it out whether or not anybody is watching.
      */}
    <Rebuild />

    <Panel
      title="Re-fetch history"
      subtitle="Pull months the scheduled sync never covered, or refresh months already stored. Safe to repeat."
    >
      <div className="backfill-controls">
        <label>
          <span>Data</span>
          <select value={connector} onChange={(event) => setConnector(event.target.value)} disabled={running}>
            {CONNECTORS.map((item) => <option key={item.id} value={item.id}>{item.label} — {item.note}</option>)}
          </select>
        </label>
        <label>
          <span>From</span>
          <input type="month" value={from} onChange={(event) => setFrom(event.target.value)} disabled={running} />
        </label>
        <label>
          <span>To</span>
          <input type="month" value={to} onChange={(event) => setTo(event.target.value)} disabled={running} />
        </label>
        {connector === "commerce" && <label className="backfill-verify">
          <input
            type="checkbox"
            checked={verify}
            onChange={(event) => setVerify(event.target.checked)}
            disabled={running}
          />
          <span>Check each month against Shopify after writing it</span>
        </label>}
        {running
          ? <button className="ghost-button" onClick={() => { stop.current = true; }}>Stop</button>
          : <button className="ghost-button" onClick={run}>Start</button>}
      </div>

      {total > 0 && <div className="backfill-progress">
        <div className="backfill-bar"><i style={{ width: `${(done / total) * 100}%` }} /></div>
        <span>{done} of {total} months</span>
      </div>}

      {log.length > 0 && <div className="backfill-log">{log.map((line, index) => <div key={index}>{line}</div>)}</div>}

      <p className="footnote">
        Runs one month per request, because a request is stopped after 60 seconds. <strong>Keep this screen open while
        it works</strong> — the loop is in this browser, so closing it stops the run. For a long rebuild use the panel
        above, which does not depend on this page being open.
        Stopping is safe and anything already fetched is kept — every write replaces a month rather than adding to it.
        Each run is recorded alongside the scheduled syncs.
      </p>
      {connector === "commerce" && <p className="footnote">
        Checking a month re-reads it from Shopify and compares it with what was just stored, so a month that did not
        land is named while you are still here rather than found weeks later. It roughly doubles the Shopify work,
        which is worth it for a historical rebuild and not for an ordinary refresh.
      </p>}
    </Panel>

    <Panel title="When to use this" subtitle="Three cases, and nothing else needs it">
      <div className="health-list">
        <div><i className="ok" /><span><strong>A gap in history</strong><small>A month shows no data because the sync was not running then</small></span><b>Re-fetch it</b></div>
        <div><i className="ok" /><span><strong>Figures changed at the source</strong><small>Cancellations and RTOs settle for weeks; the nightly job only revisits 14 days</small></span><b>Re-fetch those months</b></div>
        <div><i className="ok" /><span><strong>After a data-handling fix</strong><small>Stored rows keep the shape they were written with until refetched — city names, dates, order matching</small></span><b>Re-fetch the affected range</b></div>
      </div>
      <p className="footnote">Day-to-day freshness needs none of this. The scheduled job covers it, and opening the dashboard refreshes anything older than 30 minutes.</p>
    </Panel>
  </div>;
}
