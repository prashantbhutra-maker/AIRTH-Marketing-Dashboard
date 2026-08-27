/**
 * Keeps the store current without relying on frequent cron jobs.
 *
 * Vercel's Hobby plan allows two cron jobs, daily only — nowhere near enough
 * for a dashboard that should show today's sales. So freshness is pulled rather
 * than pushed: when a read finds the data behind, it triggers a short sync and
 * waits briefly for it.
 *
 * Three properties make that safe to do on a read path:
 *
 *  - Deduplicated. One refresh runs at a time per instance, so ten people
 *    opening the dashboard at once cause one sync, not ten.
 *  - Bounded. Only a few trailing days are re-fetched, so a refresh is seconds
 *    rather than the minutes a full backfill takes.
 *  - Non-fatal. If the refresh is slow or fails, the read returns the data it
 *    already has. A stale number beats a spinner, and beats an error page.
 */

import { getSql } from "@/lib/db/client";
import { syncCommerce } from "./commerce";
import { syncAnalytics } from "./analytics";
import { syncAds } from "./ads";
import { shiftDays, today } from "@/lib/metrics/range";

/** Days re-fetched on an automatic refresh. Wide enough for late restatement. */
const REFRESH_DAYS = 3;

/** How stale the data must be before a read triggers a sync. */
const STALE_AFTER_MS = 30 * 60 * 1000;

/** How long a read will wait before giving up and serving what it has. */
const MAX_WAIT_MS = 25_000;

const store = globalThis as typeof globalThis & {
  __airthFreshness?: { inflight?: Promise<void>; lastAttempt?: number; lastSuccess?: number };
};

function state() {
  store.__airthFreshness ??= {};
  return store.__airthFreshness;
}

/** Latest date present across the tables the dashboard reads. */
async function latestDataDate(): Promise<string | null> {
  const sql = getSql();
  if (!sql) return null;
  try {
    const rows = await sql`
      SELECT GREATEST(
        COALESCE((SELECT MAX(date) FROM commerce_daily), '1970-01-01'::date),
        COALESCE((SELECT MAX(date) FROM platform_daily), '1970-01-01'::date)
      ) AS latest`;
    const value = rows[0]?.latest;
    if (!value) return null;
    return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
  } catch {
    return null;
  }
}

/**
 * Runs the three syncs over a short trailing window.
 *
 * Settled rather than awaited together: one platform being down must not stop
 * the others from updating. Commerce runs first because ad attribution reads
 * the orders it writes.
 */
async function refresh(): Promise<void> {
  const endDate = today();
  const startDate = shiftDays(endDate, -(REFRESH_DAYS - 1));

  await syncCommerce(startDate, endDate).catch((error) =>
    console.error("[freshness] commerce:", error),
  );
  await Promise.allSettled([
    syncAnalytics(startDate, endDate).catch((error) => console.error("[freshness] analytics:", error)),
    syncAds(startDate, endDate).catch((error) => console.error("[freshness] ads:", error)),
  ]);
}

/**
 * Brings the store up to date if it has fallen behind, then returns.
 *
 * Returns whether a refresh actually completed, so a caller can decide to
 * re-read. Never throws.
 */
export async function ensureFresh(): Promise<boolean> {
  const sql = getSql();
  if (!sql) return false;

  const current = state();

  // Someone else is already refreshing — wait for that rather than starting
  // a second one.
  if (current.inflight) {
    await Promise.race([current.inflight, new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
    return true;
  }

  // Back off after any attempt, successful or not. Without this a platform
  // outage means every single page load retries a failing sync.
  if (current.lastAttempt && Date.now() - current.lastAttempt < STALE_AFTER_MS) return false;

  const latest = await latestDataDate();
  const yesterday = shiftDays(today(), -1);
  // Today's own row is expected to be incomplete, so the bar is "has yesterday
  // landed" rather than "has today".
  if (latest && latest >= yesterday) return false;

  current.lastAttempt = Date.now();
  current.inflight = refresh()
    .then(() => {
      current.lastSuccess = Date.now();
    })
    .catch((error) => {
      console.error("[freshness] refresh failed:", error);
    })
    .finally(() => {
      current.inflight = undefined;
    });

  // Wait, but never long enough to time the function out.
  await Promise.race([current.inflight, new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
  return true;
}
