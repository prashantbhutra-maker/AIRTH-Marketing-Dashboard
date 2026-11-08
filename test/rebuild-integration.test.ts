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
  MAX_ATTEMPTS, LEASE_MINUTES, monthWriteFence, CLAIM_SQL,
} from "@/lib/sync/rebuild";
import type { Claim } from "@/lib/sync/rebuild";
import { runRebuildSlice, judge, MINIMUM_SLICE_MS } from "@/lib/sync/rebuild-worker";
import type { ConnectorRunner, Verifier } from "@/lib/sync/rebuild-worker";
import { storedDimensions } from "@/lib/insights/reconcile";
import { replaceRange, WriteFenceLostError } from "@/lib/db/upsert";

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
    /**
     * Neon's non-interactive transaction: the caller builds every statement up
     * front and they all commit or all roll back.
     *
     * Needed because the write fence is only meaningful inside a transaction,
     * so testing it requires the real thing rather than a stand-in that runs
     * the statements loose.
     */
    transaction: async (build: (txn: unknown) => Array<{ text: string; params: unknown[] }>) => {
      const txn = { query: (text: string, params?: unknown[]) => ({ text, params: params ?? [] }) };
      const queries = build(txn);
      await db.exec("BEGIN");
      try {
        for (const q of queries) await db.query(q.text, q.params);
        await db.exec("COMMIT");
      } catch (error) {
        await db.exec("ROLLBACK");
        throw error;
      }
      return [];
    },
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
  unplaced?: { orders: number; revenue: number };
  unattributed?: { orders: number; revenue: number };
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
        unplaced: options.unplaced ?? { orders: 0, revenue: 0 },
        unattributed: options.unattributed ?? { orders: 0, revenue: 0 },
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

