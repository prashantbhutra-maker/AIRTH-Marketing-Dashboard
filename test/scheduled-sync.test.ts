/**
 * The scheduled sync's own record, and the deadline that keeps it alive.
 *
 * Between 12 and 27 November 2026 no scheduled run completed. Each one was
 * stopped inside the commerce step — the Shiprocket page walk had outgrown the
 * sixty-second function once Diwali volume arrived — so nothing after that
 * step ran, the row for the step stayed 'running', and the health screen,
 * which measures where data lands, read "delivering" throughout because the
 * dashboard's own page-view refresh kept the tables fresh. Seven consecutive
 * days ended with no row in any table.
 *
 * These tests pin three things: a killed run is read as killed; the schedule
 * has a heartbeat of its own that a page view cannot fake; and the fetch that
 * killed it now has a deadline that fits inside the function.
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { SqlClient } from "@/lib/db/client";
import {
  latestSyncRuns, scheduleHealth, succeededWithin,
  TERMINATED_AFTER_MINUTES, SCHEDULE_MAX_AGE_HOURS, SCHEDULED_CONNECTORS,
} from "@/lib/db/client";
import { describeSyncRun } from "@/lib/sources/postgres";
import { settleWithDeadlines } from "@/lib/sync/deadline";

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

const reset = async () => instance!.exec("DELETE FROM sync_runs");

// ===========================================================================
// 1. A killed run is read as killed
// ===========================================================================

test(`[${ZONE}] a run still 'running' long after any function could live is reported as terminated`, async (t) => {
  if (skipIfUnavailable(t)) return;
  await reset();
  // Production on 27 November 2026: the commerce step started at 08:05 UTC and
  // never reported; analytics last completed fifteen days earlier.
  await instance!.exec(`
    INSERT INTO sync_runs (connector, status, started_at, finished_at, rows_written) VALUES
      ('commerce',  'running', now() - interval '20 minutes', NULL, 0),
      ('analytics', 'ok',      now() - interval '15 days', now() - interval '15 days' + interval '40 seconds', 1711)
  `);
  const runs = await latestSyncRuns(adapt(instance!));
  const commerce = runs.find((run) => run.connector === "commerce")!;
  const analytics = runs.find((run) => run.connector === "analytics")!;
  assert.equal(commerce.status, "running", "the row itself is left exactly as the kill left it");
  assert.equal(commerce.terminated, true, "and is read as a run that was stopped");
  assert.equal(analytics.terminated, false);

  const described = describeSyncRun(commerce);
  assert.equal(described.available, false);
  assert.match(described.sheet ?? "", /Did not finish/, "the reader is told what happened");
  assert.match(described.sheet ?? "", /stopped before it could/, "and why nothing was recorded");
  assert.equal(describeSyncRun(analytics).available, true);
  assert.equal(describeSyncRun(analytics).sheet, undefined, "a clean run carries no note");
});

test(`[${ZONE}] a run that started a minute ago is just running`, async (t) => {
  if (skipIfUnavailable(t)) return;
  await reset();
  await instance!.exec(`INSERT INTO sync_runs (connector, status, started_at) VALUES ('commerce', 'running', now() - interval '1 minute')`);
  const [run] = await latestSyncRuns(adapt(instance!));
  assert.equal(run.terminated, false, `only after ${TERMINATED_AFTER_MINUTES} minutes is 'running' read as killed`);
  assert.match(describeSyncRun(run).sheet ?? "", /Running since/);
  assert.equal((await scheduleHealth(adapt(instance!))).lastStatus, "running");
});

// ===========================================================================
// 2. The schedule's own heartbeat
// ===========================================================================

test(`[${ZONE}] the schedule reads as stale and terminated when its last run was killed fifteen days after its last completion`, async (t) => {
  if (skipIfUnavailable(t)) return;
  await reset();
  await instance!.exec(`
    INSERT INTO sync_runs (connector, status, started_at, finished_at, rows_written) VALUES
      ('analytics', 'ok',      now() - interval '15 days', now() - interval '15 days' + interval '40 seconds', 1711),
      ('ads',       'ok',      now() - interval '15 days', now() - interval '15 days' + interval '41 seconds', 121),
      ('commerce',  'running', now() - interval '8 hours', NULL, 0),
      -- A page-view refresh writes no sync_runs row, and a rebuild records
      -- under its own name: neither may make the schedule look alive.
      ('rebuild:commerce', 'ok', now() - interval '1 hour', now() - interval '59 minutes', 267)
  `);
  const health = await scheduleHealth(adapt(instance!));
  assert.equal(health.lastStatus, "terminated");
  assert.equal(health.stale, true);
  assert.ok((health.hoursSinceCompleted ?? 0) > 24 * 14, `last completed ${health.hoursSinceCompleted}h ago`);
  assert.ok(health.lastStartedAt, "the killed run's start is reported");
  assert.ok(!SCHEDULED_CONNECTORS.includes("rebuild:commerce" as never), "a rebuild is not the schedule");
});

test(`[${ZONE}] once the schedule completes again, it says so`, async (t) => {
  if (skipIfUnavailable(t)) return;
  await reset();
  await instance!.exec(`
    INSERT INTO sync_runs (connector, status, started_at, finished_at, rows_written) VALUES
      ('commerce',  'ok', now() - interval '3 hours', now() - interval '3 hours' + interval '45 seconds', 320),
      ('shiprocket','failed', now() - interval '3 hours' + interval '46 seconds', now() - interval '3 hours' + interval '46 seconds', 0),
      ('analytics', 'ok', now() - interval '3 hours' + interval '47 seconds', now() - interval '3 hours' + interval '52 seconds', 90)
  `);
  const health = await scheduleHealth(adapt(instance!));
  assert.equal(health.lastStatus, "ok");
  assert.equal(health.stale, false);
  assert.ok((health.hoursSinceCompleted ?? 99) < 3.5 && (health.hoursSinceCompleted ?? 0) > 2.5);
  assert.ok(SCHEDULE_MAX_AGE_HOURS >= 26, "two firings a day, the first 22–26 hours after the previous day's");
});

test(`[${ZONE}] with no scheduled run ever recorded the schedule is stale, not silently fine`, async (t) => {
  if (skipIfUnavailable(t)) return;
  await reset();
  const health = await scheduleHealth(adapt(instance!));
  assert.deepEqual(health, {
    lastCompletedAt: null, hoursSinceCompleted: null, lastStartedAt: null, lastStatus: "none", stale: true,
  });
});

// ===========================================================================
// 3. A killed run never blocks the next one
// ===========================================================================

test(`[${ZONE}] a killed run does not count as a recent success, so the next firing runs the step again`, async (t) => {
  if (skipIfUnavailable(t)) return;
  await reset();
  await instance!.exec(`
    INSERT INTO sync_runs (connector, status, started_at) VALUES
      ('commerce', 'running', now() - interval '6 hours'),
      ('commerce', 'running', now() - interval '12 hours')
  `);
  assert.equal(await succeededWithin("commerce", 12, adapt(instance!)), false,
    "the gate looks for a completed 'ok', which a killed run never is");
  // And the lease a killed run was holding expires on its own: that is the
  // existing LEASE_MINUTES behaviour, measured in rebuild-does-not-block.test.ts.
});

// ===========================================================================
// 4. The deadline, and that it fits
// ===========================================================================

test(`[${ZONE}] the scheduled run gives the commerce fetch a deadline that fits inside the function`, () => {
  const cron = read("app/api/cron/all/route.ts");
  const num = (name: string) => {
    const match = new RegExp(`const ${name} = ([\\d_]+);`).exec(cron);
    assert.ok(match, `${name} is a plain number`);
    return Number(match![1].replace(/_/g, ""));
  };
  const limit = num("CRON_LIMIT_MS");
  const margin = num("CRON_MARGIN_MS");
  const allowance = num("AFTER_FETCH_ALLOWANCE_MS");
  assert.match(cron, /const COMMERCE_FETCH_BUDGET_MS = CRON_LIMIT_MS - CRON_MARGIN_MS - AFTER_FETCH_ALLOWANCE_MS;/,
    "the budget is what the limit leaves after the margin and the rest of the run, not a number on its own");
  assert.equal(limit - margin - allowance, 30_000, "which is thirty seconds today");
  // The work after the fetches measured under ten seconds before Diwali; the
  // allowance must stay well above that, and the budget must stay positive.
  assert.ok(allowance >= 20_000, `the allowance for everything after the fetch is ${allowance}ms`);
  assert.ok(limit - margin - allowance >= 20_000, "and the fetch budget is still worth having");
  assert.match(cron, /syncCommerce\(commerceStart, endDate, \{ fetchBudgetMs: COMMERCE_FETCH_BUDGET_MS \}\)/,
    "the scheduled run is the caller that passes it");

  const commerce = read("lib/sync/commerce.ts");
  assert.match(commerce, /await settleWithDeadlines\(\s*fetchBudgetMs,/, "each fetch runs under its own deadline");
  assert.match(commerce, /shiprocket\.fetchOrders\(startDate, endDate, undefined, signal\)/, "Shiprocket's walk is bounded");
  assert.match(commerce, /shopify\.fetchOrders\(startDate, endDate, \{ signal \}\)/, "and so is Shopify's fetch");
  // Shiprocket failing is a value, never a throw, and only its own work is skipped.
  assert.match(commerce, /const officialFailed = shopifyResult\.status === "rejected";/, "only Shopify's failure degrades the run");
  assert.match(commerce, /shiprocketError:/, "Shiprocket's failure is reported in the result");
  assert.ok((commerce.match(/if \(shiprocketResult\.status === "fulfilled"\)/g) ?? []).length >= 2,
    "Shiprocket's clear and its geography write are both guarded by its own success, so a timeout leaves its rows as they were");

  const shiprocket = read("lib/connectors/shiprocket.ts");
  const walk = shiprocket.slice(shiprocket.indexOf("export async function fetchOrders"), shiprocket.indexOf("function outOfTime"));
  assert.match(walk, /retryOn: \[403\],\s*signal,/, "every page request carries the deadline");
  assert.match(walk, /\}\),\s*signal,\s*\);/, "and so does the sign-in it may need first");
  assert.equal((walk.match(/if \(signal\?\.aborted\) throw outOfTime\(page - 1, startDate\);/g) ?? []).length, 2,
    "the deadline is checked before each page and when a request is cut off");
  assert.match(walk, /if \(signal\?\.aborted\) throw outOfTime\(page, startDate\);/, "and after the pause between pages");
  assert.match(shiprocket, /did not finish within the time allowed/, "the failure says what it is");
  // A sign-in cut off by the deadline must not count as a rejected password:
  // three of those would pause Shiprocket for half an hour.
  assert.match(shiprocket, /async function login\(force = false, signal\?: AbortSignal\)/);
  const login = shiprocket.slice(shiprocket.indexOf("async function login("), shiprocket.indexOf("type ShiprocketOrder"));
  assert.match(login, /if \(signal\?\.aborted\) throw error;\s*\/\/ A rejected login counts/,
    "an aborted sign-in is rethrown before the failure is recorded");

  const shopify = read("lib/connectors/shopify.ts");
  assert.match(shopify, /graphql\(\{ cursor, search \}, ORDERS_QUERY, options\.signal\)/, "Shopify's pages carry it too");
});

/** A fetch that ends only when its deadline tells it to — Shiprocket on a busy fortnight. */
const untilAborted = (label: string) => (signal?: AbortSignal) => new Promise<never>((_, reject) => {
  signal?.addEventListener("abort", () => reject(new Error(`${label} stopped by its deadline`)), { once: true });
});

