/**
 * The rebuild, driven for real.
 *
 * Every other test of the Maintenance rebuild asserted against source text,
 * and that was stated at the time as weaker than driving it — then proved
 * weaker three times, when a matched string stayed intact while the code it
 * described had been disabled. So this file runs the thing.
 *
 * Real Postgres (PGlite, in memory, Postgres 18 compiled to WASM), loaded with
 * the project's own schema.sql — so the tables, the CHECK constraints and the
 * `_counted` views under test are the ones production gets, not a hand-written
 * approximation. No network: the connector and the verifier are injected, which
 * is why `runRebuildSlice` takes them.
 *
 * What is actually being asked here is not "does it write rows". It is: what
 * does this job runner do when it is interrupted, when two workers arrive at
 * once, when Shopify refuses, when a lease expires under a worker that is
 * still going, and when the continuation never fires. Those are the states a
 * rebuild spends its failures in, and none of them is reachable from a text
 * scan.
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { SqlClient } from "@/lib/db/client";
import {
  startRebuild, claimNextMonth, finishMonth, failMonth, settleJob, setJobStatus,
  rebuildProgress, retryFailedMonths, monthsBetween, monthWindow, activeJob,
  MAX_ATTEMPTS, LEASE_MINUTES,
} from "@/lib/sync/rebuild";
import type { Claim } from "@/lib/sync/rebuild";
import { runRebuildSlice, judge, MINIMUM_SLICE_MS } from "@/lib/sync/rebuild-worker";
import type { ConnectorRunner, Verifier } from "@/lib/sync/rebuild-worker";
import { storedDimensions } from "@/lib/insights/reconcile";

const ZONE = process.env.TZ ?? "(unset)";

type Instance = {
  exec(statement: string): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

let instance: Instance | null = null;
let unavailable = "";

/**
 * The slice of Neon's driver this code uses, backed by PGlite.
 *
 * Neon's tagged template resolves to the ROWS, not to a result object. Getting
 * that wrong in an earlier fake made a count read as undefined and silently
 * disabled the guard under test, so it is spelled out rather than assumed.
 */
function adapt(db: Instance): SqlClient {
  const tagged = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    const text = strings.reduce(
      (acc, part, index) => acc + part + (index < params.length ? `$${index + 1}` : ""),
      "",
    );
    return (await db.query(text, params)).rows;
  };
  return Object.assign(tagged, {
    query: async (text: string, params?: unknown[]) => (await db.query(text, params ?? [])).rows,
  }) as unknown as SqlClient;
}

/**
 * A SEPARATE client over the same database, for every slice.
 *
 * This is how browser independence is actually tested rather than asserted. A
 * new serverless invocation shares nothing with the last one but the database:
 * no cursor, no counter, no cached job. Handing each slice its own client means
 * a runner that kept state in a module variable would pass the first slice and
 * fail the second, which is exactly the failure a long-lived test harness hides.
 */
const worker = (): SqlClient => adapt(instance!);

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const schema = (await readFile(new URL("../lib/db/schema.sql", import.meta.url), "utf8"))
      .split(/;\s*$/m).map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));
    const db = (await new PGlite()) as unknown as Instance;
    for (const statement of schema) await db.exec(statement);
    instance = db;
  } catch (error) {
    unavailable = error instanceof Error ? error.message : String(error);
  }
});

/** Clears the rebuild tables so each test starts from a known state. */
async function reset(): Promise<SqlClient> {
  const sql = worker();
  await instance!.exec("DELETE FROM rebuild_months; DELETE FROM rebuild_jobs;");
  return sql;
}

/** A connector that always succeeds, recording the windows it was asked for. */
function recordingConnector(): Recording {
  const calls: Array<{ connector: string; start: string; end: string }> = [];
  const run = (async (connector: string, start: string, end: string) => {
    calls.push({ connector, start, end });
    return { rowsWritten: 100 };
  }) as Recording;
  run.calls = calls;
  return run;
}

/** A verifier whose verdict is whatever the test says it is. */
function fixedVerifier(options: {
  shopifyOrders?: number; shopifyRevenue?: number;
  ledger?: { orders: number; revenue: number };
  city?: { orders: number; revenue: number };
  pincode?: { orders: number; revenue: number };
  traffic?: { orders: number; revenue: number };
  throws?: string;
} = {}): Verifier {
  return async (start, end) => {
    if (options.throws) throw new Error(options.throws);
    const ledger = options.ledger ?? { orders: 10, revenue: 1000 };
    return {
      fetched: {
        orders: 10, countedOrders: options.shopifyOrders ?? ledger.orders,
        revenue: 1000, countedRevenue: options.shopifyRevenue ?? ledger.revenue,
      },
      stored: {
        range: { start, end },
        ledger,
        pincodeGeography: options.pincode ?? ledger,
        cityGeography: options.city ?? ledger,
        traffic: options.traffic ?? ledger,
      },
    };
  };
}