test(`[${ZONE}] the claim is one statement, and the limit of what this can prove`, () => {
  /*
   * Stated plainly rather than implied, because the runtime test above is
   * weaker than it looks in one specific way.
   *
   * PGlite is a single connection and runs statements one at a time. That is
   * enough to prove the claim is ATOMIC — splitting it into a SELECT and an
   * UPDATE makes the four-worker test above fail, which was verified by doing
   * it — but it cannot reproduce row-lock CONTENTION, because there are never
   * two transactions holding locks at once.
   *
   * So `FOR UPDATE SKIP LOCKED` is not exercised here. What it does in real
   * Postgres is make a second worker take the NEXT month instead of blocking
   * on the first worker's row and then finding the predicate no longer matches
   * — a throughput property, not a correctness one. `npm run test:concurrency`
   * covers it with two live connections, and now executes THIS constant rather
   * than a transcription of it.
   */
  assert.match(CLAIM_SQL, /FOR UPDATE SKIP LOCKED/, "the claim must take the lock it needs");
  assert.match(CLAIM_SQL, /UPDATE rebuild_months m/,
    "and the UPDATE must be in the same statement as the row selection — a read followed by a " +
    "separate write is what lets two workers take the same month");
  assert.match(CLAIM_SQL, /RETURNING m\.month, m\.attempts/, "and report what it took");

  // One statement. A separator would make this two, and the atomicity the
  // whole design rests on would be gone with it.
  const withoutComments = CLAIM_SQL.replace(/--[^\n]*/g, " ");
  assert.ok(!withoutComments.includes(";"), "the claim must carry no statement separator");

  // Positional parameters, so the harness can execute it directly. A tagged
  // template could not be run anywhere but through the Neon client, which is
  // why the transcription existed in the first place.
  for (const placeholder of ["$1", "$2", "$3", "$4"]) {
    assert.ok(CLAIM_SQL.includes(placeholder), `the claim must bind ${placeholder}`);
  }
  assert.ok(!/\$\{/.test(CLAIM_SQL), "and interpolate nothing");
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
    unplacedOrders: 0, unattributedOrders: 0,
    detail: "all four tables agree",
  }, sql);
  assert.equal(good.recorded, true);
  assert.equal(good.status, "reconciled");

  // Then the one that was fenced out comes back with a different answer.
  const late = await finishMonth(stale, {
    rowsWritten: 1, verified: true,
    commerceOk: false, pincodeOk: false, cityOk: false, trafficOk: false,
    shopifyOrders: 0, shopifyRevenue: 0, storedOrders: 0, storedRevenue: 0,
    unplacedOrders: 0, unattributedOrders: 0,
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
// The fence protects the DATA, not only the job row
// ===========================================================================

test(`[${ZONE}] a worker that lost its lease cannot write a single reporting row`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The hole this closes, stated as the sequence that opens it.
   *
   * Worker A claims 2024-05 and starts fetching. Its lease runs out while it
   * is still going. Worker B claims the month, fetches, writes, and verifies.
   * A then finishes and writes.
   *
   * `finishMonth` is lease-guarded, so A's VERDICT is refused — that much was
   * already true. Nothing guarded A's ROWS: it could reach commerce_daily and
   * the three tables beside it and overwrite exactly the data B had just had
   * verified. The month would read `reconciled` over figures nobody checked.
   *
   * Driven here against real Postgres with the real write helper.
   */
  const sql = await reset();
  await instance!.exec("DELETE FROM commerce_daily;");
  const { job } = await startRebuild({ from: "2024-05", to: "2024-05", client: sql });

  const a = (await claimNextMonth(job.id, sql))!;
  const { start, end } = monthWindow("2024-05");

  // A's first write, while it still owns the month: permitted.
  const writeAs = (claim: Claim, orders: number, revenue: number) => replaceRange(sql, {
    table: "commerce_daily",
    fence: monthWriteFence(claim),
    startDate: start,
    endDate: end,
    scope: { column: "source", value: "shopify" },
    columns: ["date", "source", "channel", "orders", "revenue"],
    conflict: ["date", "source", "channel"],
    rows: [[`${start}`, "shopify", "online store", orders, revenue]],
  });

  await writeAs(a, 10, 1000);
  assert.deepEqual(
    await storedTotals(sql, start, end), { orders: 10, revenue: 1000 },
    "a worker that owns the month must be able to write",
  );

  // A stalls. The lease expires and B takes the month.
  await sql`UPDATE rebuild_months SET lease_until = now() - interval '1 minute' WHERE job_id = ${job.id}`;
  const b = (await claimNextMonth(job.id, sql))!;
  assert.notEqual(b.token, a.token);

  await writeAs(b, 42, 4200);
  const verdict = await finishMonth(b, {
    rowsWritten: 1, verified: true,
    commerceOk: true, pincodeOk: true, cityOk: true, trafficOk: true,
    shopifyOrders: 42, shopifyRevenue: 4200, storedOrders: 42, storedRevenue: 4200,
    unplacedOrders: 0, unattributedOrders: 0,
    detail: "all four tables agree",
  }, sql);
  assert.equal(verdict.status, "reconciled");

  // Now A comes back. This is the moment that used to corrupt the month.
  await assert.rejects(
    () => writeAs(a, 10, 1000),
    (error: unknown) => {
      assert.ok(error instanceof WriteFenceLostError, `expected a fence error, got ${String(error)}`);
      assert.match((error as Error).message, /2024-05/, "and it must name the month");
      return true;
    },
    "a stale worker's write must be refused",
  );

  // The only thing that actually matters: B's data stands.
  assert.deepEqual(
    await storedTotals(sql, start, end), { orders: 42, revenue: 4200 },
    "the verified data must be exactly what remains",
  );
});

test(`[${ZONE}] the worker hands the connector a fence for the month it claimed`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The plumbing, checked at runtime rather than read.
   *
   * Every test above proves the fence WORKS. None of them proves the worker
   * actually passes one — and a fence the production path never supplies is
   * exactly the shape of safeguard that passes its own tests and protects
   * nothing. So the connector records what it was given, and the fence is then
   * used against the real database to confirm it names this claim.
   */
  const sql = await reset();
  const { job } = await startRebuild({ from: "2024-05", to: "2024-05", client: sql });
  let handed: unknown;
  let heldDuringWrite: unknown;
  const spy: ConnectorRunner = async (_connector, _start, _end, options) => {
    handed = options?.fence;
    // Asked here, at the moment the write would happen — which is the only
    // moment the answer matters. After the month settles the lease is released
    // on purpose, so a check afterwards would read false and prove nothing.
    const fence = options?.fence;
    if (fence) {
      const rows = await sql.query(fence.check.text, fence.check.values as unknown[]);
      heldDuringWrite = (rows[0] as { held?: boolean }).held;
    }
    return { rowsWritten: 1 };
  };
  await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: spy, verify: fixedVerifier(),
  });

  const fence = handed as { text: string; values: unknown[]; check: { text: string; values: unknown[] } };
  assert.ok(fence, "the worker must pass a fence, or none of the above protects anything");
  assert.match(fence.text, /FOR UPDATE/, "and it must take the lock");
  assert.equal(fence.values[1], "2024-05", "for the month it claimed");
  assert.equal(heldDuringWrite, true, "and it must hold while the connector is writing");

  // And the lease is released once the month settles, so the same fence no
  // longer holds — which is what makes a late write from this worker refused.
  const after = await sql.query(fence.check.text, fence.check.values as unknown[]);
  assert.equal((after[0] as { held?: boolean }).held, false,
    "a settled month must not still be writable by the worker that finished it");
  assert.equal((await rebuildProgress(job.id, sql)).months[0].status, "reconciled");
});

