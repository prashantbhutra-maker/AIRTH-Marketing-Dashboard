/**
 * The rebuild runs for half an hour. The dashboard must not notice.
 *
 * A historical rebuild holds the commerce lease while it fetches a month —
 * tens of seconds at a time, for thirty-odd months. If a page view waited on
 * that lease, opening the dashboard during a rebuild would hang; if the
 * scheduled sync waited on it, a day of fresh data would be lost to a one-time
 * catch-up. Neither does, and this file is where that is true rather than
 * hoped.
 *
 * Four independent reasons, each asserted:
 *
 *   1. A read takes no lease at all. The dashboard's queries are aggregates
 *      over daily tables and touch no coordination state.
 *   2. The lease is a conditional UPDATE, so a caller that cannot have it is
 *      told so immediately. Nothing anywhere waits for a lease.
 *   3. The freshness refresh is not on the request path. It runs in `after()`,
 *      so the page is already sent before anything about syncing is decided.
 *   4. A sync that could not take the lease is recorded as neither success nor
 *      failure, so a long rebuild cannot back the dashboard's own refresh off
 *      progressively.
 *
 * Postgres supplies the fifth for free: a reader does not block on the
 * rebuild's row writes, because MVCC gives it the snapshot from before the
 * transaction. That one is the database's guarantee, not this codebase's, so
 * it is stated rather than tested.
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { SqlClient } from "@/lib/db/client";
import { acquireLease, releaseLease, LEASE_MINUTES } from "@/lib/sync/coordination";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

type Instance = {
  exec(statement: string): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

let instance: Instance | null = null;
let unavailable = "";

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

const skipIfUnavailable = (t: { skip(reason: string): void }) =>
  unavailable ? (t.skip(`PGlite unavailable: ${unavailable}`), true) : false;

// ===========================================================================
// 2. A lease that is held is refused at once, never waited for
// ===========================================================================

test(`[${ZONE}] a held lease is refused immediately, not waited for`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = adapt(instance!);
  await instance!.exec("DELETE FROM sync_state");

  // The rebuild takes it, for the length of a real month's fetch.
  const held = await acquireLease("commerce-write", LEASE_MINUTES, sql);
  assert.ok(held, "the first caller must get it");

  // A dashboard-triggered refresh arrives while it is held. It must come back
  // at once with nothing, rather than blocking for the rest of the lease.
  const began = Date.now();
  const second = await acquireLease("commerce-write", LEASE_MINUTES, sql);
  const waited = Date.now() - began;

  assert.equal(second, null, "a second caller must be refused");
  assert.ok(waited < 1_000, `it must not wait: took ${waited}ms`);
  // The point of the number: the lease is five minutes, so a blocking
  // implementation would have cost three hundred seconds here.
  assert.ok(LEASE_MINUTES * 60_000 > 60_000,
    "the lease outlasts an invocation, which is exactly why it must never be waited for");

  await releaseLease(held, sql);
  const third = await acquireLease("commerce-write", LEASE_MINUTES, sql);
  assert.ok(third, "and it is available again once released");
});

test(`[${ZONE}] the dashboard's own read still runs while the lease is held`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = adapt(instance!);
  await instance!.exec("DELETE FROM sync_state; DELETE FROM commerce_daily;");
  await instance!.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue)
    VALUES (CURRENT_DATE, 'shopify', 'online store', 12, 48000);
  `);

  const held = await acquireLease("commerce-write", LEASE_MINUTES, sql);
  assert.ok(held);

  // The same shape the Overview reads: an aggregate over the daily view.
  const began = Date.now();
  const rows = await instance!.query(
    `SELECT date, orders, revenue FROM daily_rollup WHERE date >= CURRENT_DATE - 7 ORDER BY date`,
  );
  const took = Date.now() - began;

  assert.equal(rows.rows.length, 1, "the read must return the day");
  assert.ok(took < 1_000, `a read must not wait on a writer's lease: took ${took}ms`);
  await releaseLease(held, sql);
});

// ===========================================================================
// 1, 3 and 4. Structural: where the waiting would have to be, there is none
// ===========================================================================

test(`[${ZONE}] no dashboard read touches a lease or a sync`, () => {
  // If a read ever coordinated, it would acquire the thing a rebuild holds —
  // and the dashboard's speed would become a function of whether a rebuild is
  // running. Enumerated over the whole read layer rather than spot-checked.
  const offenders: string[] = [];
  for (const file of ["lib/sources/postgres.ts", "lib/metrics/range.ts", "lib/dashboard/range.ts"]) {
    const code = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
    for (const forbidden of ["acquireLease", "claimSync", "releaseLease", "syncCommerce"]) {
      if (new RegExp(`\\b${forbidden}\\s*\\(`).test(code)) offenders.push(`${file}: ${forbidden}`);
    }
  }
  assert.deepEqual(offenders, [],
    `a read must not coordinate with a writer:\n  ${offenders.join("\n  ")}`);
});

test(`[${ZONE}] nothing about refreshing happens on the request path`, () => {
  /*
   * This was twenty-five seconds, then three, and both were the same mistake:
   * a read holding the page back to see whether a sync might finish. It is
   * zero now, and that has to stay zero — a rebuild makes every refresh a
   * skipped one, so any waiting here would be waiting for nothing.
   */
  const fresh = read("lib/sync/ensure-fresh.ts");
  assert.match(fresh, /export function scheduleRefresh\(\): void/,
    "the entry point must return nothing, so a caller cannot await it");
  assert.match(fresh, /function schedule\(\): void \{\s*\n\s*after\(async \(\) => \{/,
    "every decision must be inside after(), including the coordination queries");

  // The freshness checks must be INSIDE the after() callback, not before it.
  const afterAt = fresh.indexOf("after(async () => {");
  for (const call of ["isFresh(", "claimSync(", "runRefresh("]) {
    const at = fresh.indexOf(call, fresh.indexOf("function schedule"));
    assert.ok(at > afterAt, `${call} must run after the response, not on the request path`);
  }
  // And no waiting constant has crept back.
  assert.ok(!/setTimeout\(|await new Promise\(/.test(
    fresh.slice(fresh.indexOf("export function scheduleRefresh")),
  ), "no delay may be reintroduced on the refresh path");
});

test(`[${ZONE}] a rebuild cannot back the dashboard's refresh off`, () => {
  // syncCommerce returns skipped when the rebuild holds the lease. Recording
  // that as a failure would multiply the backoff, so a half-hour rebuild would
  // push the dashboard's own refresh out past an hour — the data would go
  // stale because a catch-up was running, which is precisely backwards.
  const fresh = read("lib/sync/ensure-fresh.ts");
  assert.match(fresh, /if \(commerce\.skipped\) return false;/,
    "a skipped sync must be neither success nor failure");
  assert.match(fresh, /a long backfill would push the dashboard's own refresh/,
    "with the reason recorded where the next person will read it");

  // The scheduled cron must treat it the same way.
  const cron = read("app/api/cron/all/route.ts");
  assert.match(cron, /if \(result\?\.skipped\)/, "the cron must recognise a skipped sync");
  assert.match(cron, /skipped: true/, "and record no run for it");
});

test(`[${ZONE}] the rebuild never runs on a page request`, () => {
  /*
   * The slice is thirty to sixty seconds of fetching. It may be reached by the
   * worker endpoint, by the scheduled cron, or by the Maintenance screen
   * pressing a button — and by nothing a reader's page load goes through.
   */
  const offenders: string[] = [];
  for (const file of [
    "lib/sync/ensure-fresh.ts",
    "lib/sources/postgres.ts",
    "app/api/metrics/daily/route.ts",
    "app/api/metrics/realtime/route.ts",
  ]) {
    const code = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
    for (const forbidden of ["runRebuildSlice", "claimNextMonth", "startRebuild"]) {
      if (new RegExp(`\\b${forbidden}\\s*\\(`).test(code)) offenders.push(`${file}: ${forbidden}`);
    }
  }
  assert.deepEqual(offenders, [],
    `the rebuild must not be reachable from a read path:\n  ${offenders.join("\n  ")}`);

  // And it IS reachable from the three places it should be.
  assert.match(read("app/api/admin/rebuild/tick/route.ts"), /runRebuildSlice\(/);
  assert.match(read("app/api/cron/all/route.ts"), /runRebuildSlice\(/);
  assert.match(read("app/api/admin/rebuild/route.ts"), /startRebuild\(/);
});

// ===========================================================================
// What the dashboard's cost actually scales with
// ===========================================================================

test(`[${ZONE}] the dashboard reads daily aggregates, never an order list`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * Why restoring eleven more months of history cannot make the dashboard
   * slow in proportion to the orders it adds.
   *
   * Every screen reads a table whose grain is a day and a few dimensions.
   * Nothing reads orders. So the cost grows with DAYS and with the cardinality
   * of city, pincode and campaign — not with the number of orders those days
   * contain. A month with four hundred orders and a month with four thousand
   * cost the same to display.
   *
   * Asserted both ways: no read names a per-order source, and a day's cost is
   * flat in the orders it holds.
   */
  const reads = read("lib/sources/postgres.ts");
  for (const table of ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily", "daily_rollup"]) {
    assert.ok(reads.includes(table), `${table} must be among what the dashboard reads`);
  }
  // There is no per-order table in the schema at all, which is the real reason.
  const schema = read("lib/db/schema.sql");
  for (const perOrder of ["CREATE TABLE IF NOT EXISTS orders", "CREATE TABLE IF NOT EXISTS shopify_orders"]) {
    assert.ok(!schema.includes(perOrder),
      `${perOrder} would make the dashboard's cost grow with order count`);
  }

  // Measured: the same day, with a hundred times the orders on it, is the same
  // number of rows to read.
  const sqlRows = async () => Number((await instance!.query(
    `SELECT count(*)::int AS n FROM daily_rollup WHERE date = CURRENT_DATE`,
  )).rows[0].n);
  await instance!.exec("DELETE FROM commerce_daily");
  await instance!.exec(`INSERT INTO commerce_daily (date, source, channel, orders, revenue)
                        VALUES (CURRENT_DATE, 'shopify', 'online store', 12, 48000)`);
  const small = await sqlRows();
  await instance!.exec(`UPDATE commerce_daily SET orders = 1200, revenue = 4800000
                        WHERE date = CURRENT_DATE`);
  const large = await sqlRows();
  assert.equal(small, 1);
  assert.equal(large, small, "a hundred times the orders is still one row to read");
});
