"use client";

/**
 * The historical rebuild, watched rather than driven.
 *
 * The difference from "Re-fetch history" above it is the whole point. That
 * panel's loop lives in this browser: closing the laptop stops it. This one
 * creates a job in the database and the work is done by whichever worker gets
 * there — a chained invocation, or the scheduled cron. This screen starts it,
 * reports it, and steers it; it is not required for it to finish.
 *
 * So the controls are deliberately not a progress bar with a Stop button. They
 * are Pause, Resume, Cancel and Retry, because the job outlives the page.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Panel } from "../ui";

type MonthStatus = "pending" | "running" | "reconciled" | "written" | "disagreed" | "failed";

type MonthRow = {
  month: string;
  status: MonthStatus;
  attempts: number;
  rowsWritten: number;
  commerceOk: boolean | null;
  pincodeOk: boolean | null;
  cityOk: boolean | null;
  trafficOk: boolean | null;
  shopifyOrders: number | null;
  storedOrders: number | null;
  unplacedOrders: number | null;
  unattributedOrders: number | null;
  detail: string;
};

type Snapshot = {
  id: string;
  fromMonth: string;
  toMonth: string;
  takenAt: string | null;
  restoredAt: string | null;
  totalRows: number;
  tables: Array<{ table: string; rows: number }>;
};

type Progress = {
  job: {
    id: string; status: string; fromMonth: string; toMonth: string;
    connector: string; verify: boolean; note: string;
  } | null;
  counts: Record<MonthStatus, number>;
  total: number;
  remaining: number;
  months: MonthRow[];
};

const thisMonth = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};

/** Every month Shopify holds. Before this there is nothing to fetch. */
const HISTORY_START = "2023-11";

/**
 * How long a lack of progress is tolerated before this page nudges the queue.
 *
 * The continuation that normally advances the job runs in `after()`, which is
 * a best effort — so it can simply not happen, and then nothing moves until
 * the next cron, hours away. Rather than tell the operator to wait, the page
 * asks for one worker when it can see that nothing is running and nothing has
 * changed. It is a watchdog, not a driver: it fires only when the chain looks
 * dead, so in the ordinary case this page sends nothing at all.
 */
const STALL_POLLS = 3;

/** While something is moving, and while nothing is. */
const LIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 60_000;

