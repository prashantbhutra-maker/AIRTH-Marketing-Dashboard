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

import { getSql } from "@/lib/db/client";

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
export async function claimSync(job: string, minIntervalMinutes: number): Promise<boolean> {
  const sql = getSql();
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
