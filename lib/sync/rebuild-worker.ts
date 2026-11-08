/**
 * One slice of the historical rebuild: claim a month, write it, verify it.
 *
 * Deliberately knows nothing about HTTP. It is handed a time budget and a
 * database client and it turns the queue's handle until the budget runs out —
 * so the same function serves a dashboard request, a chained continuation and
 * a cron recovery, and a test can drive it against PGlite with the connectors
 * mocked. The thing most likely to be wrong in a job runner is its behaviour
 * when interrupted, and that is only testable if the runner is callable.
 *
 * ---------------------------------------------------------------------------
 * What the budget is for
 *
 * A Vercel function is stopped at 60 seconds with no warning and no cleanup. A
 * month of commerce measured about 19 seconds for a fourteen-day window, and a
 * verified month pays for the window twice — once to write it, once to read it
 * back from Shopify. So a slice must decide, before starting a month, whether
 * it can finish one: starting a month it cannot finish costs a lease timeout
 * and an attempt for nothing.
 *
 * The estimate comes from the months this slice has already done rather than a
 * constant, because the right number depends on how many orders a month holds
 * and nobody knows that in advance. Before the first month there is no
 * measurement, so it uses a deliberately pessimistic default.
 *
 * ---------------------------------------------------------------------------
 * READ-ONLY
 *
 * Every connector reached from here goes through `lib/http/client.ts`, where
 * `assertReadOnly` refuses anything that is not a permitted read. Nothing in
 * this file, and nothing it calls, can create, change, cancel, refund or
 * fulfil anything on Shopify or any other external platform.
 */

import { getSql } from "@/lib/db/client";
import type { SqlClient } from "@/lib/db/client";
import { recordSync } from "@/lib/db/client";
import { reconcile, storedDimensions } from "@/lib/insights/reconcile";
import type { Reconciliation, StoredDimensions } from "@/lib/insights/reconcile";
import { CONNECTORS, VERIFIABLE_CONNECTOR, isConnector } from "./registry";
import type { ConnectorResult, ConnectorOptions } from "./registry";
import { WriteFenceLostError } from "@/lib/db/upsert";
import {
  activeJob, claimNextMonth, finishMonth, failMonth, settleJob, monthWindow, rebuildProgress,
  monthWriteFence, requeueMonth, MAX_ATTEMPTS,
} from "./rebuild";
import type { Claim, Month, MonthOutcome, RebuildJob } from "./rebuild";

/** A rupee of slack. Both sides are numeric(14,2) summed through a float cast. */
const TOLERANCE = 1;

/** How long a slice may run before it stops starting new months. */
export const DEFAULT_BUDGET_MS = 45_000;

/**
 * What a month is assumed to cost before this slice has measured one.
 *
 * Pessimistic on purpose: over-estimating costs a slice that does one month
 * instead of two, and under-estimating costs a month killed mid-write, which
 * then has to wait out a five-minute lease before anybody can retry it.
 */
const ASSUMED_MONTH_MS = 40_000;

/**
 * Below this, a slice starts nothing at all.
 *
 * A caller with four seconds left should not claim a month: the write would be
 * killed part-way, the lease would sit for five minutes, and an attempt would
 * be spent for nothing. Above it, the first month is attempted even when the
 * budget looks too small — see the loop.
 */
export const MINIMUM_SLICE_MS = 15_000;

/** Injected in tests. Production passes nothing and the real connectors run. */
export type ConnectorRunner = (
  connector: string,
  start: string,
  end: string,
  options?: ConnectorOptions,
) => Promise<ConnectorResult>;

/** Injected in tests, so verification can be driven without Shopify. */
export type Verifier = (
  start: string,
  end: string,
) => Promise<{ fetched: Reconciliation["fetched"]; stored: StoredDimensions }>;

export type SliceResult = {
  job: RebuildJob | null;
  /** What this slice did, in order. */
  processed: Array<{
    month: Month;
    status: "reconciled" | "written" | "disagreed" | "failed";
    attempt: number;
    rowsWritten: number;
    detail: string;
    /** False when a newer attempt had already taken the month back. */
    recorded: boolean;
    durationMs: number;
  }>;
  /** Months a later slice can still claim. */
  remaining: number;
  /** Why this slice stopped, which is what a caller needs to decide what next. */
  /**
   * Why this slice stopped, which is what a caller needs to decide what next.
   *
   *   budget            there is work and no time; call again at once
   *   nothing-ready     there is work but none of it is available yet — a month
   *                     is backed off after a failure, or another worker holds
   *                     it. Calling again at once would spin.
   *   nothing-claimable the queue is empty; the job has settled
   *   paused / no-job   nothing to do by somebody's choice
   */
  stopped: "budget" | "nothing-ready" | "nothing-claimable" | "no-job" | "paused";
  jobStatus: string | null;
  durationMs: number;
};

