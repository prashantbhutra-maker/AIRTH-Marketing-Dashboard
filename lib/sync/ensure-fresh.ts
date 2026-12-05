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

import { after } from "next/server";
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

/*
 * There is no wait any more.
 *
 * This was twenty-five seconds, then three. Both were the same mistake in
 * different sizes: a read that holds the page back to see whether a sync might
 * finish. The cron runs at 01:30, so the first load of any working day found
 * the data fourteen hours old, took the stale branch, and paid the full budget
 * before a single figure appeared — every morning, for everyone.
 *
 * Three seconds was also the best case. The two coordination queries in front
 * of it are sequential round trips to the database, and if the database is on
 * another continent they cost more than the queries that actually draw the
 * screen.
 *
 * So nothing about the refresh happens on the request path. The page renders
 * from what is stored, `after()` runs the whole decision once the response has
 * been sent, and the client picks up the new figures from the poll it is
 * already making. Nothing is lost except the waiting: the freshness banner
 * already says how old the numbers are, and a sync that fails cannot be made
 * to succeed by watching it.
 */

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
export async function runRefresh(): Promise<boolean> {
  const endDate = today();
  const startDate = shiftDays(endDate, -(REFRESH_DAYS - 1));

  const commerce = await syncCommerce(startDate, endDate);
  // Another writer holds the lease. Not a success — nothing was fetched — and
  // not a failure either: recording one would back the next attempt off
  // progressively, so a long backfill would push the dashboard's own refresh
  // out past an hour for no reason.
  if (commerce.skipped) return false;

  const results = await Promise.allSettled([
    syncAnalytics(startDate, endDate),
    syncAds(startDate, endDate),
  ]);
  for (const result of results) {
    if (result.status === "rejected") console.error("[freshness]", result.reason);
  }
  // Shopify did not answer, so its orders, revenue and cities were left as they
  // were. Recorded as a failure, after GA4 and Meta have had their turn, so the
  // dashboard says how old the figures are instead of presenting them as fresh.
  if (commerce.officialFailed) {
    throw new Error("Shopify could not be read, so orders, revenue and cities were not refreshed.");
  }
  return true;
}

/**
 * Brings the store up to date if it has fallen behind, after the response.
 *
 * Returns nothing and blocks nothing. Every check it makes — including the two
 * coordination queries that decide whether to sync at all — happens once the
 * page has already been sent.
 *
 * `after()` rather than a bare floating promise, and that distinction is the
 * whole safety of this change. A serverless function may be frozen the moment
 * it responds, and syncCommerce deletes a date range before rewriting it: a
 * sync killed between the delete and the write destroys the day it was meant
 * to refresh. `after()` is Next's contract that the platform keeps the
 * function alive until this settles.
 */
export function scheduleRefresh(): void {
  if (!getSql()) return;

  // after() is only valid inside a request. Today the one caller is a route
  // handler, but a throw here would take down the page this exists to speed
  // up — a refresh that does not get scheduled is a far smaller problem than
  // an Overview that will not load.
  try {
    schedule();
  } catch (error) {
    console.error("[freshness] could not schedule a refresh:", error);
  }
}

function schedule(): void {
  after(async () => {
    try {
      // Another request on this instance already started one.
      if (store.__airthFreshInflight) return;
      if (await isFresh(FRESHNESS_JOB, MAX_AGE_MINUTES)) return;

      // Atomic across instances: only one caller gets true.
      if (!(await claimSync(FRESHNESS_JOB, MIN_INTERVAL_MINUTES))) return;

      store.__airthFreshInflight = runRefresh()
        .then((did) => (did ? releaseSync(FRESHNESS_JOB, true) : undefined))
        .catch(async (error) => {
          console.error("[freshness] refresh failed:", error);
          await releaseSync(FRESHNESS_JOB, false, error);
        })
        .finally(() => {
          store.__airthFreshInflight = undefined;
        });

      await store.__airthFreshInflight;
    } catch (error) {
      // Nothing here may escape: this runs after the response, so a throw
      // cannot be reported to anyone and would only mark the invocation failed.
      console.error("[freshness]", error);
    }
  });
}