test(`[${ZONE}] the fence rolls the whole transaction back, delete included`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * replaceRange deletes the range and then inserts. If the fence were checked
   * before the transaction rather than inside it, a refusal could land between
   * the two and leave the month EMPTY — which is worse than stale: the rows
   * would be gone and the status would still read reconciled.
   */
  const sql = await reset();
  await instance!.exec("DELETE FROM commerce_daily;");
  const { job } = await startRebuild({ from: "2024-05", to: "2024-05", client: sql });
  const owner = (await claimNextMonth(job.id, sql))!;
  const { start, end } = monthWindow("2024-05");

  await replaceRange(sql, {
    table: "commerce_daily", fence: monthWriteFence(owner),
    startDate: start, endDate: end, scope: { column: "source", value: "shopify" },
    columns: ["date", "source", "channel", "orders", "revenue"],
    conflict: ["date", "source", "channel"],
    rows: [[start, "shopify", "online store", 7, 700]],
  });

  // The lease is revoked outright — the shape a cancelled job takes.
  await sql`UPDATE rebuild_months SET lease_token = NULL WHERE job_id = ${job.id}`;

  await assert.rejects(() => replaceRange(sql, {
    table: "commerce_daily", fence: monthWriteFence(owner),
    startDate: start, endDate: end, scope: { column: "source", value: "shopify" },
    columns: ["date", "source", "channel", "orders", "revenue"],
    conflict: ["date", "source", "channel"],
    rows: [[start, "shopify", "online store", 999, 99900]],
  }), WriteFenceLostError);

  assert.deepEqual(
    await storedTotals(sql, start, end), { orders: 7, revenue: 700 },
    "the delete must have rolled back with the insert, not committed on its own",
  );
});

test(`[${ZONE}] an expired lease fences the write, not just an absent one`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // The row is still there and still carries this worker's token; only the
  // clock has moved. A fence that checked the token alone would pass.
  const sql = await reset();
  await instance!.exec("DELETE FROM commerce_daily;");
  const { job } = await startRebuild({ from: "2024-05", to: "2024-05", client: sql });
  const owner = (await claimNextMonth(job.id, sql))!;
  const { start, end } = monthWindow("2024-05");
  await sql`UPDATE rebuild_months SET lease_until = now() - interval '1 second'
            WHERE job_id = ${job.id}`;

  await assert.rejects(() => replaceRange(sql, {
    table: "commerce_daily", fence: monthWriteFence(owner),
    startDate: start, endDate: end, scope: { column: "source", value: "shopify" },
    columns: ["date", "source", "channel", "orders", "revenue"],
    conflict: ["date", "source", "channel"],
    rows: [[start, "shopify", "online store", 1, 100]],
    allowEmptyReplacement: true,
  }), WriteFenceLostError, "an expired lease is not ownership");
  assert.deepEqual(await storedTotals(sql, start, end), { orders: 0, revenue: 0 });
});

