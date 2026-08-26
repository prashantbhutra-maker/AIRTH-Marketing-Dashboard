/**
 * Live counters only — active users and the checkout funnel.
 *
 * Kept separate from the daily series precisely because it is polled often. The
 * response is a couple of kilobytes, so polling it every ten seconds costs
 * almost nothing, where polling the combined payload cost 234KB a time.
 *
 * The snapshot is normally kept fresh by the realtime cron. Vercel's Hobby plan
 * allows only two daily cron jobs, so when the stored snapshot is stale this
 * refreshes it inline instead — one upstream call shared by every poller,
 * whether that is one teammate or four.
 */

import { NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getRealtime } from "@/lib/sources";
import { databaseConfigured } from "@/lib/db/client";
import { syncRealtime } from "@/lib/sync/analytics";

export const dynamic = "force-dynamic";

/** Refresh once the snapshot is older than this. GA4 realtime is a 30-minute window. */
const STALE_AFTER_MS = 45_000;

const store = globalThis as typeof globalThis & {
  __airthRealtimeRefresh?: Promise<unknown>;
  __airthRealtimeNextAttempt?: number;
};

/**
 * Refreshes the snapshot at most once at a time.
 *
 * Without the in-flight guard, ten simultaneous pollers become ten GA4 calls —
 * exactly the stampede that made the old dashboard exhaust its quota.
 */
async function refreshIfStale(generatedAt: string | undefined): Promise<void> {
  if (!databaseConfigured()) return;

  const age = generatedAt ? Date.now() - Date.parse(generatedAt) : Infinity;
  if (Number.isFinite(age) && age < STALE_AFTER_MS) return;

  if (store.__airthRealtimeRefresh) return;
  // After a failure, back off rather than retrying on every single poll.
  if (store.__airthRealtimeNextAttempt && Date.now() < store.__airthRealtimeNextAttempt) return;

  store.__airthRealtimeRefresh = syncRealtime()
    .catch((error) => {
      console.error("[realtime] inline refresh failed:", error);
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
    let realtime = await getRealtime();
    await refreshIfStale(realtime.value?.generatedAt);

    // Re-read only if a refresh actually ran, so the common path is one query.
    if (!realtime.value?.generatedAt || Date.now() - Date.parse(realtime.value.generatedAt) >= STALE_AFTER_MS) {
      realtime = await getRealtime();
    }

    return NextResponse.json(
      {
        ok: true,
        generatedAt: new Date().toISOString(),
        realtime: realtime.value,
        servedFrom: realtime.from,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