const skipIfUnavailable = (t: { skip(reason: string): void }) =>
  unavailable ? (t.skip(`PGlite unavailable: ${unavailable}`), true) : false;

// ===========================================================================
// The plan
// ===========================================================================

test(`[${ZONE}] a range becomes one row per month, inclusive at both ends`, () => {
  assert.deepEqual(monthsBetween("2023-11", "2024-02"), ["2023-11", "2023-12", "2024-01", "2024-02"]);
  assert.deepEqual(monthsBetween("2024-03", "2024-03"), ["2024-03"]);
  // A reversed range is empty rather than infinite. The loop is bounded too,
  // because an unbounded month walk is a hang rather than an error.
  assert.deepEqual(monthsBetween("2024-05", "2024-01"), []);
  // Bounded: forty years of months, so a typo in a year cannot turn this into
  // a hang rather than an error.
  assert.equal(monthsBetween("2023-11", "2063-11").length, 480);
});

test(`[${ZONE}] a month's window is its real first and last day`, () => {
  assert.deepEqual(monthWindow("2024-02"), { start: "2024-02-01", end: "2024-02-29" }, "a leap February");
  assert.deepEqual(monthWindow("2023-02"), { start: "2023-02-01", end: "2023-02-28" });
  assert.deepEqual(monthWindow("2024-12"), { start: "2024-12-01", end: "2024-12-31" });
  assert.deepEqual(monthWindow("2024-04"), { start: "2024-04-01", end: "2024-04-30" });
});

test(`[${ZONE}] starting a job queues every month once`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job, months, alreadyRunning } = await startRebuild({
    from: "2023-11", to: "2024-01", client: sql,
  });
  assert.equal(alreadyRunning, false);
  assert.equal(months, 3);
  assert.equal(job.status, "queued");
  assert.equal(job.verify, true, "verification must default to on");

  const progress = await rebuildProgress(job.id, sql);
  assert.deepEqual(progress.months.map((m) => m.month), ["2023-11", "2023-12", "2024-01"]);
  assert.equal(progress.counts.pending, 3);
  assert.equal(progress.remaining, 3);
});

test(`[${ZONE}] a second job is refused while one is live`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const first = await startRebuild({ from: "2023-11", to: "2023-12", client: sql });
  const second = await startRebuild({ from: "2024-01", to: "2024-02", client: sql });
  assert.equal(second.alreadyRunning, true);
  assert.equal(second.job.id, first.job.id, "the caller is told which job is in the way");
  assert.equal(second.months, 0, "and nothing is queued");

  // Cancelled, the way is clear again.
  await setJobStatus(first.job.id, "cancelled", sql);
  const third = await startRebuild({ from: "2024-01", to: "2024-02", client: sql });
  assert.equal(third.alreadyRunning, false);
});

// ===========================================================================
// Claiming: the whole concurrency story
// ===========================================================================

test(`[${ZONE}] two workers arriving together never take the same month`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2024-02", client: sql });

  // Four claims started together. If the claim were a SELECT followed by an
  // UPDATE, the await between them would let every one of these read the same
  // first row — which is the duplicate processing this has to prevent, and the
  // reason it is a single statement.
  const claims = await Promise.all([
    claimNextMonth(job.id, worker()),
    claimNextMonth(job.id, worker()),
    claimNextMonth(job.id, worker()),
    claimNextMonth(job.id, worker()),
  ]);
  const months = claims.map((c) => c?.month).filter(Boolean);
  assert.equal(months.length, 4, "all four should get work");
  assert.equal(new Set(months).size, 4, `each worker must get a different month, got ${months.join(", ")}`);

  // And every claim carries its own token, which is what makes the fencing
  // check below possible at all.
  const tokens = claims.map((c) => c?.token);
  assert.equal(new Set(tokens).size, 4, "a shared token would make the lease unenforceable");
});