test(`[${ZONE}] a Shiprocket deadline does not touch Shopify's result, nor the reverse`, async () => {
  const started = Date.now();
  const [shiprocket, shopify] = await settleWithDeadlines(60, untilAborted("Shiprocket"), async () => ["#1", "#2"]);
  assert.equal(shopify.status, "fulfilled", "Shopify's work stands");
  assert.deepEqual((shopify as PromiseFulfilledResult<string[]>).value, ["#1", "#2"]);
  assert.equal(shiprocket.status, "rejected", "Shiprocket's overrun is Shiprocket's failure");
  assert.match(String((shiprocket as PromiseRejectedResult).reason), /Shiprocket stopped by its deadline/);
  assert.ok(Date.now() - started < 2_000, "and the phase ends at the deadline, not at the function's death");

  const [quickShiprocket, slowShopify] = await settleWithDeadlines(60, async () => [1], untilAborted("Shopify"));
  assert.equal(quickShiprocket.status, "fulfilled");
  assert.equal(slowShopify.status, "rejected", "the same holds the other way round");
});

test(`[${ZONE}] each fetch gets a signal of its own, and none at all without a budget`, async () => {
  const seen: Array<AbortSignal | undefined> = [];
  await settleWithDeadlines(1_000, async (signal) => { seen.push(signal); }, async (signal) => { seen.push(signal); });
  assert.ok(seen[0] instanceof AbortSignal && seen[1] instanceof AbortSignal);
  assert.notEqual(seen[0], seen[1], "aborting one cannot abort the other");
  const none: Array<AbortSignal | undefined> = [];
  await settleWithDeadlines(undefined, async (signal) => { none.push(signal); }, async (signal) => { none.push(signal); });
  assert.deepEqual(none, [undefined, undefined], "a backfill or rebuild month runs unbounded, as before");
});

test(`[${ZONE}] a Shiprocket failure inside a successful commerce run is recorded under its own name`, () => {
  const cron = read("app/api/cron/all/route.ts");
  assert.match(cron, /recordSync\("shiprocket", async \(\) => \{ throw new Error\(reason\); \}\)/,
    "a failed Shiprocket fetch leaves a 'failed' shiprocket row");
  assert.match(cron, /recordSync\("shiprocket", async \(\) => \(\{ result: undefined, rowsWritten/,
    "and a successful one leaves an 'ok' row");
  assert.match(cron, /if \(commerce && !skipped\.has\("commerce"\)\)/, "only when the commerce step actually ran");
});
