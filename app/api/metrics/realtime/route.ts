/**
 * Live counters — active users and the checkout funnel.
 *
 * Polled every ten seconds, so this route must be fast and must never depend on
 * a slow upstream. The order below is deliberate and was learned the hard way:
 * the snapshot table is refreshed and read FIRST, and the Apps Script fallback
 * is only reached when there is no database at all.
 *
 * Reading Apps Script first meant an empty snapshot table sent every poll to a
 * 16-second upstream call inside a 10-second function limit — so the endpoint
 * failed continuously and the dashboard showed "last refresh failed" forever.
 */

import { NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { databaseConfigured } from "@/lib/db/client";
import { syncRealtime } from "@/lib/sync/analytics";
import * as postgres from "@/lib/sources/postgres";

export const dynamic = "force-dynamic";
/** Hobby allows up to 60s; the default 10 is too tight for a cold start plus a refresh. */
export const maxDuration = 60;

/** Refresh once the snapshot is older than this. GA4 realtime is a 30-minute window. */
const STALE_AFTER_MS = 45_000;

const store = globalThis as typeof globalThis & {
  __airthRealtimeRefresh?: Promise<unknown>;
  __airthRealtimeNextAttempt?: number;
};

/**
 * Refreshes the snapshot, at most one refresh at a time across the instance.
 *
 * Without the in-flight guard, ten simultaneous pollers become ten upstream
 * calls — the stampede that exhausted the quota in the first place.
 */
async function refreshSnapshot(): Promise<void> {
  if (store.__airthRealtimeRefresh) {
    await store.__airthRealtimeRefresh;
    return;
  }
  if (store.__airthRealtimeNextAttempt && Date.now() < store.__airthRealtimeNextAttempt) return;

  store.__airthRealtimeRefresh = syncRealtime()
    .catch((error) => {
      console.error("[realtime] refresh failed:", error);
      // Back off after a failure rather than retrying on every poll.
      store.__airthRealtimeNextAttempt = Date.now() + 60_000;
    })
    .finally(() => {
      store.__airthRealtimeRefresh = undefined;
    });

  await store.__airthRealtimeRefresh;
}

export async function GET() {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    if (databaseConfigured()) {
      // Read the stored snapshot directly — never the Apps Script fallback,
      // which is far too slow for a ten-second poll.
      // `snapshot` is reassigned after a refresh; `lastSyncAt` is not, because
      // a refresh of the live counters does not touch the commerce sync.
      let snapshot: Awaited<ReturnType<typeof postgres.realtimeWithSyncState>>["snapshot"];
      const { snapshot: stored, lastSyncAt } = await postgres
        .realtimeWithSyncState()
        .catch(() => ({ snapshot: undefined, lastSyncAt: null }));
      snapshot = stored;

      const age = snapshot?.generatedAt
        ? Date.now() - Date.parse(snapshot.generatedAt)
        : Number.POSITIVE_INFINITY;

      if (!Number.isFinite(age) || age >= STALE_AFTER_MS) {
        await refreshSnapshot();
        snapshot = await postgres.realtime().catch(() => snapshot);
      }

      return NextResponse.json(
        {
          ok: true,
          generatedAt: new Date().toISOString(),
          // An empty snapshot is a valid answer meaning "nothing live right
          // now", not a failure. Returning an error here is what made the
          // banner appear on a working dashboard.
          realtime: snapshot ?? { ga4: { available: false }, fastrr: { available: false } },
          // When the commerce sync last succeeded. The browser watches this:
          // the history request starts a sync and does not wait for it, so this
          // is how the page learns there are new figures to pull.
          lastSyncAt,
          servedFrom: "postgres",
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }

    // No database. There is no second source to try, and the live panel is a
    // side feature — so this reports "nothing live" rather than taking the
    // screen down. The daily route is the one that raises the alarm, because
    // every chart depends on it.
    return NextResponse.json(
      {
        ok: true,
        generatedAt: new Date().toISOString(),
        realtime: { ga4: { available: false }, fastrr: { available: false } },
        servedFrom: "none",
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