test(`[${ZONE}] the claim's lock behaviour, and the limit of what this can prove`, async () => {
  /*
   * Stated plainly rather than implied, because the test above is weaker than
   * it looks in one specific way.
   *
   * PGlite is a single connection and runs statements one at a time. That is
   * enough to prove the claim is ATOMIC — splitting it into a SELECT and an
   * UPDATE makes the four-worker test above fail, which was verified by doing
   * it — but it cannot reproduce row-lock CONTENTION, because there are never
   * two transactions holding locks at once.
   *
   * So `FOR UPDATE SKIP LOCKED` is not exercised here. Removing it leaves
   * every test in this file passing. What it does in real Postgres is make a
   * second worker take the NEXT month instead of blocking on the first
   * worker's row and then finding the predicate no longer matches — a
   * throughput property, not a correctness one: without it a concurrent worker
   * does nothing rather than doing the same month twice.
   *
   * Proving it would need two real connections. The only real Postgres this
   * project has is production, and a lock-contention experiment does not
   * belong there — so its presence is pinned and the gap is written down
   * instead of being left for somebody to assume away.
   */
  const source = readFileSync(new URL("../lib/sync/rebuild.ts", import.meta.url), "utf8");
  const from = source.indexOf("export async function claimNextMonth");
  const to = source.indexOf("\nexport ", from + 1);
  const claim = source.slice(from, to === -1 ? undefined : to);

  // The one template literal that holds the claim, taken by its delimiters so
  // this is about ONE statement rather than about the function's whole text.
  const open = claim.lastIndexOf("`", claim.indexOf("WITH next AS"));
  const close = claim.indexOf("`", claim.indexOf("WITH next AS"));
  const statement = claim.slice(open + 1, close);

  assert.match(statement, /FOR UPDATE SKIP LOCKED/, "the claim must take the lock it needs");
  assert.match(statement, /UPDATE rebuild_months m/,
    "the UPDATE must be in the SAME statement as the row selection — a read followed by a " +
    "separate write is what lets two workers take the same month");
  assert.match(statement, /RETURNING m\.month/, "and report what it took");
});

test(`[${ZONE}] a claimed month is not handed out again while its lease holds`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const first = await claimNextMonth(job.id, sql);
  assert.equal(first?.month, "2023-11");
  assert.equal(await claimNextMonth(job.id, sql), null, "the only month is held, so there is nothing to claim");
});

test(`[${ZONE}] an interrupted month becomes claimable when its lease expires`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const first = await claimNextMonth(job.id, sql);
  assert.ok(first);

  // The worker is gone — killed at the function limit, mid-write. Nothing
  // noticed, because nothing can: there is no callback from a dead invocation.
  // Expiring the lease is the whole recovery mechanism.
  await sql`UPDATE rebuild_months SET lease_until = now() - interval '1 minute' WHERE job_id = ${job.id}`;

  const second = await claimNextMonth(job.id, sql);
  assert.equal(second?.month, "2023-11", "the month must come back on its own");
  assert.equal(second?.attempt, 2, "and the attempt must be counted");
  assert.notEqual(second?.token, first!.token, "with a new token, so the old worker is fenced out");
});

test(`[${ZONE}] a worker that lost its lease cannot record a late answer`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const stale = (await claimNextMonth(job.id, sql))!;
  await sql`UPDATE rebuild_months SET lease_until = now() - interval '1 minute' WHERE job_id = ${job.id}`;
  const fresh = (await claimNextMonth(job.id, sql))!;

  // The newer attempt finishes first and reconciles.
  const good = await finishMonth(fresh, {
    rowsWritten: 500, verified: true,
    commerceOk: true, pincodeOk: true, cityOk: true, trafficOk: true,
    shopifyOrders: 10, shopifyRevenue: 1000, storedOrders: 10, storedRevenue: 1000,
    detail: "all four tables agree",
  }, sql);
  assert.equal(good.recorded, true);
  assert.equal(good.status, "reconciled");

  // Then the one that was fenced out comes back with a different answer.
  const late = await finishMonth(stale, {
    rowsWritten: 1, verified: true,
    commerceOk: false, pincodeOk: false, cityOk: false, trafficOk: false,
    shopifyOrders: 0, shopifyRevenue: 0, storedOrders: 0, storedRevenue: 0,
    detail: "stale worker's verdict",
  }, sql);
  assert.equal(late.recorded, false, "a fenced worker must not be able to write");

  const progress = await rebuildProgress(job.id, sql);
  assert.equal(progress.months[0].status, "reconciled", "the newer attempt's verdict must stand");
  assert.equal(progress.months[0].rowsWritten, 500);

  // The same fencing must hold for the failure path, or a dead worker could
  // mark a month failed that a live one has already finished.
  const lateFailure = await failMonth(stale, "stale worker's failure", sql);
  assert.equal(lateFailure.recorded, false);
  assert.equal((await rebuildProgress(job.id, sql)).months[0].status, "reconciled");
});

