/**
 * Cross-instance coordination for syncs.
 *
 * A guard held in process memory is not enough on serverless: every instance
 * has its own, so ten instances run ten simultaneous syncs against the same
 * rate-limited APIs. That is what got the Shiprocket account blocked.
 *
 * Claiming is a single conditional UPDATE, so exactly one caller wins no matter
 * how many ask at the same moment. The database is the only thing all instances
 * share, so it is the only place this can be decided.
 */

import { randomUUID } from "node:crypto";
import { getSql, type SqlClient } from "@/lib/db/client";

export type SyncHealth = {
  job: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  /** Minutes since the last success. Null when it has never succeeded. */
  minutesSinceSuccess: number | null;
};

/**
 * Attempts to claim a job, returning true only to the caller that won it.
 *
 * Atomic by construction: the WHERE clause is evaluated as part of the write,
 * so two instances arriving together cannot both see a stale timestamp and
 * both proceed.
 *
 * Failures back off progressively — a platform outage should not be retried
 * every few seconds by every visitor.
 */
export async function claimSync(
  job: string,
  minIntervalMinutes: number,
  client: SqlClient | null = getSql(),
): Promise<boolean> {
  const sql = client;
  if (!sql) return false;

  try {
    const rows = await sql`
      INSERT INTO sync_state (job, last_attempt_at)
      VALUES (${job}, now())
      ON CONFLICT (job) DO UPDATE
        SET last_attempt_at = now()
        WHERE sync_state.last_attempt_at IS NULL
           OR sync_state.last_attempt_at < now()
              - (${minIntervalMinutes}::int * interval '1 minute')
              -- Back off after repeated failures: 1x, 2x, 4x … capped at 8x,
              -- so an outage is retried occasionally rather than constantly.
              * LEAST(8, GREATEST(1, sync_state.consecutive_failures))
      RETURNING job
    `;
    return rows.length > 0;
  } catch (error) {
    console.error(`[sync] could not claim ${job}:`, error);
    return false;
  }
}

/** Proof of ownership. Only the holder of this token may release the lease. */
export type Lease = { job: string; token: string };

/**
 * Takes an exclusive lease, or returns null because someone else holds it.
 *
 * Different question from claimSync, which asks whether one was *started*
 * recently. Measured, that excludes nobody at an interval of zero — which is
 * how cron/all calls it — and after the interval passes it lets a second run
 * begin while the first is still writing.
 *
 * ---------------------------------------------------------------------------
 * Why a token and not just an expiry
 *
 * A TTL alone is not mutual exclusion. If A's lease expires while A is still
 * working, B takes it; A then finishes, clears the lease it no longer owns,
 * and C starts alongside B. Two writers, from a lock that looked held
 * throughout. The token makes a release prove ownership, so a late A is a
 * no-op rather than a door opener.
 *
 * It does not, by itself, stop a late A from *writing*. Nothing in the
 * database can: fencing every write against the token would mean threading it
 * through every statement. What stops it is the margin — the platform
 * terminates these functions at maxDuration, sixty seconds, and the lease runs
 * five minutes, so a holder is killed long before its lease lapses. Should
 * that ever fail, T-03 keeps the damage to last-writer-wins staleness rather
 * than a half-written date.
 *
 * Throws on a database problem rather than returning null. "Someone else holds
 * it" and "the database did not answer" are different conditions and the
 * caller must be able to tell them apart: the first is a skip, the second is a
 * failure.
 */
/**
 * The lease held by every writer of the rows two syncs share.
 *
 * geo_daily and traffic_daily carry GA4 sessions and commerce orders. Since
 * the channel column arrived the two mostly write separate rows, but the
 * legacy rows carry both halves at channel = '' and each sync retires its own
 * half of them in place. Two syncs doing that at once can have one zero a
 * column the other is about to read, and the row that removes what is left
 * empty can take a row the other sync had not yet refilled.
 *
 * Commerce has held this since T-04. The GA4 sync held nothing, so the pair it
 * was meant to serialise against was never actually serialised — within one
 * cron run commerce is awaited before analytics starts, but the geography
 * self-repair fires from a page view and the analytics cron fires on its own
 * schedule, and those two overlap freely.
 *
 * The value stays "commerce-write" so that a deploy cannot leave a holder
 * under the old key and a new run under the new one, both believing they are
 * alone.
 */
export const SHARED_ROW_LEASE = "commerce-write";

/**
 * Long enough to cover a real sync, short enough that a crash costs a wait.
 *
 * Nothing can run past a route's maxDuration of 60 seconds, so five minutes is
 * several times the longest possible holder.
 */
