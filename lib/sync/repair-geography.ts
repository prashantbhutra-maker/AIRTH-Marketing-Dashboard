/**
 * Repairs a date range whose geography has drifted from the ledger.
 *
 * order_geo_daily holds one row per pincode per day, so an order that stops
 * qualifying leaves its row behind. Every fix for that has been a code fix
 * plus "now go and re-run the backfill", which is a poor answer once and an
 * insulting one four times — especially since a re-sync run before the fix
 * deployed looks identical to one run after.
 *
 * So the page repairs itself. When the geography total disagrees with the
 * commerce ledger for the range being viewed, that range is re-synced in the
 * background and the screen says so.
 *
 * Deliberately narrow:
 *
 *   - Only on a detected disagreement, never speculatively. A page view must
 *     not re-sync a range that is already correct.
 *   - Only for ranges short enough to finish inside a request budget. A
 *     two-year window would time out halfway and leave a partial repair,
 *     which is worse than the drift it was fixing.
 *   - Claimed in the database, so ten open tabs produce one repair rather
 *     than ten simultaneous Shopify crawls.
 */

import { getSql } from "@/lib/db/client";
import { claimSync, releaseSync } from "./coordination";
import { syncCommerce } from "./commerce";

/** Longest range repaired on sight. Beyond this, Maintenance is the right tool. */
const MAX_REPAIR_DAYS = 62;

/** Floor between repairs of the same range, so a failing one is not retried every view. */
const MIN_INTERVAL_MINUTES = 5;

/** The read never waits for the crawl; it just starts it. */
const MAX_WAIT_MS = 1_000;

const store = globalThis as typeof globalThis & { __airthRepairInflight?: Promise<void> };

function daysBetween(start: string, end: string): number {
  const [y1, m1, d1] = start.split("-").map(Number);
  const [y2, m2, d2] = end.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000) + 1;
}

export type RepairOutcome = "started" | "in-progress" | "too-wide" | "throttled" | "unavailable";

/**
 * Starts a repair of this range, if one is warranted and allowed.
 *
 * Never throws and never blocks for long. A failed repair leaves the warning
 * on screen, which is the correct outcome — the figures are still wrong and
 * the reader should still know.
 */
export async function repairGeography(start: string, end: string): Promise<RepairOutcome> {
  if (!getSql() || !start || !end) return "unavailable";

  const span = daysBetween(start, end);
  if (!Number.isFinite(span) || span < 1) return "unavailable";
  if (span > MAX_REPAIR_DAYS) return "too-wide";

  if (store.__airthRepairInflight) return "in-progress";

  // Keyed on the range, so repairing October does not block repairing September.
  const job = `repair-geography:${start}:${end}`;
  if (!(await claimSync(job, MIN_INTERVAL_MINUTES))) return "throttled";

  store.__airthRepairInflight = syncCommerce(start, end)
    // A skipped repair is not a completed one. Releasing it as successful
    // would reset the failure count and record a success for work that never
    // ran, while the drift it was called for is still there.
    .then((outcome) => (outcome.skipped ? undefined : releaseSync(job, true)))
    .catch(async (error) => {
      console.error("[repair-geography]", error);
      await releaseSync(job, false, error);
    })
    .finally(() => {
      store.__airthRepairInflight = undefined;
    });

  await Promise.race([store.__airthRepairInflight, new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
  return "started";
}