test(`[${ZONE}] the lease outlives one invocation`, () => {
  // Shorter than a function's 60 seconds and a month would be claimable while
  // its own worker was still writing it, which is the one thing the lease
  // exists to prevent.
  assert.ok(LEASE_MINUTES * 60_000 > 60_000, "a lease must be longer than an invocation can run");
  assert.ok(LEASE_MINUTES <= 15, "and short enough that recovery is minutes, not hours");
});

// ===========================================================================
// A whole rebuild, across workers that share nothing
// ===========================================================================

test(`[${ZONE}] a rebuild finishes across slices that share no state`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2024-02", client: sql });
  // A month costs 25 seconds against a 30-second budget, so each slice does
  // exactly one: the first month of a slice is always attempted, and a second
  // would not fit.
  const clock = clockSpending(25_000);
  const connector = clock.connector();

  // Four months, one per slice, each slice a fresh client — the shape of four
  // separate serverless invocations. Nothing is passed between them.
  const outcomes: string[] = [];
  for (let invocation = 0; invocation < 6; invocation += 1) {
    const slice = await runRebuildSlice({
      client: worker(), budgetMs: 30_000, runConnector: connector,
      verify: fixedVerifier(), now: clock.now,
    });
    outcomes.push(slice.stopped);
    assert.equal(slice.processed.length, 1, "one month per slice at this cost");
    if (slice.remaining === 0) break;
  }

  const progress = await rebuildProgress(job.id, sql);
  assert.equal(progress.counts.reconciled, 4, `all four months should reconcile: ${JSON.stringify(progress.counts)}`);
  assert.equal(progress.remaining, 0);
  assert.equal(progress.job?.status, "done",
    "the job must settle even though the last slice stopped on its budget, not on an empty queue");
  assert.equal(outcomes.at(-1), "budget");
  assert.equal(outcomes.length, 4, "four months, four slices");

  // Each month was fetched for its own real window, exactly once.
  assert.deepEqual(connector.calls.map((c) => c.start),
    ["2023-11-01", "2023-12-01", "2024-01-01", "2024-02-01"]);
  assert.deepEqual(connector.calls.map((c) => c.end),
    ["2023-11-30", "2023-12-31", "2024-01-31", "2024-02-29"]);
  assert.equal(new Set(connector.calls.map((c) => c.start)).size, 4, "no month may be fetched twice");
});

test(`[${ZONE}] the continuation never firing costs time, not correctness`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The property the user asked to be verified rather than assumed.
   *
   * `after()` is documented as a best effort, so the chain may simply not
   * happen. This drives the job with NOTHING but the cron's path — a slice
   * called twice, as a day's two firings would — and asserts that the job
   * advances by exactly what those firings could do and finishes when enough
   * of them have run. No continuation is involved anywhere in this test.
   */
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2024-01", client: sql });
  const clock = clockSpending(MINIMUM_SLICE_MS);
  const connector = clock.connector();
  const cronFiring = () => runRebuildSlice({
    client: worker(), budgetMs: MINIMUM_SLICE_MS, runConnector: connector,
    verify: fixedVerifier(), now: clock.now,
  });

  const first = await cronFiring();
  assert.equal(first.processed.length, 1, "one firing, one month — no chain, no magic");
  assert.equal(first.remaining, 2);

  await cronFiring();
  const third = await cronFiring();
  assert.equal(third.remaining, 0);
  const progress = await rebuildProgress(job.id, sql);
  assert.equal(progress.counts.reconciled, 3);
  assert.equal(progress.job?.status, "done");
});

test(`[${ZONE}] a slice with too little time starts nothing`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const connector = recordingConnector();
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: MINIMUM_SLICE_MS - 1, runConnector: connector, verify: fixedVerifier(),
  });
  assert.equal(slice.stopped, "budget");
  assert.equal(slice.processed.length, 0);
  assert.equal(connector.calls.length, 0, "claiming a month it cannot finish costs a lease and an attempt");
  const progress = await rebuildProgress(slice.job!.id, sql);
  assert.equal(progress.counts.pending, 1, "and the month must be left untouched");
});