export function Rebuild() {
  const [from, setFrom] = useState(HISTORY_START);
  const [to, setTo] = useState(thisMonth());
  const [verify, setVerify] = useState(true);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [message, setMessage] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const stalled = useRef(0);
  const lastSignature = useRef("");
  const loadedSnapshots = useRef(false);

  const load = useCallback(async (): Promise<Progress | null> => {
    try {
      const response = await fetch("/api/admin/rebuild", { cache: "no-store" });
      const body = (await response.json()) as Progress & { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) {
        setMessage(body.error ?? `Could not read progress (${response.status}).`);
        return null;
      }
      setProgress(body);
      return body;
    } catch {
      setMessage("Could not reach the server.");
      return null;
    }
  }, []);

  const post = useCallback(async (payload: Record<string, unknown>, path = "/api/admin/rebuild") => {
    setBusy(true);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      setMessage(
        body.ok
          ? (body.note ?? body.next ?? "Done.")
          : (body.error ?? `Request failed (${response.status}).`),
      );
      await load();
      return body;
    } catch {
      setMessage("Could not reach the server.");
      return null;
    } finally {
      setBusy(false);
    }
  }, [load]);

  // Loaded once, and after anything that could change it. Not polled: a
  // restore point does not move on its own.
  const loadSnapshots = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/rebuild", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "snapshots" }),
      });
      const body = await response.json();
      if (body.ok) setSnapshots(body.snapshots ?? []);
    } catch { /* the panel is useful without it */ }
  }, []);
  /*
   * Polls while there is a live job, and far less often when there is not.
   *
   * A fixed five-second interval was a request every five seconds for as long
   * as anybody left this screen open, whether or not a rebuild existed. On a
   * plan with a monthly invocation allowance that is a bill for nothing, so
   * the interval follows the job: quick while something is moving, once a
   * minute while nothing is.
   *
   * Self-scheduling rather than setInterval, so the next delay is chosen after
   * seeing the answer rather than fixed before the first one.
   */
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      const current = await load();
      if (cancelled) return;

      // Read alongside the first progress poll rather than in an effect of
      // its own: a restore point does not change on its own, so once is
      // enough, and one effect is fewer moving parts than two.
      if (!loadedSnapshots.current) {
        loadedSnapshots.current = true;
        await loadSnapshots();
        if (cancelled) return;
      }

      const live = current?.job
        && (current.job.status === "queued" || current.job.status === "running")
        && current.remaining > 0;

      if (live) {
        const signature = `${current.counts.reconciled}/${current.counts.written}/` +
          `${current.counts.disagreed}/${current.counts.failed}/${current.counts.running}`;
        if (signature === lastSignature.current) stalled.current += 1;
        else { stalled.current = 0; lastSignature.current = signature; }

        // Nothing running and nothing moving: the continuation did not happen.
        if (stalled.current >= STALL_POLLS && current.counts.running === 0) {
          stalled.current = 0;
          await fetch("/api/admin/rebuild/tick", { method: "POST" }).catch(() => {});
        }
      }

      if (!cancelled) timer = setTimeout(() => void tick(), live ? LIVE_POLL_MS : IDLE_POLL_MS);
    };

    void tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [load, loadSnapshots]);

  const job = progress?.job ?? null;
  const live = job?.status === "queued" || job?.status === "running";
  const counts = progress?.counts;

  return <Panel
    title="Rebuild history in the cloud"
    subtitle="Queued in the database and carried out by the server. Closing this screen does not stop it."
  >
    {!live && <div className="backfill-controls">
      <label>
        <span>From</span>
        <input type="month" value={from} min={HISTORY_START}
          onChange={(event) => setFrom(event.target.value)} disabled={busy} />
      </label>
      <label>
        <span>To</span>
        <input type="month" value={to} onChange={(event) => setTo(event.target.value)} disabled={busy} />
      </label>
      <label className="backfill-verify">
        <input type="checkbox" checked={verify}
          onChange={(event) => setVerify(event.target.checked)} disabled={busy} />
        <span>Check every month against Shopify on all four tables</span>
      </label>
      <button className="ghost-button" disabled={busy}
        onClick={async () => { await post({ action: "snapshot", from, to }); await loadSnapshots(); }}>
        Take a restore point first
      </button>
      <button className="ghost-button" disabled={busy}
        onClick={() => void post({ action: "start", from, to, connector: "commerce", verify })}>
        Queue the rebuild
      </button>
    </div>}

    {!live && <p className="footnote">
      Take the restore point before queueing. It copies this range&rsquo;s rows out of the four
      reporting tables so the rebuild can be undone — re-running a month cannot double a figure, but it
      can replace one with a worse one, and redeploying the previous code does not put rows back.
      Restoring replaces the whole range, including the GA4 sessions and Shiprocket rows written since,
      and asks for the restore point&rsquo;s id typed back before it will act.
    </p>}

    {snapshots.length > 0 && <div className="rebuild-months">
      {snapshots.slice(0, 4).map((snapshot) => <div key={snapshot.id} className="rebuild-month is-written">
        <b>{snapshot.fromMonth}</b>
        <span className="rebuild-status">restore pt</span>
        <span className="rebuild-dims" />
        <small>
          {snapshot.totalRows.toLocaleString("en-IN")} rows kept
          {snapshot.takenAt ? ` · taken ${snapshot.takenAt.slice(0, 16).replace("T", " ")}` : ""}
          {snapshot.restoredAt ? " · already restored once" : ""}
          {` · id ${snapshot.id}`}
        </small>
      </div>)}
    </div>}

    {job && <>
      <div className="health-list">
        <div>
          <i className={live ? "warn" : job.status === "done" ? "ok" : "bad"} />
          <span>
            <strong>{job.fromMonth} to {job.toMonth} — {job.status}</strong>
            <small>
              {job.connector}
              {job.verify ? ", verified against Shopify" : ", not verified"}
              {progress ? ` · ${progress.total - progress.remaining} of ${progress.total} months settled` : ""}
            </small>
          </span>
          <b>{progress?.remaining ?? 0} left</b>
        </div>
      </div>

      {counts && <div className="backfill-progress">
        <div className="backfill-bar">
          <i style={{ width: `${progress!.total ? ((progress!.total - progress!.remaining) / progress!.total) * 100 : 0}%` }} />
        </div>
        <span>
          {counts.reconciled} reconciled · {counts.written} written, unverified ·{" "}
          {counts.disagreed} disagree · {counts.failed} failed · {counts.running} running
        </span>
      </div>}

      <div className="backfill-controls">
        {live
          ? <button className="ghost-button" disabled={busy}
              onClick={() => void post({ action: "pause", jobId: job.id })}>Pause</button>
          : job.status === "paused"
            ? <button className="ghost-button" disabled={busy}
                onClick={() => void post({ action: "resume", jobId: job.id })}>Resume</button>
            : null}
        {job.status !== "cancelled" && job.status !== "done" && <button className="ghost-button" disabled={busy}
          onClick={() => void post({ action: "cancel", jobId: job.id })}>Cancel</button>}
        {(counts?.failed ?? 0) > 0 && <button className="ghost-button" disabled={busy}
          onClick={() => void post({ action: "retry-failed", jobId: job.id })}>
          Retry {counts!.failed} failed month(s)
        </button>}
        {live && <button className="ghost-button" disabled={busy}
          onClick={() => void post({}, "/api/admin/rebuild/tick")}>Run a slice now</button>}
      </div>

      {progress && progress.months.length > 0 && <div className="rebuild-months">
        {progress.months.map((month) => <div key={month.month} className={`rebuild-month is-${month.status}`}>
          <b>{month.month}</b>
          <span className="rebuild-status">{month.status}</span>
          {/*
            * All four tables, separately. A month is not rebuilt because
            * commerce_daily matches Shopify: the Overview reads that one and
            * Geography and Traffic read three others, and twenty-five of
            * twenty-eight stored months currently disagree across them.
            */}
          <span className="rebuild-dims">
            <i className={dim(month.commerceOk)} title="commerce_daily against Shopify">L</i>
            <i className={dim(month.pincodeOk)} title="order_geo_daily (pincode) against the ledger">P</i>
            <i className={dim(month.cityOk)} title="geo_daily (city) against the ledger">C</i>
            <i className={dim(month.trafficOk)} title="traffic_daily against the ledger">T</i>
          </span>
          <small>
            {month.rowsWritten ? `${month.rowsWritten.toLocaleString("en-IN")} rows` : "—"}
            {month.attempts > 1 ? ` · attempt ${month.attempts}` : ""}
            {/*
              * Shown even when the month reconciles, because it is not a
              * disagreement and is still worth seeing: an order Shopify gave
              * no address for is counted in the ('', '') bucket, so a month
              * can agree to the paise and still have most of its geography in
              * one unnamed row.
              */}
            {month.unplacedOrders ? ` · ${month.unplacedOrders} with no city` : ""}
            {month.unattributedOrders ? ` · ${month.unattributedOrders} unattributed` : ""}
            {month.detail ? ` · ${month.detail}` : ""}
          </small>
        </div>)}
      </div>}
    </>}

    {message && <p className="footnote">{message}</p>}

    <p className="footnote">
      The queue lives in the database, so any worker can advance it: the server continues itself after each month, and
      the twice-daily scheduled job picks up anything the continuation missed. Unattended it finishes in about half an
      hour when the continuation works, and within a few days at worst if it never does. A month interrupted part-way
      becomes available again after five minutes and is written afresh, never added to.
    </p>
    <p className="footnote">
      L, P, C and T are the four tables a month has to satisfy: the ledger against Shopify, then pincode geography,
      city geography and traffic against the ledger. A month counts as reconciled only when every one of them agrees —
      the ledger matching Shopify on its own is what let the current discrepancy go unnoticed. Hollow means not
      checked, which is not the same as correct.
    </p>
  </Panel>;
}

/** Filled for agreement, crossed for disagreement, hollow for not checked. */
function dim(value: boolean | null): string {
  if (value === null) return "unchecked";
  return value ? "ok" : "bad";
}