const real: ConnectorRunner = async (connector, start, end, options) => {
  if (!isConnector(connector)) throw new Error(`Unknown connector: ${connector}`);
  // Recorded in sync_runs exactly as a scheduled sync is, so a rebuild is
  // visible on the Data health screen rather than being invisible work that
  // happened to the database.
  return (await recordSync(`rebuild:${connector}`, async () => {
    const outcome = (await CONNECTORS[connector](start, end, options)) as ConnectorResult;
    return { result: outcome, rowsWritten: Number(outcome?.rowsWritten) || 0 };
  })) as ConnectorResult;
};

const realVerifier: Verifier = async (start, end) => {
  const [report, stored] = await Promise.all([
    reconcile(start, end),
    storedDimensions(start, end),
  ]);
  return { fetched: report.fetched, stored };
};

/**
 * Compares one month on all four tables.
 *
 * `commerce_daily` is measured against Shopify, which is the truth check. The
 * other three are measured against `commerce_daily`, which is a
 * self-consistency check — and because the ledger has just been pinned to
 * Shopify, agreement with the ledger pins them to Shopify too.
 *
 * Measuring geography against Shopify directly would need a second crawl per
 * table and would answer the same question four times.
 */
export function judge(
  fetched: Reconciliation["fetched"],
  stored: StoredDimensions,
): MonthOutcome {
  const ledger = stored.ledger;
  const agrees = (a: { orders: number; revenue: number }, b: { orders: number; revenue: number }) =>
    a.orders === b.orders && Math.abs(a.revenue - b.revenue) <= TOLERANCE;

  /*
   * The cohort, named once so it cannot drift.
   *
   * `countedOrders` and `countedRevenue` come from the reconciliation, which
   * builds them from Shopify's own orders filtered to the approved channels
   * and with cancellations excluded — the same cohort the stored ledger holds.
   * Comparing the stored counted total against Shopify's RAW total would
   * report every excluded channel and every cancellation as a discrepancy, and
   * comparing it against a figure that included refunds would report every
   * refund as one.
   */
  const shopify = { orders: fetched.countedOrders, revenue: fetched.countedRevenue };
  const commerceOk = agrees(ledger, shopify);
  const pincodeOk = agrees(stored.pincodeGeography, ledger);
  const cityOk = agrees(stored.cityGeography, ledger);
  const trafficOk = agrees(stored.traffic, ledger);

  const gap = (label: string, a: { orders: number; revenue: number }, b: { orders: number; revenue: number }) =>
    `${label} ${signed(a.orders - b.orders)}o / ${signed(round(a.revenue - b.revenue))}`;

  const detail = [
    commerceOk ? null : gap("ledger vs Shopify", ledger, shopify),
    pincodeOk ? null : gap("pincode vs ledger", stored.pincodeGeography, ledger),
    cityOk ? null : gap("city vs ledger", stored.cityGeography, ledger),
    trafficOk ? null : gap("traffic vs ledger", stored.traffic, ledger),
  ].filter(Boolean).join("; ");

  /*
   * What Shopify could not place or attribute, reported and NOT failed.
   *
   * An order with no shipping address is written to the ('', '') city bucket
   * rather than dropped, which is the reason equality against the ledger is
   * the right test at all — were such orders dropped, every month holding one
   * would disagree forever and the check would be measuring Shopify's address
   * data instead of the rebuild. So this is handled explicitly in both
   * senses: the orders are counted, and how many of them had nothing to place
   * is recorded where a person will see it.
   */
  const missing = [
    stored.unplaced.orders > 0
      ? `${stored.unplaced.orders} order(s) with no city`
      : null,
    stored.unattributed.orders > 0
      ? `${stored.unattributed.orders} with no attribution`
      : null,
  ].filter(Boolean).join(", ");

  return {
    rowsWritten: 0,
    verified: true,
    commerceOk, pincodeOk, cityOk, trafficOk,
    shopifyOrders: shopify.orders,
    shopifyRevenue: shopify.revenue,
    storedOrders: ledger.orders,
    storedRevenue: ledger.revenue,
    unplacedOrders: stored.unplaced.orders,
    unattributedOrders: stored.unattributed.orders,
    detail: [detail || "all four tables agree", missing].filter(Boolean).join("; "),
  };
}

const signed = (value: number) => (value >= 0 ? `+${value}` : String(value));
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Turns the queue's handle until the budget runs out.
 *
 * Every exit is ordinary and named in `stopped`, because a caller has to tell
 * "there is more to do, call me again" from "this job is finished" — and a
 * runner that signalled both the same way would either stop early or chain
 * forever.
 */