test(`[${ZONE}] a fenced write that loses the lease puts the month back, verdicts cleared`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * A month is written one date partition at a time, so a fence firing part-way
   * leaves earlier partitions committed. The month can then no longer be said
   * to hold one worker's complete pass, and deciding whose rows won is not
   * something the code can know.
   *
   * So it is queued again, with its four verdicts cleared, to be written in
   * full. Not lease-guarded, deliberately: the caller is by definition the
   * worker that no longer owns the row, so a guarded version could not run.
   */
  const sql = await reset();
  const { job } = await startRebuild({ from: "2024-05", to: "2024-05", client: sql });
  const refusing: ConnectorRunner = async () => {
    throw new WriteFenceLostError("the lease on 2024-05 is no longer held by this worker");
  };
  const slice = await runRebuildSlice({
    client: worker(), budgetMs: 30_000, runConnector: refusing, verify: fixedVerifier(),
  });
  assert.equal(slice.processed[0]?.status, "failed");
  assert.match(slice.processed[0]!.detail, /queued again to be rewritten in full/);

  const month = (await rebuildProgress(job.id, sql)).months[0];
  assert.equal(month.status, "pending", "it must be rewritten, not left as somebody's half");
  assert.equal(month.commerceOk, null, "and no verdict may survive a doubtful write");
  assert.equal(month.cityOk, null);
  assert.match(month.detail, /lost the lease/);
});

test(`[${ZONE}] the fence does not raise when the month IS owned`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The failure that would be worst, and the easiest to ship.
   *
   * The fence raises by dividing by a count. Postgres may fold constant
   * subexpressions at PLAN time, so writing it as a literal `1/0` in a CASE
   * would raise on every call — including every legitimate one — and the whole
   * rebuild would refuse to write anything. The count is read from a table
   * precisely so it cannot be folded, and this asserts the permitted case
   * before any of the refusals above mean anything.
   */
  const sql = await reset();
  await instance!.exec("DELETE FROM commerce_daily;");
  const { job } = await startRebuild({ from: "2024-05", to: "2024-05", client: sql });
  const owner = (await claimNextMonth(job.id, sql))!;
  const { start, end } = monthWindow("2024-05");
  const fence = monthWriteFence(owner);

  // Directly, three times: the statement itself must be harmless when held.
  for (let i = 0; i < 3; i += 1) {
    const rows = await sql.query(fence.text, fence.values as unknown[]);
    assert.ok(Array.isArray(rows), "the fence statement must simply succeed");
  }
  const held = await sql.query(fence.check.text, fence.check.values as unknown[]);
  assert.equal((held[0] as { held?: boolean }).held, true, "and report itself as held");

  // And through the real write helper, twice, so a fence is not single-use.
  for (const orders of [3, 5]) {
    await replaceRange(sql, {
      table: "commerce_daily", fence,
      startDate: start, endDate: end, scope: { column: "source", value: "shopify" },
      columns: ["date", "source", "channel", "orders", "revenue"],
      conflict: ["date", "source", "channel"],
      rows: [[start, "shopify", "online store", orders, orders * 100]],
    });
  }
  assert.deepEqual(await storedTotals(sql, start, end), { orders: 5, revenue: 500 });
});

test(`[${ZONE}] an unfenced write is untouched by any of this`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // Every scheduled sync passes no fence and must behave exactly as before,
  // or this safeguard would have cost the thing it was protecting.
  const sql = await reset();
  await instance!.exec("DELETE FROM commerce_daily;");
  await replaceRange(sql, {
    table: "commerce_daily",
    startDate: "2024-05-01", endDate: "2024-05-31",
    scope: { column: "source", value: "shopify" },
    columns: ["date", "source", "channel", "orders", "revenue"],
    conflict: ["date", "source", "channel"],
    rows: [["2024-05-01", "shopify", "online store", 11, 1100]],
  });
  assert.deepEqual(await storedTotals(sql, "2024-05-01", "2024-05-31"), { orders: 11, revenue: 1100 });
});

/** The ledger's counted totals over a window, read the way the dashboard reads them. */
async function storedTotals(
  sql: SqlClient,
  start: string,
  end: string,
): Promise<{ orders: number; revenue: number }> {
  const rows = await sql`
    SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
    FROM commerce_daily_counted
    WHERE source = 'shopify' AND counted AND date BETWEEN ${start}::date AND ${end}::date
  `;
  return { orders: Number(rows[0].orders) || 0, revenue: Number(rows[0].revenue) || 0 };
}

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
    unplaced: { orders: 0, revenue: 0 },
    unattributed: { orders: 0, revenue: 0 },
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

