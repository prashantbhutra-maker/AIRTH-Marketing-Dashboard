"use client";

/**
 * Pull missing history, from the dashboard.
 *
 * The dashboard has to be able to fill its own gaps. Doing this from a laptop
 * made the data depend on a machine that is not part of the system and leaves
 * no record of what was run — so it lives here, where it is authenticated,
 * logged to sync_runs, and visible to whoever comes next.
 *
 * A month at a time because a serverless function is stopped at 60 seconds.
 * Progress is shown month by month rather than as a spinner: the run takes
 * minutes, and a control that only says "working" gives no way to tell slow
 * from stuck.
 */

import { useCallback, useRef, useState } from "react";
import { Panel } from "../ui";

type Phase = "idle" | "running" | "done" | "stopped" | "failed";

const CONNECTORS = [
  { id: "commerce", label: "Orders and revenue", note: "Shiprocket and Shopify" },
  { id: "analytics", label: "Sessions and geography", note: "GA4" },
  { id: "ads", label: "Ad spend", note: "Meta and Google" },
] as const;

/** Every month from `from` to `to`, as first/last day pairs. */
function months(from: string, to: string): Array<{ label: string; start: string; end: string }> {
  const out: Array<{ label: string; start: string; end: string }> = [];
  let [year, month] = from.split("-").map(Number);
  const [endYear, endMonth] = to.split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");

  while (year < endYear || (year === endYear && month <= endMonth)) {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    out.push({
      label: `${year}-${pad(month)}`,
      start: `${year}-${pad(month)}-01`,
      end: `${year}-${pad(month)}-${pad(lastDay)}`,
    });
    if (++month > 12) { month = 1; year++; }
  }
  return out;
}

const thisMonth = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};

export function BackfillPanel() {
  const [connector, setConnector] = useState<string>("commerce");
  const [from, setFrom] = useState("2024-08");
  const [to, setTo] = useState(thisMonth());
  const [phase, setPhase] = useState<Phase>("idle");
  const [log, setLog] = useState<string[]>([]);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const stop = useRef(false);

  const append = useCallback((line: string) => setLog((prev) => [line, ...prev].slice(0, 14)), []);

  const run = useCallback(async () => {
    const windows = months(from, to);
    if (!windows.length) {
      append("That range covers no months.");
      setPhase("failed");
      return;
    }

    stop.current = false;
    setPhase("running");
    setLog([]);
    setDone(0);
    setTotal(windows.length);

    let written = 0;
    for (const window of windows) {
      if (stop.current) {
        append(`Stopped. ${written.toLocaleString("en-IN")} rows written so far; re-running is safe.`);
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
        }
      } catch (error) {
        append(`${window.label} — failed: ${error instanceof Error ? error.message : "network error"}`);
      }
      setDone((value) => value + 1);
    }

    append(`Finished. ${written.toLocaleString("en-IN")} rows written across ${windows.length} months.`);
    setPhase("done");
  }, [connector, from, to, append]);

  const running = phase === "running";

  return <Panel
    title="Backfill history"
    subtitle="Fetch past months the scheduled sync never covered. Safe to repeat — each month overwrites itself."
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
      Runs a month at a time because a request is stopped after 60 seconds. Keep this screen open while it works;
      stopping is safe, and anything already fetched is kept. Every run is recorded above alongside the scheduled syncs.
    </p>
  </Panel>;
}