test(`[${ZONE}] a slice does several months when they are cheap`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  await startRebuild({ from: "2023-11", to: "2024-04", client: sql });
  const clock = clockSpending(5_000);
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: 45_000, runConnector: clock.connector(),
    verify: fixedVerifier(), now: clock.now,
  });
  // Five seconds a month against a 45-second budget, so all six fit in one
  // invocation — which is the whole reason the budget is adaptive rather than
  // one-month-per-request.
  assert.equal(slice.processed.length, 6, "a cheap month must not cost a whole invocation");
  assert.equal(slice.remaining, 0);
  const progress = await rebuildProgress(slice.job!.id, sql);
  assert.equal(progress.counts.reconciled, 6);
  assert.equal(progress.job?.status, "done");
});

// ===========================================================================
// Failure, retry, and giving up
// ===========================================================================

test(`[${ZONE}] a failed Shopify read is retried, then given up on`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const failing: ConnectorRunner = async () => { throw new Error("Shopify GraphQL error: Throttled"); };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const slice = await runRebuildSlice({
      client: worker(), budgetMs: 30_000, runConnector: failing, verify: fixedVerifier(),
    });
    assert.equal(slice.processed[0]?.status, "failed");
    const progress = await rebuildProgress(job.id, sql);
    const month = progress.months[0];
    assert.equal(month.attempts, attempt, `attempt ${attempt} must be counted exactly once`);
    if (attempt < MAX_ATTEMPTS) {
      assert.equal(month.status, "pending", `attempt ${attempt} must leave the month retryable`);
      assert.match(month.detail, /Throttled/, "with the cause kept");

      /*
       * And not retryable YET.
       *
       * This is what the backoff is for, and the slice above proves it: it ran
       * with a 30-second budget against a connector that fails instantly, so
       * without a backoff it would have looped and spent all three attempts
       * inside this one call — condemning the month in a fraction of a second,
       * long before a throttle could have cleared.
       */
      assert.equal(await claimNextMonth(job.id, sql), null,
        "a month that just failed must not be retryable in the same breath");
      assert.equal(slice.processed.length, 1, "and the slice must not loop on it");
      assert.equal(slice.stopped, "nothing-ready",
        "a caller must be able to tell 'waiting' from 'finished', or it will chain forever");

      // Time passes, as it would between a continuation and the next cron.
      await sql`UPDATE rebuild_months SET lease_until = now() - interval '1 second'
                WHERE job_id = ${job.id}`;
    } else {
      assert.equal(month.status, "failed", "and stop after the last attempt");
    }
  }

  // Exhausted, so no worker picks it up again — otherwise a hopeless month
  // would be retried forever and the job would never finish.
  assert.equal(await claimNextMonth(job.id, sql), null);
  const settled = await settleJob(job.id, sql);
  assert.equal(settled, "failed", "a job where nothing landed is a failed job");
});

test(`[${ZONE}] a job where most months landed is done, not failed`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2024-01", client: sql });
  // Two land, one is condemned.
  await sql`UPDATE rebuild_months SET status = 'reconciled' WHERE month IN ('2023-11', '2023-12')`;
  await sql`UPDATE rebuild_months SET status = 'failed', attempts = ${MAX_ATTEMPTS} WHERE month = '2024-01'`;
  assert.equal(await settleJob(job.id, sql), "done",
    "calling this failed would send somebody re-doing the two that worked");
});

test(`[${ZONE}] failed months can be reopened, and the job with them`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2024-01", client: sql });
  await sql`UPDATE rebuild_months SET status = 'failed', attempts = ${MAX_ATTEMPTS}, detail = 'boom'
            WHERE month = '2023-11'`;
  await sql`UPDATE rebuild_months SET status = 'disagreed' WHERE month = '2023-12'`;
  await sql`UPDATE rebuild_months SET status = 'reconciled' WHERE month = '2024-01'`;
  await settleJob(job.id, sql);

  const reopened = await retryFailedMonths(job.id, sql);
  assert.equal(reopened, 1, "only the failed month");
  const progress = await rebuildProgress(job.id, sql);
  const byMonth = new Map(progress.months.map((m) => [m.month, m]));
  assert.equal(byMonth.get("2023-11")!.status, "pending");
  assert.equal(byMonth.get("2023-11")!.attempts, 0, "with its attempts cleared, or it would fail at once");
  assert.equal(byMonth.get("2023-12")!.status, "disagreed", "a disagreement needs reading, not re-fetching");
  assert.equal(byMonth.get("2024-01")!.status, "reconciled");
  assert.equal(progress.job?.status, "queued", "a settled job must reopen or the month would sit forever");
  assert.equal((await claimNextMonth(job.id, sql))?.month, "2023-11");
});

