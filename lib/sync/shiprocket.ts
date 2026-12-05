/**
 * Shiprocket's own sync: returns and RTO for the last fourteen days.
 *
 * Shiprocket lists orders a hundred at a time, newest first, at five to eight
 * seconds a page, and its date filters do not narrow the list. Fourteen days is
 * six to eight pages in a normal month and was fifteen at Diwali 2026, which
 * does not fit beside everything else in a sixty-second function. So it runs
 * alone, in a function allowed five minutes.
 *
 * Two phases, in this order on purpose:
 *
 *   1. Read every page. No database row is written and no shared lease is held,
 *      so however long this takes nothing else waits for it. fetchOrders returns
 *      the complete range or throws.
 *   2. Publish, through the same commerce calculation as always. It takes the
 *      commerce lease for the seconds it needs.
 *
 * Any failure leaves the stored rows as they were, and the next firing starts a
 * new read. Nothing is retried here once a write has been attempted.
 */

import * as shiprocket from "@/lib/connectors/shiprocket";
import { shiftDays, today } from "@/lib/metrics/range";
import { syncCommerce } from "./commerce";
import { acquireLease, releaseLease } from "./coordination";

/** Orders turn into returns for days after they are placed, so each is re-read for this long. */
export const SHIPROCKET_DAYS = 14;

/**
 * The function's five minutes, divided.
 *
 * 230 s to read: thirty pages at the slowest rate measured, twice the Diwali
 * peak. The rest is for a retry wait the read may be in when its time ends (up
 * to 30 s), Shopify's fetch (15 s) and the writes.
 */
export const SHIPROCKET_READ_BUDGET_MS = 230_000;
const SHOPIFY_BUDGET_MS = 15_000;

/** Longer than the function can live, so a killed run's lease lapses on its own. */
const LEASE = "shiprocket-sync";
const LEASE_FOR_MINUTES = 6;

/** A page-view refresh can hold the commerce lease for a few seconds. */
const PUBLISH_ATTEMPTS = 3;

export type ShiprocketSyncResult = {
  range: { startDate: string; endDate: string };
  ordersRead: number;
  rowsWritten: number;
  warnings: string[];
  /** Another Shiprocket run is in progress, so this one did nothing. */
  skipped?: boolean;
};

export async function syncShiprocket(
  options: { endDate?: string; readBudgetMs?: number; busyWaitMs?: number } = {},
): Promise<ShiprocketSyncResult> {
  const { endDate = today(), readBudgetMs = SHIPROCKET_READ_BUDGET_MS, busyWaitMs = 5_000 } = options;
  const range = { startDate: shiftDays(endDate, -(SHIPROCKET_DAYS - 1)), endDate };
  if (!shiprocket.configured()) throw new Error("Shiprocket is not configured, so nothing was read.");

  const lease = await acquireLease(LEASE, LEASE_FOR_MINUTES);
  if (!lease) return { range, ordersRead: 0, rowsWritten: 0, warnings: [], skipped: true };
  try {
    const orders = await shiprocket.fetchOrders(
      range.startDate, range.endDate, undefined, AbortSignal.timeout(readBudgetMs),
    );

    for (let attempt = 1; ; attempt++) {
      const published = await syncCommerce(range.startDate, range.endDate, {
        shiprocketOrders: orders, fetchBudgetMs: SHOPIFY_BUDGET_MS,
      });
      // Skipped means the lease was taken and nothing was attempted, which is
      // the only case tried again.
      if (!published.skipped) {
        // Only days Shopify has no figures for were published, if any: without
        // it the offline orders cannot be told apart. Not a complete window, so
        // not a success.
        if (published.officialFailed) {
          throw new Error(
            `Shiprocket was read in full (${orders.length} orders) but Shopify, which says which of them are ` +
            `offline, did not answer. Days that already have Shopify figures were left unchanged.`,
          );
        }
        return { range, ordersRead: orders.length, rowsWritten: published.rowsWritten, warnings: published.warnings };
      }
      if (attempt >= PUBLISH_ATTEMPTS) {
        throw new Error(
          `Shiprocket was read in full (${orders.length} orders) but another sync was writing, so it was ` +
          `not published. The stored rows are unchanged.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, busyWaitMs));
    }
  } finally {
    await releaseLease(lease);
  }
}