test(`[${ZONE}] an order with no address and no attribution is counted, and named`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * Why equality against the ledger is the right test at all.
   *
   * Shopify does not always give a shipping city, and often gives no UTM. The
   * sync writes those orders to the ('', '') buckets rather than dropping
   * them, so the geography and traffic tables still hold every counted order
   * and can be compared to the ledger by equality. If they were dropped,
   * every month containing one would disagree forever and the check would be
   * measuring Shopify's address data rather than the rebuild.
   *
   * So two things are asserted here, and the second is why this is "handled
   * explicitly" rather than "silently bucketed": the orders count, and how
   * many of them had nothing to place is reported.
   */
  const sql = worker();
  await instance!.exec(`
    DELETE FROM commerce_daily; DELETE FROM order_geo_daily;
    DELETE FROM geo_daily; DELETE FROM traffic_daily;
  `);
  // Three counted orders on one day: one fully described, one with no address,
  // one with neither address nor attribution.
  await instance!.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue)
      VALUES ('2024-08-03', 'shopify', 'online store', 3, 3000);
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
      ('2024-08-03', 'shopify', 'Delhi', 'New Delhi', '110001', 'online store', 1, 1000),
      ('2024-08-03', 'shopify', '',      '',          '',       'online store', 2, 2000);
    INSERT INTO geo_daily (date, state, city, channel, orders, revenue) VALUES
      ('2024-08-03', 'Delhi', 'New Delhi', 'online store', 1, 1000),
      ('2024-08-03', '',      '',          'online store', 2, 2000);
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, orders, revenue) VALUES
      ('2024-08-03', 'google', 'cpc', 'brand', '/', 'online store', 2, 2000),
      ('2024-08-03', '',       '',    '',      '',  'online store', 1, 1000);
  `);

  const dimensions = await storedDimensions("2024-08-01", "2024-08-31", sql);
  assert.deepEqual(dimensions.ledger, { orders: 3, revenue: 3000 });
  assert.deepEqual(dimensions.cityGeography, { orders: 3, revenue: 3000 },
    "an order with no city must still be counted, or geography could never reconcile");
  assert.deepEqual(dimensions.pincodeGeography, { orders: 3, revenue: 3000 });
  assert.deepEqual(dimensions.traffic, { orders: 3, revenue: 3000 },
    "and so must an order with no attribution");

  // Named, not just absorbed.
  assert.deepEqual(dimensions.unplaced, { orders: 2, revenue: 2000 },
    "the orders with no city must be reported as such");
  assert.deepEqual(dimensions.unattributed, { orders: 1, revenue: 1000 },
    "and so must the one with no source and no medium");

  // And the month reconciles, with the missing data stated beside the verdict.
  const verdict = judge(
    { orders: 3, countedOrders: 3, revenue: 3000, countedRevenue: 3000 },
    dimensions,
  );
  assert.equal(verdict.commerceOk, true);
  assert.equal(verdict.cityOk, true);
  assert.equal(verdict.trafficOk, true);
  assert.equal(verdict.unplacedOrders, 2);
  assert.equal(verdict.unattributedOrders, 1);
  assert.match(verdict.detail, /all four tables agree/);
  assert.match(verdict.detail, /2 order\(s\) with no city/, "the gap in the data must be on the row");
  assert.match(verdict.detail, /1 with no attribution/);
});

test(`[${ZONE}] a medium without a source is not called unattributed`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // Overstating the gap is its own kind of wrong: an order that arrived on a
  // known medium has attribution, however partial.
  const sql = worker();
  await instance!.exec(`DELETE FROM traffic_daily; DELETE FROM commerce_daily;`);
  await instance!.exec(`
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, orders, revenue) VALUES
      ('2024-09-02', '', 'referral', '', '', 'online store', 4, 400),
      ('2024-09-02', '', '',         '', '', 'online store', 1, 100);
  `);
  const dimensions = await storedDimensions("2024-09-01", "2024-09-30", sql);
  assert.deepEqual(dimensions.unattributed, { orders: 1, revenue: 100 },
    "only the row with neither source nor medium counts as unattributed");
});

test(`[${ZONE}] the cohort is counted and non-cancelled on BOTH sides`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The cohort question, measured.
   *
   * The stored side reads the `_counted` views, which exclude channels nobody
   * approved, and `orders`, which excludes cancellations — they live in
   * `cancelled`. Shopify's side comes from the reconciliation's
   * `countedOrders` / `countedRevenue`, built from the same two rules.
   *
   * Comparing against Shopify's RAW total instead would report every excluded
   * channel and every cancellation as a discrepancy, which is how a month full
   * of Shopify POS orders would look broken when it is correct.
   */
  const sql = worker();
  await instance!.exec(`
    DELETE FROM commerce_daily; DELETE FROM order_geo_daily;
    DELETE FROM geo_daily; DELETE FROM traffic_daily;
  `);
  await instance!.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, cancelled, cancelled_revenue) VALUES
      -- counted, live
      ('2024-10-04', 'shopify', 'online store',  20, 20000, 2, 2000),
      -- an excluded channel, which must not reach either side
      ('2024-10-04', 'shopify', 'shopify pos',    9,  9000, 0,    0),
      -- another source entirely
      ('2024-10-04', 'shiprocket', '',            4,  4000, 0,    0);
    INSERT INTO geo_daily (date, state, city, channel, orders, revenue) VALUES
      ('2024-10-04', 'Delhi', 'New Delhi', 'online store', 20, 20000),
      ('2024-10-04', 'Delhi', 'New Delhi', 'shopify pos',   9,  9000);
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
      ('2024-10-04', 'shopify', 'Delhi', 'New Delhi', '110001', 'online store', 20, 20000),
      ('2024-10-04', 'shopify', 'Delhi', 'New Delhi', '110001', 'shopify pos',   9,  9000);
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, orders, revenue) VALUES
      ('2024-10-04', 'google', 'cpc', 'brand', '/', 'online store', 20, 20000),
      ('2024-10-04', 'google', 'cpc', 'brand', '/', 'shopify pos',   9,  9000);
  `);

  const dimensions = await storedDimensions("2024-10-01", "2024-10-31", sql);
  assert.deepEqual(dimensions.ledger, { orders: 20, revenue: 20000 },
    "the excluded channel, the cancellations and the other source must all be out");
  assert.deepEqual(dimensions.cityGeography, { orders: 20, revenue: 20000 });
  assert.deepEqual(dimensions.pincodeGeography, { orders: 20, revenue: 20000 });
  assert.deepEqual(dimensions.traffic, { orders: 20, revenue: 20000 });

  // Shopify's counted cohort agrees, so the month reconciles.
  assert.equal(judge({ orders: 31, countedOrders: 20, revenue: 31000, countedRevenue: 20000 },
    dimensions).commerceOk, true);

  // And the raw cohort does not, which is what makes the distinction load-bearing.
  assert.equal(judge({ orders: 31, countedOrders: 31, revenue: 31000, countedRevenue: 31000 },
    dimensions).commerceOk, false,
    "measuring against Shopify's raw total would report a correct month as broken");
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

