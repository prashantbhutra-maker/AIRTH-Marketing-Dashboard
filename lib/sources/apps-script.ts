/**
 * Reads the legacy Apps Script web app.
 *
 * This is the pipeline being replaced, kept working so the dashboard never goes
 * dark mid-migration. It is intentionally the only file that knows the Apps
 * Script payload shape — when the last connector moves to Postgres, deleting
 * this file and its two credentials completes the migration.
 *
 * The old client re-fetched the entire payload on every request. Here a single
 * fetch is shared by every dataset for the life of one request, and cached
 * briefly across requests, so one page load costs one upstream call rather than
 * three.
 */

import { requestJson } from "@/lib/http/client";
import { readCredential } from "@/lib/config/credentials";
import type { Day, Payload, Realtime, SourceStatus } from "@/lib/dashboard/types";

const LOOKBACK_DAYS = 730;
/**
 * Long enough that a burst of requests costs one upstream call, short enough
 * that a manual refresh after a sync shows new data. The old value was 9s
 * against a 10s poll, which guaranteed a miss on every single request.
 */
const CACHE_MS = 60_000;

type CacheEntry = { payload: Payload; expiresAt: number };

// Deliberately on globalThis: it survives module reloads within a warm lambda.
// It does not survive a cold start or span instances, which is fine — this is a
// stampede guard, not a source of truth.
const store = globalThis as typeof globalThis & {
  __airthAppsScriptCache?: CacheEntry;
  __airthAppsScriptInflight?: Promise<Payload>;
};

export function configured(): boolean {
  return readCredential("AIRTH_API_URL") !== null && readCredential("AIRTH_API_TOKEN") !== null;
}

/**
 * Fetches the payload, collapsing concurrent callers onto one upstream request.
 * Without this, four teammates loading the dashboard at once become four
 * simultaneous spreadsheet reads.
 */
async function load(): Promise<Payload> {
  const cached = store.__airthAppsScriptCache;
  if (cached && cached.expiresAt > Date.now()) return cached.payload;
  if (store.__airthAppsScriptInflight) return store.__airthAppsScriptInflight;

  const apiUrl = readCredential("AIRTH_API_URL");
  const apiToken = readCredential("AIRTH_API_TOKEN");
  if (!apiUrl || !apiToken) {
    throw new Error("Apps Script fallback is not configured (AIRTH_API_URL / AIRTH_API_TOKEN).");
  }

  const url = new URL(apiUrl);
  url.searchParams.set("action", "data");
  url.searchParams.set("days", String(LOOKBACK_DAYS));
  url.searchParams.set("token", apiToken);

  const inflight = (async () => {
    const payload = await requestJson<Payload>({
      platform: "apps-script",
      url: url.toString(),
      // Must fail before the serverless function does. Vercel Hobby caps a
      // function at 60s, and this endpoint has been measured at 16s, so one
      // attempt with headroom rather than two that could exceed the limit.
      // Four seconds, not twenty-five. This is a fallback for datasets that
      // have not been migrated, and every connector now writes to Postgres —
      // so in practice it is only reached when a table is empty, which is
      // exactly when the dashboard is already in trouble and least able to
      // afford a 25-second wait to confirm it.
      timeoutMs: 4_000,
      attempts: 1,
    });
    if (!payload.ok) throw new Error(payload.error || "Apps Script reported a failure.");
    store.__airthAppsScriptCache = { payload, expiresAt: Date.now() + CACHE_MS };
    return payload;
  })();

  store.__airthAppsScriptInflight = inflight;
  try {
    return await inflight;
  } finally {
    store.__airthAppsScriptInflight = undefined;
  }
}

export async function daily(days: number): Promise<Day[]> {
  if (!configured()) return [];
  const payload = await load();
  const rows = payload.daily || payload.data || [];
  if (rows.length <= days) return rows;
  // Trim client-side: the upstream lookback is fixed, so slicing here avoids a
  // second fetch when a screen only needs the last 30 days.
  return rows.slice(-days);
}

export async function realtime(): Promise<Realtime | undefined> {
  if (!configured()) return undefined;
  return (await load()).realtime;
}

export async function sourceStatus(): Promise<SourceStatus[]> {
  if (!configured()) return [];
  return (await load()).sourceStatus || [];
}

/** Clears the cache so a manual refresh genuinely refetches. */
export function invalidate(): void {
  store.__airthAppsScriptCache = undefined;
}
