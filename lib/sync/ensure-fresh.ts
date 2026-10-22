/**
 * Keeps the store current without frequent cron jobs.
 *
 * Vercel's Hobby plan allows two cron jobs, daily only — nowhere near enough
 * for a dashboard meant to show today's sales. So freshness is pulled as well
 * as pushed: a read that finds the data behind triggers a short sync.
 *
 * Coordination lives in the database, not in process memory. Every serverless
 * instance has its own memory, so an in-process guard lets ten instances run
 * ten simultaneous syncs against the same rate-limited APIs.
 */

import { getSql } from "@/lib/db/client";
import { syncCommerce } from "./commerce";
import { syncAnalytics } from "./analytics";
import { syncAds } from "./ads";
import { claimSync, releaseSync, isFresh } from "./coordination";
import { shiftDays, today } from "@/lib/metrics/range";

export const FRESHNESS_JOB = "freshness";

/** Days re-fetched on a refresh. Wide enough for platforms that restate. */
const REFRESH_DAYS = 3;

/** How old a successful sync may be before a read triggers another. */
const MAX_AGE_MINUTES = 30;

/** Shortest gap between attempts, before failure backoff multiplies it. */
const MIN_INTERVAL_MINUTES = 10;

/**
 * How long a read waits before serving what it already has.
 *
 * Three seconds, not twenty-five. The sync still runs — it is stored on the
 * instance and continues after this resolves — but the page stops waiting for
 * it. A read that blocks for 25s to avoid showing numbers that are 30 minutes
 * old has the trade backwards: the freshness banner already tells the reader
 * how old the figures are, and a fast stale number beats a slow fresh one.
 *
 * This matters most in the failure case. When a connector is broken the sync
 * cannot succeed no matter how long the read waits, so the full budget was
 * being spent on every single page load to learn nothing.
 */
const MAX_WAIT_MS = 3_000;

/** Deduplicates within one instance; the database handles across them. */
const store = globalThis as typeof globalThis & { __airthFreshInflight?: Promise<void> };

/**
 * Runs the three syncs over a short trailing window.
 *
 * Commerce first: ad attribution reads the orders it writes. The other two are
 * settled together, so one platform being down does not stop the other.
 *
 * Throws if commerce fails, so the caller records a failure and backs off —
 * silently swallowing everything would let a broken connector look healthy.
 */
async function runRefresh(): Promise<void> {
  const endDate = today();
  const startDate = shiftDays(endDate, -(REFRESH_DAYS - 1));

  await syncCommerce(startDate, endDate);

  const results = await Promise.allSettled([
    syncAnalytics(startDate, endDate),
    syncAds(startDate, endDate),
  ]);
  for (const result of results) {
    if (result.status === "rejected") console.error("[freshness]", result.reason);
  }
}

/**
 * Brings the store up to date if it has fallen behind.
 *
 * Never throws, and never blocks longer than MAX_WAIT_MS — a stale number
 * beats a spinner, and beats an error page.
 */
export async function ensureFresh(): Promise<boolean> {
  if (!getSql()) return false;

  // Another request on this instance is already waiting on one.
  if (store.__airthFreshInflight) {
    await Promise.race([store.__airthFreshInflight, new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
    return true;
  }

  if (await isFresh(FRESHNESS_JOB, MAX_AGE_MINUTES)) return false;

  // Atomic across instances: only one caller gets true.
  if (!(await claimSync(FRESHNESS_JOB, MIN_INTERVAL_MINUTES))) return false;

  store.__airthFreshInflight = runRefresh()
    .then(() => releaseSync(FRESHNESS_JOB, true))
    .catch(async (error) => {
      console.error("[freshness] refresh failed:", error);
      await releaseSync(FRESHNESS_JOB, false, error);
    })
    .finally(() => {
      store.__airthFreshInflight = undefined;
    });

  await Promise.race([store.__airthFreshInflight, new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
  return true;
}