export async function runRebuildSlice(options: {
  budgetMs?: number;
  client?: SqlClient | null;
  runConnector?: ConnectorRunner;
  verify?: Verifier;
  now?: () => number;
} = {}): Promise<SliceResult> {
  const sql = options.client ?? getSql();
  const now = options.now ?? Date.now;
  const began = now();
  const budget = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const runConnector = options.runConnector ?? real;
  const verifier = options.verify ?? realVerifier;

  const processed: SliceResult["processed"] = [];
  const finish = async (stopped: SliceResult["stopped"], job: RebuildJob | null) => {
    let progress = job ? await rebuildProgress(job.id, sql) : null;
    /*
     * Settled on the way out, whatever the reason for stopping.
     *
     * This used to happen only when a claim came back empty, which left a
     * real hole: a slice that finished the LAST month and then stopped on its
     * budget never asked whether the job was over, so the job sat at
     * `running` with nothing left to do. Nothing was lost — but the screen
     * showed a live rebuild forever and `activeJob` kept returning it, so
     * every later tick and every cron firing picked up a finished job.
     */
    if (progress?.job && progress.remaining === 0
        && (progress.job.status === "queued" || progress.job.status === "running")) {
      await settleJob(progress.job.id, sql);
      progress = await rebuildProgress(progress.job.id, sql);
    }
    return {
      job,
      processed,
      remaining: progress?.remaining ?? 0,
      stopped,
      jobStatus: progress?.job?.status ?? null,
      durationMs: now() - began,
    };
  };

  const job = await activeJob(sql);
  if (!job) return finish("no-job", null);

  if (budget < MINIMUM_SLICE_MS) return finish("budget", job);

  // -1 means "not measured yet", rather than 0.
  //
  // This was `let lastMonthMs = 0` with `lastMonthMs || ASSUMED_MONTH_MS`
  // below, which is the falsy-zero mistake: a month that completed in under a
  // millisecond measured as 0, read as unmeasured, and reset the estimate to a
  // pessimistic forty seconds — so a slice with fifty-nine seconds left would
  // stop after one fast month. A test caught it only because a failing month
  // returns instantly.
  let lastMonthMs = -1;
  for (;;) {
    /*
     * Decided BEFORE claiming, so a month is never claimed and then abandoned.
     *
     * The first month of a slice is exempt, and that exemption is the one
     * deliberate risk in this design. A month is assumed to cost 40 seconds
     * and the budget is 45, so a caller with 20 seconds left would start
     * nothing at all, every time — which would mean the cron, the one driver
     * guaranteed to run, could never advance the job on its own and the whole
     * rebuild would depend on a best-effort continuation.
     *
     * So a slice with at least MINIMUM_SLICE_MS always attempts one month.
     * When it is killed part-way the queue absorbs it exactly as designed:
     * the lease expires, the month becomes claimable, and the attempt is
     * counted. The cost is bounded and visible; a rebuild that cannot make
     * progress unattended is neither.
     */
    const estimate = lastMonthMs >= 0 ? lastMonthMs : ASSUMED_MONTH_MS;
    const elapsed = now() - began;
    if (processed.length > 0 && elapsed + estimate > budget) {
      return finish("budget", job);
    }

    const claim = await claimNextMonth(job.id, sql);

    /*
     * A slice never touches the same month twice, whatever the queue says.
     *
     * The backoff above is what normally prevents it, and this is the belt to
     * its braces: any future change that releases a month without holding it
     * off would otherwise turn this loop into a spin against one month until
     * the function is killed — which is how an endless Shopify crawl gets
     * written by accident. Cheap, and it cannot be defeated by a clock.
     */
    if (claim && processed.some((entry) => entry.month === claim.month)) {
      await failMonth(claim, "claimed twice in one slice; released without a second attempt", sql,
        { countsAsAttempt: false });
      return finish("nothing-ready", job);
    }

    if (!claim) {
      // Three different situations, and a caller must not confuse them.
      const settled = await settleJob(job.id, sql);
      if (settled === "paused" || settled === "cancelled") return finish("paused", job);
      // Work remains but none of it is available: a month is serving its
      // backoff, or another worker holds one. Chaining here would spin — a
      // continuation per second against a month that is waiting on purpose.
      const progress = await rebuildProgress(job.id, sql);
      return finish(progress.remaining > 0 ? "nothing-ready" : "nothing-claimable", job);
    }

    const monthBegan = now();
    const result = await processMonth({
      claim, job, sql, runConnector, verifier,
    });
    lastMonthMs = now() - monthBegan;
    processed.push({ ...result, attempt: claim.attempt, durationMs: lastMonthMs });
  }
}