test(`[${ZONE}] a lease collision costs no attempt`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const busy: ConnectorRunner = async () => ({ skipped: true, rowsWritten: 0 });

  // Three collisions in a row. If each counted, the month would be condemned
  // without ever having been attempted — a dead end two workers could inflict
  // on a perfectly good month just by arriving together.
  for (let i = 0; i < MAX_ATTEMPTS + 2; i += 1) {
    const slice = await runRebuildSlice({
      client: worker(), budgetMs: 30_000, runConnector: busy, verify: fixedVerifier(),
    });
    assert.equal(slice.processed[0]?.status, "failed");
    // One collision per slice, not a loop: the month is held off even though
    // no attempt was spent, because the other writer's own lease lasts minutes
    // and retrying at once could not succeed.
    assert.equal(slice.processed.length, 1, "a collision must not be retried in the same slice");
    assert.equal(slice.stopped, "nothing-ready");
    await sql`UPDATE rebuild_months SET lease_until = now() - interval '1 second'
              WHERE job_id = ${job.id}`;
  }
  const progress = await rebuildProgress(job.id, sql);
  assert.equal(progress.months[0].status, "pending", "still claimable after five collisions");
  assert.equal(progress.months[0].attempts, 0);
  assert.match(progress.months[0].detail, /no attempt was spent/);
});

test(`[${ZONE}] a connector that reports the source of truth failed is not a finished month`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  // Rows were written — from the Shiprocket fallback — but Shopify did not
  // answer. Counting that as done would leave a month standing on the fallback
  // and never revisited.
  const partial: ConnectorRunner = async () => ({
    rowsWritten: 42, officialFailed: true, warnings: ["Shopify did not answer"],
  });
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: partial, verify: fixedVerifier(),
  });
  assert.equal(slice.processed[0]?.status, "failed");
  const progress = await rebuildProgress(job.id, sql);
  assert.equal(progress.months[0].status, "pending");
  assert.match(progress.months[0].detail, /did not answer/);
});

// ===========================================================================
// The verdict: four tables, and what "not checked" means
// ===========================================================================

test(`[${ZONE}] a month whose ledger matches but whose geography does not is NOT reconciled`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: recordingConnector(),
    // commerce_daily agrees with Shopify to the paise; city geography holds 60
    // orders too many. This is the real shape of the current discrepancy.
    verify: fixedVerifier({
      ledger: { orders: 420, revenue: 1_250_000 },
      city: { orders: 480, revenue: 1_430_000 },
    }),
  });
  assert.equal(slice.processed[0]?.status, "disagreed");
  const month = (await rebuildProgress(job.id, sql)).months[0];
  assert.equal(month.status, "disagreed");
  assert.equal(month.commerceOk, true, "the ledger did match Shopify");
  assert.equal(month.cityOk, false, "and the month is still not rebuilt");
  assert.match(month.detail, /city vs ledger \+60o/);
  assert.equal(month.rowsWritten, 100, "what was written is kept; it is the agreement in question");
});

test(`[${ZONE}] each of the four tables can fail the month on its own`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const ledger = { orders: 100, revenue: 50_000 };
  const off = { orders: 101, revenue: 50_000 };
  const cases: Array<[string, Parameters<typeof fixedVerifier>[0]]> = [
    ["commerce", { ledger, shopifyOrders: 99, shopifyRevenue: 50_000 }],
    ["pincode", { ledger, pincode: off }],
    ["city", { ledger, city: off }],
    ["traffic", { ledger, traffic: off }],
  ];
  for (const [label, options] of cases) {
    const sql = await reset();
    const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
    const slice = await runRebuildSlice({
      client: worker(), budgetMs: 30_000, runConnector: recordingConnector(),
      verify: fixedVerifier(options),
    });
    assert.equal(slice.processed[0]?.status, "disagreed", `${label} alone must fail the month`);
    const month = (await rebuildProgress(job.id, sql)).months[0];
    assert.match(month.detail, new RegExp(label === "commerce" ? "ledger vs Shopify" : `${label} vs ledger`));
  }
});

test(`[${ZONE}] rounding is tolerated and a rupee is not`, () => {
  const ledger = { orders: 10, revenue: 1_000 };
  const fetched = (revenue: number) => ({ orders: 10, countedOrders: 10, revenue, countedRevenue: revenue });
  const stored = (revenue: number) => ({
    range: { start: "x", end: "y" },
    ledger: { orders: 10, revenue },
    pincodeGeography: { orders: 10, revenue },
    cityGeography: { orders: 10, revenue },
    traffic: { orders: 10, revenue },
  });
  // The float cast can leave a hair. A rupee cannot be a rounding artefact.
  assert.equal(judge(fetched(1_000.4), stored(ledger.revenue)).commerceOk, true);
  assert.equal(judge(fetched(1_001.5), stored(ledger.revenue)).commerceOk, false);
  // One order is never a rounding artefact, whatever the revenue says.
  assert.equal(judge({ orders: 10, countedOrders: 11, revenue: 1_000, countedRevenue: 1_000 },
    stored(1_000)).commerceOk, false);
});

