/**
 * The historical rebuild, as a queue rather than a loop.
 *
 * Re-fetching Shopify from November 2023 is about 36 months of work and a
 * serverless function is stopped at 60 seconds, so it cannot be one request.
 * It used to be a loop in the browser, which meant closing a laptop stopped
 * the rebuild — every month already written stayed, but nothing continued.
 *
 * The queue lives in the database, so the driver stops mattering. Three can
 * turn the handle and they are interchangeable:
 *
 *   the dashboard   fast, while somebody is watching
 *   the chain       each worker triggers the next after responding
 *   the cron        the guarantee, twice a day, if the chain is ever broken
 *
 * None of them is trusted. `after()` is a best effort by design — the platform
 * may drop work scheduled after a response — so the chain is an optimisation
 * and the cron is the recovery path. A month interrupted anywhere becomes
 * claimable again when its lease expires, with no intervention.
 *
 * ---------------------------------------------------------------------------
 * READ-ONLY, structurally
 *
 * This reads Shopify and writes only to AIRTH's own database. It calls
 * syncCommerce, which reaches Shopify through lib/http/client.ts, where
 * assertReadOnly refuses anything that is not a permitted read. Nothing here
 * can create, change, cancel or refund anything on Shopify, and that is a
 * property of the path rather than of this file's intentions.
 */

import { randomUUID } from "node:crypto";
import { getSql } from "@/lib/db/client";
import type { WriteFence } from "@/lib/db/upsert";
import type { SqlClient } from "@/lib/db/client";

/** 'YYYY-MM'. The unit of work, because that is what reconciles. */
export type Month = string;

export type MonthStatus =
  | "pending" | "running"
  /** Written, and all four tables agree with Shopify. */
  | "reconciled"
  /** Written, and NOT checked — either nothing to check against, or the check did not run. */
  | "written"
  /** Written, and something does not add up. Needs a person, not another attempt. */
  | "disagreed"
  /** Not written. */
  | "failed";

/** What a month that was written can settle as. `failed` is not among them. */
export type SettledStatus = Extract<MonthStatus, "reconciled" | "written" | "disagreed">;
export type JobStatus = "queued" | "running" | "paused" | "done" | "failed" | "cancelled";

/**
 * How many times a month may be attempted before it is left alone.
 *
 * Three covers a timeout, a throttle and a cold start. Beyond that the problem
 * is not transient and retrying it forever would spend Shopify's rate limit on
 * a month that is never going to land.
 */
export const MAX_ATTEMPTS = 3;

/**
 * How long a worker holds a month.
 *
 * Longer than one invocation can run, so a worker cannot lose its claim
 * mid-write and have a second worker start the same month; short enough that
 * an interrupted month is picked up on the next cron rather than the next day.
 */
export const LEASE_MINUTES = 5;

/**
 * How long a failed month waits before anybody may try it again.
 *
 * Without this the runner retried instantly, and the instant retry was worse
 * than it sounds: a month that fails in a tenth of a second — a bad credential,
 * a malformed query — burned all three of its attempts inside one invocation
 * and was condemned before the fault could possibly have cleared. A throttle
 * needs a pause, not three more requests in the same breath.
 *
 * Two minutes is longer than a throttle and shorter than a cron interval, so a
 * retry normally arrives with the next continuation rather than the next day.
 */
export const RETRY_BACKOFF_MINUTES = 2;

const need = (client: SqlClient | null): SqlClient => {
  if (!client) throw new Error("No database is configured, so the rebuild has nowhere to keep state.");
  return client;
};

/** Every month from `from` to `to` inclusive, as 'YYYY-MM'. */
export function monthsBetween(from: Month, to: Month): Month[] {
  const out: Month[] = [];
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  if (!fy || !fm || !ty || !tm) return out;
  let year = fy;
  let month = fm;
  // Bounded so a reversed or absurd range cannot spin: forty years of months.
  for (let guard = 0; guard < 480; guard += 1) {
    if (year > ty || (year === ty && month > tm)) break;
    out.push(`${year}-${String(month).padStart(2, "0")}`);
    if (++month > 12) { month = 1; year += 1; }
  }
  return out;
}