async function processMonth(context: {
  claim: Claim;
  job: RebuildJob;
  sql: SqlClient | null;
  runConnector: ConnectorRunner;
  verifier: Verifier;
}): Promise<Omit<SliceResult["processed"][number], "attempt" | "durationMs">> {
  const { claim, job, sql, runConnector, verifier } = context;
  const { start, end } = monthWindow(claim.month);

  let rowsWritten = 0;
  try {
    // The claim travels with the write, so every transaction re-asserts it and
    // a worker that lost the month cannot change a single reporting row.
    const outcome = await runConnector(job.connector, start, end, { fence: monthWriteFence(claim) });
    rowsWritten = Number(outcome?.rowsWritten) || 0;

    // Another writer holds the connector's own lease, so nothing was fetched.
    // Treated as a retryable failure rather than a zero-row success: recording
    // it as written would leave a month that was never fetched looking done.
    if (outcome?.skipped) {
      // No attempt spent: nothing was fetched, so nothing failed. Charging an
      // attempt here would let two workers colliding repeatedly condemn a
      // month that was never actually tried.
      const detail = "another sync held the connector's lease, so nothing was fetched " +
        "and no attempt was spent; the month is queued again";
      const { recorded } = await failMonth(claim, detail, sql, { countsAsAttempt: false });
      return { month: claim.month, status: "failed", rowsWritten: 0, recorded, detail };
    }

    // The source of truth did not answer. Other data may have been written,
    // and that is exactly why this must not count as a finished month.
    if (outcome?.officialFailed) {
      throw new Error(outcome.warnings?.join("; ") || "the designated source of truth did not answer");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    /*
     * The write was refused because this worker no longer owns the month.
     *
     * Handled apart from every other failure, because the ordinary path is
     * lease-guarded and this worker would fail that guard — it would record
     * nothing and the month would keep whatever the new owner says about it.
     * That is the wrong answer here: a month is written one date partition at
     * a time, so partitions committed before the fence fired are already
     * stored, and the month can no longer be said to hold one worker's
     * complete pass.
     *
     * So it goes back in the queue unconditionally, with its four verdicts
     * cleared, to be written again in full. Safe, because every historical
     * write replaces its range rather than adding to it; and necessary,
     * because the alternative is a month reported as reconciled over figures
     * nobody verified.
     */
    if (error instanceof WriteFenceLostError) {
      const requeued = await requeueMonth(
        claim.jobId, claim.month,
        `a write was refused part-way because this worker lost the lease; the month is queued ` +
        `again to be written in full rather than left half from each worker`,
        sql,
      );
      return {
        month: claim.month, status: "failed", rowsWritten, recorded: requeued,
        detail: "lost the lease mid-write; queued again to be rewritten in full",
      };
    }

    const { recorded, willRetry } = await failMonth(claim, message, sql);
    return {
      month: claim.month, status: "failed", rowsWritten: 0, recorded,
      detail: willRetry
        ? `attempt ${claim.attempt} of ${MAX_ATTEMPTS} failed: ${message}`
        : `failed after ${MAX_ATTEMPTS} attempts: ${message}`,
    };
  }

  // Verification is the job's setting, not the caller's, because the worker
  // that finishes a run may be a cron invocation hours after the browser that
  // started it — and a choice held in a browser would be gone.
  if (!job.verify || job.connector !== VERIFIABLE_CONNECTOR) {
    const detail = job.verify
      ? `${job.connector} has no Shopify order count to be reconciled against`
      : "written; verification was switched off for this job";
    const { recorded, status } = await finishMonth(claim, {
      rowsWritten,
      verified: false,
      commerceOk: null, pincodeOk: null, cityOk: null, trafficOk: null,
      shopifyOrders: null, shopifyRevenue: null, storedOrders: null, storedRevenue: null,
      unplacedOrders: null, unattributedOrders: null,
      detail,
    }, sql);
    return { month: claim.month, status, rowsWritten, recorded, detail };
  }

  try {
    const { fetched, stored } = await verifier(start, end);
    const outcome = judge(fetched, stored);
    const { recorded, status } = await finishMonth(claim, { ...outcome, rowsWritten }, sql);
    return { month: claim.month, status, rowsWritten, recorded, detail: outcome.detail };
  } catch (error) {
    // The write may well be fine and the check did not run. Calling that a
    // reconciliation failure would send somebody re-fetching a correct month,
    // and calling it reconciled would claim a verdict nobody reached — so it
    // lands as `written` with its cause stated, and `rows_written` keeps what
    // was actually written.
    const message = error instanceof Error ? error.message : String(error);
    const { recorded, status } = await finishMonth(claim, {
      rowsWritten,
      verified: false,
      commerceOk: null, pincodeOk: null, cityOk: null, trafficOk: null,
      shopifyOrders: null, shopifyRevenue: null, storedOrders: null, storedRevenue: null,
      unplacedOrders: null, unattributedOrders: null,
      detail: `written, but not verified: ${message}`,
    }, sql);
    return {
      month: claim.month, status, rowsWritten, recorded,
      detail: `written, but not verified: ${message}`,
    };
  }
}