test(`[${ZONE}] a month that could not be checked is 'written', never 'reconciled'`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: recordingConnector(),
    verify: fixedVerifier({ throws: "Shopify's order count was unavailable" }),
  });
  assert.equal(slice.processed[0]?.status, "written",
    "claiming a verdict nobody reached is the precise false pass this prevents");
  const month = (await rebuildProgress(job.id, sql)).months[0];
  assert.equal(month.status, "written");
  assert.equal(month.commerceOk, null, "and no dimension may claim a verdict");
  assert.equal(month.rowsWritten, 100, "while what was written is still recorded");
  assert.match(month.detail, /not verified: Shopify's order count was unavailable/);
});

test(`[${ZONE}] a job with verification off writes without claiming to have checked`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", verify: false, client: sql });
  assert.equal(job.verify, false);
  let verifierCalled = false;
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: recordingConnector(),
    verify: async (start, end) => { verifierCalled = true; return fixedVerifier()(start, end); },
  });
  assert.equal(verifierCalled, false, "it must not pay for a check it was told to skip");
  assert.equal(slice.processed[0]?.status, "written");
  assert.match((await rebuildProgress(job.id, sql)).months[0].detail, /verification was switched off/);
});

test(`[${ZONE}] a connector with nothing to reconcile against is not verified against Shopify`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({
    from: "2023-11", to: "2023-11", connector: "analytics", verify: true, client: sql,
  });
  let verifierCalled = false;
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: recordingConnector(),
    verify: async (start, end) => { verifierCalled = true; return fixedVerifier()(start, end); },
  });
  assert.equal(verifierCalled, false, "GA4 sessions have no Shopify order count to be measured against");
  assert.equal(slice.processed[0]?.status, "written");
  assert.match((await rebuildProgress(job.id, sql)).months[0].detail, /no Shopify order count/);
});

test(`[${ZONE}] the verify setting lives on the job, so a later worker honours it`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  // Created with verification on, then advanced by a worker that was never
  // told anything — the cron hours later, with no browser involved.
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", verify: true, client: sql });
  let verifierCalled = false;
  await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: recordingConnector(),
    verify: async (start, end) => { verifierCalled = true; return fixedVerifier()(start, end); },
  });
  assert.equal(verifierCalled, true, "a setting held in a browser would have been lost");
  assert.equal((await rebuildProgress(job.id, sql)).months[0].status, "reconciled");
});

// ===========================================================================
// Pause and resume
// ===========================================================================

test(`[${ZONE}] a paused job hands out no work, and resuming continues it`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2024-01", client: sql });
  const clock = clockSpending(18_000);
  const connector = clock.connector();

  await runRebuildSlice({
    client: worker(), budgetMs: 20_000, runConnector: connector,
    verify: fixedVerifier(), now: clock.now,
  });
  assert.equal(connector.calls.length, 1);

  assert.equal(await setJobStatus(job.id, "paused", sql), true);
  assert.equal(await claimNextMonth(job.id, sql), null, "a pause must take effect on the next claim");
  const paused = await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: connector, verify: fixedVerifier(),
  });
  assert.equal(paused.job, null, "a paused job is not an active job");
  assert.equal(connector.calls.length, 1, "and no month may be fetched while paused");
  // A pause must not be mistaken for completion.
  assert.equal((await rebuildProgress(job.id, sql)).job?.status, "paused");

  assert.equal(await setJobStatus(job.id, "queued", sql), true);
  const resumed = await runRebuildSlice({
    client: worker(), budgetMs: 20_000, runConnector: connector,
    verify: fixedVerifier(), now: clock.now,
  });
  assert.equal(resumed.processed.length, 1, "resuming must pick up where it stopped");
  assert.equal(connector.calls[1].start, "2023-12-01");
});

test(`[${ZONE}] a cancelled job cannot be resumed by accident`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  assert.equal(await setJobStatus(job.id, "cancelled", sql), true);
  assert.equal(await setJobStatus(job.id, "queued", sql), false, "cancelled is final");
  assert.equal(await activeJob(sql), null);
});