test(`[${ZONE}] the rebuild values and admits orders by the approved rules only`, () => {
  /*
   * The question a historical rebuild has to answer before it is allowed to
   * write three years of figures: does it use the same eligibility policy and
   * the same revenue formula as everything else, or its own?
   *
   * Traced as a chain, because every link is where it could diverge:
   *
   *   worker      CONNECTORS[connector](start, end, options)
   *   registry    commerce -> syncCommerce(start, end, { fence })
   *   sync        channelPolicy(sales_channels WHERE included)
   *   valuation   netOrderValue(order) = grossTotal - refunded
   *   field       grossTotal = totalPriceSet
   *
   * So there is no rebuild-specific path: it runs the same sync the nightly
   * cron runs, reads eligibility from the live table rather than a constant,
   * and values every order through the one definition proven on thirty of
   * thirty real orders.
   */
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const bare = (text: string) => text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");

  // The rebuild has no connector of its own.
  const worker = bare(read("lib/sync/rebuild-worker.ts"));
  assert.match(worker, /CONNECTORS\[connector\]\(start, end, options\)/);
  assert.ok(!/fetchOrders|graphql|totalPriceSet/.test(worker),
    "the worker must not reach Shopify or value an order itself");

  const registry = bare(read("lib/sync/registry.ts"));
  assert.match(registry, /commerce: \(start: string, end: string, options\?: ConnectorOptions\) =>\s*\n?\s*syncCommerce\(/,
    "commerce must resolve to syncCommerce and nothing else");

  // Eligibility comes from the table a person edits, at run time.
  const commerce = bare(read("lib/sync/commerce.ts"));
  assert.match(commerce, /channelPolicy\(\s*\n?\s*\(await salesChannels\(\)\)\.filter\(\(row\) => row\.included\)/,
    "eligibility must be read from sales_channels, not from a code constant");

  // Every valuation goes through the one definition.
  const valuations = (commerce.match(/netOrderValue\(/g) ?? []).length;
  assert.ok(valuations >= 5, `expected the shared definition at every write site, found ${valuations}`);
  assert.ok(!/\.currentTotal\s*-\s*/.test(commerce),
    "the formula that produced negative revenue must not reappear");

  const revenue = bare(read("lib/metrics/revenue.ts"));
  assert.match(revenue, /return order\.grossTotal - \(order\.refunded \?\? 0\);/,
    "net value is the gross total less refunds");
  assert.match(bare(read("lib/connectors/shopify.ts")), /grossTotal: amount\(order\.totalPriceSet\)/,
    "and the gross total is totalPriceSet — the field proven on 30 of 30 orders");
});

test(`[${ZONE}] the progress payload carries the real slice timestamps`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * Needed to PROVE a during-rebuild measurement rather than infer one.
   *
   * These columns were written from the day the table existed and not
   * returned, so the only slice end time a caller could get was its own clock
   * plus the slice's reported duration — which assumes the slice began the
   * instant the request left, ignoring latency and cold start. That is an
   * estimate, and an estimate cannot establish that a benchmark ran while the
   * worker was working. The November pilot's overlap figure was exactly that,
   * and is reported as inconclusive for exactly this reason.
   *
   * With both timestamps on the server's clock, and `generatedAt` on the same
   * clock from the metrics routes, overlap becomes an intersection of two
   * measured intervals.
   */
  const sql = await reset();
  const { job } = await startRebuild({ from: "2023-11", to: "2023-11", client: sql });

  const pending = (await rebuildProgress(job.id, sql)).months[0];
  assert.equal(pending.startedAt, null, "an unclaimed month has not started");
  assert.equal(pending.finishedAt, null);

  const claim = (await claimNextMonth(job.id, sql))!;
  const claimed = (await rebuildProgress(job.id, sql)).months[0];
  assert.ok(claimed.startedAt, "claiming a month must record when");
  assert.equal(claimed.finishedAt, null, "and must not pretend it has finished");
  // Parseable, and unambiguously UTC. Postgres's OF renders "+00", which is
  // not valid ISO 8601: Date.parse returns NaN, and NaN comparisons are
  // silently false — so the overlap would have read as "no overlap" forever.
  assert.ok(!Number.isNaN(Date.parse(claimed.startedAt!)),
    `startedAt must parse as a date, got ${claimed.startedAt}`);
  assert.match(claimed.startedAt!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    `startedAt must be ISO UTC, got ${claimed.startedAt}`);

  await finishMonth(claim, {
    rowsWritten: 10, verified: true,
    commerceOk: true, pincodeOk: true, cityOk: true, trafficOk: true,
    shopifyOrders: 1, shopifyRevenue: 1, storedOrders: 1, storedRevenue: 1,
    unplacedOrders: 0, unattributedOrders: 0, detail: "ok",
  }, sql);

  const done = (await rebuildProgress(job.id, sql)).months[0];
  assert.ok(done.finishedAt, "settling a month must record when");
  assert.ok(!Number.isNaN(Date.parse(done.finishedAt!)));
  assert.ok(Date.parse(done.finishedAt!) >= Date.parse(done.startedAt!),
    "and it cannot have finished before it started");
  // The interval is what a measurement is checked against, so it must be real.
  assert.equal(done.startedAt, claimed.startedAt, "the start time must not move when it settles");
});