/** First and last day of a month, as the connectors want them. */
export function monthWindow(month: Month): { start: string; end: string } {
  const [year, index] = month.split("-").map(Number);
  const last = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, "0")}` };
}

export type RebuildJob = {
  id: string;
  status: JobStatus;
  fromMonth: Month;
  toMonth: Month;
  connector: string;
  verify: boolean;
  note: string;
};

/**
 * Creates a job and its month rows, or returns the one already running.
 *
 * One active job at a time, enforced by looking before inserting: two
 * overlapping rebuilds would both claim months and write the same ranges, and
 * while the writes are idempotent the Shopify quota spent would not be.
 */
export async function startRebuild(options: {
  from: Month;
  to: Month;
  connector?: string;
  verify?: boolean;
  note?: string;
  client?: SqlClient | null;
}): Promise<{ job: RebuildJob; months: number; alreadyRunning: boolean }> {
  const sql = need(options.client ?? getSql());
  const months = monthsBetween(options.from, options.to);
  if (!months.length) throw new Error(`${options.from}..${options.to} covers no months.`);

  const active = await sql`
    SELECT id, status, from_month, to_month, connector, verify, note
    FROM rebuild_jobs WHERE status IN ('queued', 'running', 'paused')
    ORDER BY created_at DESC LIMIT 1
  `;
  if (active.length) {
    return { job: toJob(active[0]), months: 0, alreadyRunning: true };
  }

  const id = randomUUID();
  await sql`
    INSERT INTO rebuild_jobs (id, status, from_month, to_month, connector, verify, note)
    VALUES (${id}, 'queued', ${options.from}, ${options.to},
            ${options.connector ?? "commerce"}, ${options.verify ?? true}, ${options.note ?? ""})
  `;
  // One statement rather than one per month: 36 round trips to insert 36 rows
  // is 36 chances for the request to be cut off half-queued.
  await sql`
    INSERT INTO rebuild_months (job_id, month)
    SELECT ${id}, unnest(${months}::text[])
    ON CONFLICT (job_id, month) DO NOTHING
  `;

  const created = await sql`
    SELECT id, status, from_month, to_month, connector, verify, note
    FROM rebuild_jobs WHERE id = ${id}
  `;
  return { job: toJob(created[0]), months: months.length, alreadyRunning: false };
}

function toJob(row: Record<string, unknown>): RebuildJob {
  return {
    id: String(row.id),
    status: String(row.status) as JobStatus,
    fromMonth: String(row.from_month),
    toMonth: String(row.to_month),
    connector: String(row.connector),
    verify: row.verify === true,
    note: String(row.note ?? ""),
  };
}

/** The job a worker should be turning the handle on, if any. */
export async function activeJob(client: SqlClient | null = getSql()): Promise<RebuildJob | null> {
  const sql = need(client);
  const rows = await sql`
    SELECT id, status, from_month, to_month, connector, verify, note
    FROM rebuild_jobs WHERE status IN ('queued', 'running')
    ORDER BY created_at DESC LIMIT 1
  `;
  return rows.length ? toJob(rows[0]) : null;
}

export type Claim = { jobId: string; month: Month; attempt: number; token: string };

/**
 * The claim, as one statement, exported so nothing has to keep a copy of it.
 *
 * It used to be a tagged template inside `claimNextMonth`, and the
 * real-concurrency harness kept its own transcription to execute against two
 * live connections. That copy drifted the moment this statement gained a
 * comment, and the drift check meant to catch it could never have passed in
 * the first place: it normalised `${...}` to `$` on this side while the copy
 * used `$1`, so the two texts were compared in different dialects.
 *
 * The lesson is the one this codebase keeps relearning — a second definition
 * of the same thing is a defect waiting for someone to change one of them. So
 * there is one statement, with positional parameters, and the harness executes
 * THIS rather than something that looks like it.
 *
 *   $1 job id   $2 max attempts   $3 lease minutes   $4 the new lease token
 *
 * It must remain a SINGLE statement. The whole concurrency story is that the
 * row is selected and updated in one go: a SELECT followed by an UPDATE would
 * let two workers read the same month in the gap between them, which is the
 * duplicate processing this exists to prevent. A test asserts it carries no
 * statement separator.
 */
export const CLAIM_SQL = `
    WITH next AS (
      SELECT job_id, month
      FROM rebuild_months
      WHERE job_id = $1
        AND attempts < $2
        -- lease_until means "not before this time" in both states: a worker's
        -- hold on a running month, and a failed month's backoff. One column,
        -- because they are the same question -- is this month available yet.
        AND (lease_until IS NULL OR lease_until < now())
        AND status IN ('pending', 'running')
      ORDER BY month
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE rebuild_months m
       SET status = 'running',
           attempts = m.attempts + 1,
           lease_until = now() + ($3::int * interval '1 minute'),
           lease_token = $4,
           started_at = COALESCE(m.started_at, now()),
           finished_at = NULL
      FROM next
     WHERE m.job_id = next.job_id AND m.month = next.month
    RETURNING m.month, m.attempts`;

/**
 * Claims the next month that needs work, atomically.
 *
 * The whole concurrency story is in this one statement. `FOR UPDATE SKIP
 * LOCKED` means two workers arriving together take different rows rather than
 * both taking the first — without it the CTE would select the same month twice
 * and two workers would crawl the same month, which is the duplicate
 * processing this has to prevent.
 *
 * A month whose lease has expired is claimable again, which is how an
 * interrupted worker recovers: nothing has to notice it died.
 *
 * Returns null when the job is paused, finished, or has nothing claimable —
 * all three are ordinary, so none of them throws.
 */
export async function claimNextMonth(
  jobId: string,
  client: SqlClient | null = getSql(),
): Promise<Claim | null> {
  const sql = need(client);
  const token = randomUUID();

  // Paused and cancelled jobs hand out no work. Checked in the same breath as
  // the claim so a pause takes effect on the very next claim.
  const live = await sql`
    SELECT status FROM rebuild_jobs WHERE id = ${jobId} AND status IN ('queued', 'running')
  `;
  if (!live.length) return null;

  const rows = await sql.query(CLAIM_SQL, [jobId, MAX_ATTEMPTS, LEASE_MINUTES, token]);
  if (!rows.length) return null;

  await sql`
    UPDATE rebuild_jobs SET status = 'running', updated_at = now()
    WHERE id = ${jobId} AND status = 'queued'
  `;
  return {
    jobId,
    month: String(rows[0].month),
    attempt: Number(rows[0].attempts),
    token,
  };
}

export type MonthOutcome = {
  rowsWritten: number;
  /**
   * Whether verification actually ran to a verdict.
   *
   * Explicit rather than inferred from the four booleans below, and that is
   * the whole point of it. Inferring "nothing was checked, so there is nothing
   * wrong" is how a month whose check errored would be marked reconciled —
   * the exact false pass this table exists to prevent. A caller that did not
   * verify says so.
   */
  verified: boolean;
  /** Null where the dimension was not checked. */
  commerceOk: boolean | null;
  pincodeOk: boolean | null;
  cityOk: boolean | null;
  trafficOk: boolean | null;
  shopifyOrders: number | null;
  shopifyRevenue: number | null;
  storedOrders: number | null;
  storedRevenue: number | null;
  /**
   * Counted orders Shopify could not place or attribute.
   *
   * Recorded, never a reason to fail a month: an order with no shipping
   * address is Shopify's data, not a defect in the rebuild. Null when the
   * month was not verified, so "none" and "not looked at" stay distinct.
   */
  unplacedOrders: number | null;
  unattributedOrders: number | null;
  detail: string;
};

/**
 * Records what happened to a claimed month.
 *
 * Guarded on the lease token: a worker whose lease expired while it was
 * working has already had the month taken from it, and letting its late
 * answer land would overwrite the newer attempt's. Returns false in that case
 * rather than throwing, because losing a race is not an error.
 *
 * A month counts as reconciled only when every checked dimension agrees.
 * `commerce_daily` matching Shopify while geography disagrees is precisely the
 * state the current historical discrepancy is in, and calling that reconciled
 * would rebuild the problem.
 */
export async function finishMonth(
  claim: Claim,
  outcome: MonthOutcome,
  client: SqlClient | null = getSql(),
): Promise<{ recorded: boolean; status: SettledStatus }> {
  const sql = need(client);
  const checked = [outcome.commerceOk, outcome.pincodeOk, outcome.cityOk, outcome.trafficOk]
    .filter((value): value is boolean => value !== null);
  // Unverified is its own state. A month claiming to have been verified while
  // producing no verdict is a contradiction, so it is treated as unverified
  // rather than trusted.
  const status: SettledStatus = !outcome.verified || checked.length === 0
    ? "written"
    : checked.every(Boolean) ? "reconciled" : "disagreed";

  const rows = await sql`
    UPDATE rebuild_months
       SET status = ${status},
           rows_written = ${outcome.rowsWritten},
           commerce_ok = ${outcome.commerceOk},
           pincode_ok = ${outcome.pincodeOk},
           city_ok = ${outcome.cityOk},
           traffic_ok = ${outcome.trafficOk},
           shopify_orders = ${outcome.shopifyOrders},
           shopify_revenue = ${outcome.shopifyRevenue},
           stored_orders = ${outcome.storedOrders},
           stored_revenue = ${outcome.storedRevenue},
           unplaced_orders = ${outcome.unplacedOrders},
           unattributed_orders = ${outcome.unattributedOrders},
           detail = ${outcome.detail},
           lease_until = NULL,
           lease_token = NULL,
           finished_at = now()
     WHERE job_id = ${claim.jobId} AND month = ${claim.month} AND lease_token = ${claim.token}
    RETURNING month
  `;
  return { recorded: rows.length > 0, status };
}

/**
 * Records a failed attempt, returning the month for retry or giving up on it.
 *
 * Also lease-guarded: the same race applies. A month that has used its
 * attempts is marked failed rather than left pending, so the job can finish
 * instead of a worker picking the same hopeless month up forever.
 *
 * `countsAsAttempt: false` gives the month back without spending one. It is
 * for the case where nothing was tried: the connector's own lease was held by
 * another writer, so no fetch happened and no failure occurred. Counting that
 * would let two workers colliding three times mark a perfectly good month
 * permanently failed — a self-inflicted dead end, and the sort that appears
 * only under concurrency, which is where it is hardest to diagnose.
 */
export async function failMonth(
  claim: Claim,
  detail: string,
  client: SqlClient | null = getSql(),
  options: { countsAsAttempt?: boolean } = {},
): Promise<{ recorded: boolean; willRetry: boolean }> {
  const sql = need(client);
  const counts = options.countsAsAttempt !== false;
  const willRetry = !counts || claim.attempt < MAX_ATTEMPTS;
  const rows = await sql`
    UPDATE rebuild_months
       SET status = ${willRetry ? "pending" : "failed"},
           attempts = ${counts ? 0 : -1} + attempts,
           detail = ${detail.slice(0, 2000)},
           -- Held off rather than released, so the next worker does not retry
           -- a month that failed a moment ago.
           --
           -- This applies to a collision too, even though a collision costs no
           -- attempt. Releasing it at once looked harmless and was a spin: the
           -- month became claimable again immediately, the attempt counter
           -- never moved, and a slice with time left claimed the same month
           -- forever. A backoff is also simply correct here — the other writer
           -- holds its own lease for minutes, so trying again at once could
           -- not succeed.
           lease_until = CASE
             WHEN NOT ${willRetry} THEN NULL
             ELSE now() + (${RETRY_BACKOFF_MINUTES}::int * interval '1 minute')
           END,
           lease_token = NULL,
           finished_at = CASE WHEN ${willRetry} THEN NULL ELSE now() END
     WHERE job_id = ${claim.jobId} AND month = ${claim.month} AND lease_token = ${claim.token}
    RETURNING month, attempts
  `;
  return { recorded: rows.length > 0, willRetry };
}

export type RebuildProgress = {
  job: RebuildJob | null;
  counts: Record<MonthStatus, number>;
  total: number;
  remaining: number;
  months: Array<{
    month: Month;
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
    /**
     * When the worker claimed the month and when it settled it, server-side.
     *
     * Written since the table existed and not returned until now, which made a
     * during-rebuild measurement impossible to PROVE: the only end time
     * available was the caller's own clock plus the slice's reported duration,
     * which assumes the slice began the instant the request left and ignores
     * latency and cold start. That is an estimate, and an estimate cannot
     * establish that a benchmark ran while the worker was working.
     *
     * Exposed so overlap can be computed on one clock — the server's — against
     * the `generatedAt` the metrics routes already return.
     */
    startedAt: string | null;
    finishedAt: string | null;
    detail: string;
  }>;
};

/** Everything the Maintenance screen needs, in one query. */
export async function rebuildProgress(
  jobId?: string,
  client: SqlClient | null = getSql(),
): Promise<RebuildProgress> {
  const sql = need(client);
  const jobRows = jobId
    ? await sql`SELECT id, status, from_month, to_month, connector, verify, note
                FROM rebuild_jobs WHERE id = ${jobId}`
    : await sql`SELECT id, status, from_month, to_month, connector, verify, note
                FROM rebuild_jobs ORDER BY created_at DESC LIMIT 1`;
  if (!jobRows.length) {
    return {
      job: null,
      counts: { pending: 0, running: 0, reconciled: 0, written: 0, disagreed: 0, failed: 0 },
      total: 0, remaining: 0, months: [],
    };
  }
  const job = toJob(jobRows[0]);
  const rows = await sql`
    SELECT month, status, attempts, rows_written, commerce_ok, pincode_ok, city_ok, traffic_ok,
           shopify_orders, stored_orders, unplaced_orders, unattributed_orders, detail,
           -- Explicit UTC with a Z, not OF: Postgres renders OF as "+00",
           -- which is not valid ISO 8601 and which Date.parse rejects — so the
           -- overlap arithmetic would have been NaN rather than wrong, and a
           -- NaN comparison is silently false. A test caught it.
           to_char(started_at  AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
           to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS finished_at
    FROM rebuild_months WHERE job_id = ${job.id} ORDER BY month
  `;

  const counts: Record<MonthStatus, number> =
    { pending: 0, running: 0, reconciled: 0, written: 0, disagreed: 0, failed: 0 };
  const months = rows.map((row) => {
    const status = String(row.status) as MonthStatus;
    if (status in counts) counts[status] += 1;
    return {
      month: String(row.month),
      status,
      attempts: Number(row.attempts ?? 0),
      rowsWritten: Number(row.rows_written ?? 0),
      commerceOk: row.commerce_ok === null ? null : row.commerce_ok === true,
      pincodeOk: row.pincode_ok === null ? null : row.pincode_ok === true,
      cityOk: row.city_ok === null ? null : row.city_ok === true,
      trafficOk: row.traffic_ok === null ? null : row.traffic_ok === true,
      shopifyOrders: row.shopify_orders === null ? null : Number(row.shopify_orders),
      storedOrders: row.stored_orders === null ? null : Number(row.stored_orders),
      unplacedOrders: row.unplaced_orders === null ? null : Number(row.unplaced_orders),
      unattributedOrders: row.unattributed_orders === null ? null : Number(row.unattributed_orders),
      startedAt: row.started_at === null ? null : String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
      detail: String(row.detail ?? ""),
    };
  });

  return {
    job,
    counts,
    total: months.length,
    // What a worker could still pick up. `disagreed` is not remaining: it was
    // written, and it needs a person rather than another attempt.
    remaining: counts.pending + counts.running,
    months,
  };
}

/**
 * Finishes the job when nothing is claimable, so it stops handing out work.
 *
 * `failed` only when no month landed at all — a run where thirty-five months
 * were written and one was not is a run with a problem in it, not a failed
 * run, and calling it failed would send somebody re-doing the thirty-five. A
 * month that was written but disagrees still landed: its rows are there, and
 * the disagreement is reported per month rather than by failing the job.
 */
export async function settleJob(
  jobId: string,
  client: SqlClient | null = getSql(),
): Promise<JobStatus | null> {
  const sql = need(client);
  const progress = await rebuildProgress(jobId, sql);
  if (!progress.job) return null;
  if (progress.job.status === "paused" || progress.job.status === "cancelled") return progress.job.status;
  if (progress.remaining > 0) return progress.job.status;

  const landed = progress.counts.reconciled + progress.counts.written + progress.counts.disagreed;
  const status: JobStatus = landed === 0 && progress.total > 0 ? "failed" : "done";
  await sql`UPDATE rebuild_jobs SET status = ${status}, updated_at = now() WHERE id = ${jobId}`;
  return status;
}

/** Pause, resume or cancel. Takes effect on the next claim, not mid-month. */
export async function setJobStatus(
  jobId: string,
  status: Extract<JobStatus, "paused" | "queued" | "cancelled">,
  client: SqlClient | null = getSql(),
): Promise<boolean> {
  const sql = need(client);
  const rows = await sql`
    UPDATE rebuild_jobs SET status = ${status}, updated_at = now()
    WHERE id = ${jobId} AND status NOT IN ('done', 'cancelled')
    RETURNING id
  `;
  return rows.length > 0;
}

/**
 * Puts failed months back in the queue, with their attempts cleared.
 *
 * Needed because `MAX_ATTEMPTS` is a dead end by design, and a dead end that
 * only an operator can reopen is safer than one nothing can. Three attempts is
 * the right number for a transient fault; it is the wrong number for a month
 * that failed three times because Shopify was down for an hour, and leaving
 * those months unreachable would mean starting a whole job again to get them.
 *
 * Only `failed` months. A `disagreed` month was written and re-fetching it
 * would very likely write the same figures and report the same disagreement,
 * so it needs reading rather than retrying.
 */
export async function retryFailedMonths(
  jobId: string,
  client: SqlClient | null = getSql(),
): Promise<number> {
  const sql = need(client);
  const rows = await sql`
    UPDATE rebuild_months
       SET status = 'pending', attempts = 0, lease_until = NULL, lease_token = NULL,
           finished_at = NULL, detail = ''
     WHERE job_id = ${jobId} AND status = 'failed'
    RETURNING month
  `;
  // A job that had settled as done or failed has work again, so it must go
  // back to handing it out — otherwise the months would sit pending forever.
  if (rows.length) {
    await sql`
      UPDATE rebuild_jobs SET status = 'queued', updated_at = now()
      WHERE id = ${jobId} AND status IN ('done', 'failed')
    `;
  }
  return rows.length;
}

/**
 * The precondition every reporting-row write of a claimed month must satisfy.
 *
 * Fencing `rebuild_months` alone was not enough, and the gap is worth stating
 * exactly. `finishMonth` and `failMonth` are guarded on the lease token, so a
 * worker that lost its claim cannot record a verdict. Nothing guarded the
 * rows: that worker could still reach `commerce_daily` and the three tables
 * beside it and overwrite data a newer worker had already written AND
 * verified. The month would then read `reconciled` against figures that are
 * not the figures stored — a false pass with no trace of itself anywhere.
 *
 * So the claim is re-asserted inside each write transaction:
 *
 *   FOR UPDATE   locks this claim row for the life of the transaction, so a
 *                competing `claimNextMonth` — which skips locked rows — cannot
 *                take the month out from under a write in progress.
 *   1 / count    raises when the row is gone, which rolls the transaction back
 *                with nothing written.
 *
 * The division is over a subquery rather than a literal `1/0` on purpose:
 * Postgres may fold constant subexpressions at plan time, and a literal would
 * then raise on every call, including the ones that should succeed.
 */
const OWNED_SQL =
  `SELECT 1 FROM rebuild_months
    WHERE job_id = $1 AND month = $2 AND lease_token = $3 AND lease_until > now()`;

/** The fence statement itself, exported so a harness need not transcribe it. */
export const FENCE_SQL =
  `WITH owned AS (${OWNED_SQL} FOR UPDATE) SELECT 1 / (SELECT count(*)::int FROM owned)`;

/** Whether the fence holds, as a plain question. */
export const FENCE_CHECK_SQL = `SELECT EXISTS (${OWNED_SQL}) AS held`;

export function monthWriteFence(claim: Claim): WriteFence {
  const values = [claim.jobId, claim.month, claim.token];
  return {
    text: FENCE_SQL,
    values,
    check: { text: FENCE_CHECK_SQL, values },
    what: `the lease on ${claim.month} is no longer held by this worker`,
  };
}

/**
 * Puts a month back in the queue unconditionally, because its data is in doubt.
 *
 * Deliberately NOT lease-guarded, which is the opposite of every other write
 * here, so the reason matters. This is called when a write was refused
 * part-way: the fence stops a stale worker at its next transaction, but a
 * month is written one date partition at a time, so partitions committed
 * before the fence fired are already there. Whoever owns the month now may
 * have written the rest.
 *
 * The honest response is not to decide whose rows won. It is to say the month
 * has not been shown to be right and must be written again in full — which is
 * safe, because every historical write replaces its range rather than adding
 * to it. A guarded version of this could not run at all, since the caller is
 * by definition the worker that no longer owns the row.
 */
export async function requeueMonth(
  jobId: string,
  month: Month,
  reason: string,
  client: SqlClient | null = getSql(),
): Promise<boolean> {
  const sql = need(client);
  const rows = await sql`
    UPDATE rebuild_months
       SET status = 'pending',
           lease_until = now() + (${RETRY_BACKOFF_MINUTES}::int * interval '1 minute'),
           lease_token = NULL,
           finished_at = NULL,
           commerce_ok = NULL, pincode_ok = NULL, city_ok = NULL, traffic_ok = NULL,
           detail = ${reason.slice(0, 2000)}
     WHERE job_id = ${jobId} AND month = ${month}
    RETURNING month
  `;
  if (rows.length) {
    await sql`
      UPDATE rebuild_jobs SET status = 'queued', updated_at = now()
      WHERE id = ${jobId} AND status IN ('done', 'failed')
    `;
  }
  return rows.length > 0;
}