test(`[${ZONE}] with no job at all, a slice does nothing and says so`, async (t) => {
  if (skipIfUnavailable(t)) return;
  await reset();
  const connector = recordingConnector();
  const slice = await runRebuildSlice({ client: worker(), runConnector: connector, verify: fixedVerifier() });
  assert.equal(slice.stopped, "no-job");
  assert.equal(slice.remaining, 0);
  assert.equal(connector.calls.length, 0);
});

// ===========================================================================
// The four tables, read from real SQL
// ===========================================================================

test(`[${ZONE}] storedDimensions reads all four tables at their own grains`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = worker();
  await instance!.exec(`
    DELETE FROM commerce_daily; DELETE FROM order_geo_daily;
    DELETE FROM geo_daily; DELETE FROM traffic_daily;
  `);
  // One day, one order worth 1000, written to every table at its own grain —
  // which is what the sync does. A correct read returns 1 order and 1000
  // everywhere, not four different numbers because of the partitioning.
  await instance!.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue)
      VALUES ('2024-03-05', 'shopify', 'online store', 1, 1000);
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue)
      VALUES ('2024-03-05', 'shopify', 'Delhi', 'New Delhi', '110001', 'online store', 1, 1000);
    INSERT INTO geo_daily (date, state, city, channel, orders, revenue)
      VALUES ('2024-03-05', 'Delhi', 'New Delhi', 'online store', 1, 1000);
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, orders, revenue)
      VALUES ('2024-03-05', 'google', 'cpc', 'brand', '/', 'online store', 1, 1000);
  `);

  const dimensions = await storedDimensions("2024-03-01", "2024-03-31", sql);
  assert.deepEqual(dimensions.ledger, { orders: 1, revenue: 1000 });
  assert.deepEqual(dimensions.pincodeGeography, { orders: 1, revenue: 1000 });
  assert.deepEqual(dimensions.cityGeography, { orders: 1, revenue: 1000 },
    "geo_daily has no source column; filtering it by one would return nothing");
  assert.deepEqual(dimensions.traffic, { orders: 1, revenue: 1000 },
    "traffic_daily's source is the UTM source; filtering it by 'shopify' would return nothing");

  // A GA4 session row shares geo_daily at channel = '' and must not be read as
  // an order — and traffic from a source that is not 'shopify' must still count.
  await instance!.exec(`
    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue)
      VALUES ('2024-03-06', 'Delhi', 'New Delhi', '', 250, 0, 0);
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, orders, revenue)
      VALUES ('2024-03-06', 'facebook', 'paid', 'retarget', '/', 'online store', 2, 3000);
  `);
  const second = await storedDimensions("2024-03-01", "2024-03-31", sql);
  assert.deepEqual(second.cityGeography, { orders: 1, revenue: 1000 }, "sessions contribute no orders");
  assert.deepEqual(second.traffic, { orders: 3, revenue: 4000 }, "every UTM source counts");

  // Outside the window, nothing is read.
  const empty = await storedDimensions("2024-04-01", "2024-04-30", sql);
  assert.deepEqual(empty.ledger, { orders: 0, revenue: 0 });
});

test(`[${ZONE}] the database refuses a status nobody handles`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });
  await assert.rejects(
    () => instance!.exec(`UPDATE rebuild_months SET status = 'finished' WHERE job_id = '${job.id}'`),
    /violates check constraint/i,
    "a status outside the six would make a month no worker claims and no screen explains",
  );
  await assert.rejects(
    () => instance!.exec(`UPDATE rebuild_jobs SET status = 'stopped' WHERE id = '${job.id}'`),
    /violates check constraint/i,
  );
});

/**
 * A clock that advances only when work happens.
 *
 * Real time would make a budget test slow or flaky, so the slice is told what
 * time it is. The first version of this advanced on every READING, which was
 * wrong in a way worth recording: the runner reads the clock three times per
 * month, so a "five-second month" consumed fifteen seconds of budget and the
 * test's expectations had to be derived from how often the implementation
 * happens to look at a clock. Advancing on work instead means the numbers in
 * these tests mean what they say.
 */
type Recording = ConnectorRunner & { calls: Array<{ connector: string; start: string; end: string }> };

function clockSpending(monthMs: number): { now: () => number; connector: () => Recording } {
  let t = 0;
  return {
    now: () => t,
    connector: () => {
      const calls: Array<{ connector: string; start: string; end: string }> = [];
      const run = (async (connector: string, start: string, end: string) => {
        calls.push({ connector, start, end });
        t += monthMs;
        return { rowsWritten: 100 };
      }) as Recording;
      run.calls = calls;
      return run;
    },
  };
}