export const LEASE_MINUTES = 5;

export async function acquireLease(
  job: string,
  leaseMinutes: number,
  // Injected only by the tests, which run this against a real Postgres rather
  // than a stand-in — the whole behaviour is in the SQL, so a stand-in would
  // be testing a mock's idea of a conditional write.
  client: SqlClient | null = getSql(),
): Promise<Lease | null> {
  if (!client) throw new Error("No database is configured, so no lease can be taken.");
  const token = randomUUID();
  // Deliberately unguarded: a failure here propagates. Swallowing it into a
  // null would report a database outage as an orderly skip.
  const rows = await client`
    INSERT INTO sync_state (job, held_until, held_by)
    VALUES (${job}, now() + (${leaseMinutes}::int * interval '1 minute'), ${token})
    ON CONFLICT (job) DO UPDATE
      SET held_until = now() + (${leaseMinutes}::int * interval '1 minute'),
          held_by = ${token}
      -- Only when nobody holds it, or the holder's lease has run out. The
      -- condition is part of the write, so two callers arriving together
      -- cannot both win.
      WHERE sync_state.held_until IS NULL OR sync_state.held_until < now()
    RETURNING job
  `;
  return rows.length > 0 ? { job, token } : null;
}

/**
 * Frees a lease, but only if this caller still owns it.
 *
 * Never throws. It runs in a finally, where throwing would replace whatever
 * real error sent us there — and a lease that fails to clear expires on its
 * own, so the cost is a wait rather than a stuck job.
 */
export async function releaseLease(
  lease: Lease,
  client: SqlClient | null = getSql(),
): Promise<void> {
  if (!client) return;
  try {
    await client`
      UPDATE sync_state SET held_until = NULL, held_by = NULL
      WHERE job = ${lease.job} AND held_by = ${lease.token}`;
  } catch (error) {
    console.error(`[sync] could not free the lease on ${lease.job}:`, error);
  }
}

/** Records how a claimed job finished. Always call this after claiming one. */
export async function releaseSync(job: string, ok: boolean, error?: unknown): Promise<void> {
  const sql = getSql();
  if (!sql) return;
  const message = error instanceof Error ? error.message : error ? String(error) : null;

  try {
    if (ok) {
      await sql`
        UPDATE sync_state
        SET last_success_at = now(), consecutive_failures = 0, last_error = NULL
        WHERE job = ${job}`;
    } else {
      await sql`
        UPDATE sync_state
        SET consecutive_failures = consecutive_failures + 1,
            last_error = ${message ? message.slice(0, 500) : "unknown"}
        WHERE job = ${job}`;
    }
  } catch (releaseError) {
    console.error(`[sync] could not record ${job} result:`, releaseError);
  }
}

/**
 * Whether a job has succeeded recently enough.
 *
 * Deliberately time-based rather than "is there a row for yesterday": a day
 * with genuinely no orders writes no row, so a date check would decide the
 * data is stale forever and re-sync on every request without ever satisfying
 * itself.
 */
export async function isFresh(job: string, maxAgeMinutes: number): Promise<boolean> {
  const sql = getSql();
  if (!sql) return false;
  try {
    const rows = await sql`
      SELECT 1 FROM sync_state
      WHERE job = ${job}
        AND last_success_at IS NOT NULL
        AND last_success_at > now() - (${maxAgeMinutes}::int * interval '1 minute')`;
    return rows.length > 0;
  } catch {
    return false;
  }
}

/** Health of every job, for the Data health screen. */
export async function syncHealth(): Promise<SyncHealth[]> {
  const sql = getSql();
  if (!sql) return [];
  try {
    const rows = await sql`
      SELECT job, last_attempt_at, last_success_at, consecutive_failures, last_error,
             EXTRACT(EPOCH FROM (now() - last_success_at)) / 60 AS mins
      FROM sync_state ORDER BY job`;
    return rows.map((row) => ({
      job: String(row.job),
      lastAttemptAt: row.last_attempt_at ? new Date(row.last_attempt_at as string).toISOString() : null,
      lastSuccessAt: row.last_success_at ? new Date(row.last_success_at as string).toISOString() : null,
      consecutiveFailures: Number(row.consecutive_failures) || 0,
      lastError: row.last_error ? String(row.last_error) : null,
      minutesSinceSuccess: row.mins === null ? null : Math.round(Number(row.mins)),
    }));
  } catch {
    return [];
  }
}
