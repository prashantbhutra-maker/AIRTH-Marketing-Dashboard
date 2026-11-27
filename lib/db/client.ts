/**
 * Postgres access for the dashboard.
 *
 * Uses Neon's HTTP driver rather than a TCP pool. Serverless functions are
 * created and destroyed constantly, and a pooled TCP driver leaks connections
 * until the database refuses new ones — the classic way a Vercel app starts
 * throwing "too many connections" under exactly the load it was built for.
 * HTTP has no connection to leak.
 */

import { neon } from "@neondatabase/serverless";
import { readCredential } from "@/lib/config/credentials";

// Pin the generics: the default signature is a union of every possible return
// shape, which forces an unhelpful cast at every call site.
export type SqlClient = ReturnType<typeof neon<false, false>>;

let cached: SqlClient | null = null;
let cachedUrl: string | null = null;

/** Returns null when no database is configured, so callers can fall back. */
export function getSql(): SqlClient | null {
  const url = readCredential("DATABASE_URL");
  if (!url) return null;
  if (cached && cachedUrl === url) return cached;
  cached = neon<false, false>(url);
  cachedUrl = url;
  return cached;
}

export function databaseConfigured(): boolean {
  return readCredential("DATABASE_URL") !== null;
}

/** Returns the client or explains precisely what is missing. */
export function requireSql(): SqlClient {
  const sql = getSql();
  if (!sql) {
    throw new Error(
      "DATABASE_URL is not configured. Add a Postgres database in the Vercel dashboard " +
        "(Storage → Create → Postgres), then run: npm run db:migrate",
    );
  }
  return sql;
}

/**
 * Records a sync attempt and its outcome.
 *
 * Every cron job wraps its work in this so the Data health screen can answer
 * "when did Meta last succeed, and if it failed, why" without anyone reading logs.
 * A failure here never masks the underlying error — it rethrows after recording.
 */
export async function recordSync<T>(
  connector: string,
  /**
   * `skipped` means nothing ran — another writer held the lease.
   *
   * Recorded as its own status rather than deleted. Marking it 'ok' would tell
   * the Data health screen the connector reported when it did not, and
   * 'failed' would say it broke when it was merely queued — but erasing it
   * loses the operational history, and "why did nothing happen at 07:00" is
   * exactly the question that history answers. latestSyncRuns skips these when
   * deciding whether a connector is reporting, so the row is visible without
   * being mistaken for the connector's state.
   */
  work: () => Promise<{ result: T; rowsWritten: number; skipped?: boolean }>,
): Promise<T> {
  const sql = getSql();
  const startedAt = Date.now();

  if (!sql) {
    // Without a database there is nowhere to record, but the work should still run.
    const { result } = await work();
    return result;
  }

  const inserted = await sql`
    INSERT INTO sync_runs (connector, status) VALUES (${connector}, 'running') RETURNING id
  `;
  const id = (inserted[0] as { id: number }).id;

  try {
    const { result, rowsWritten, skipped } = await work();
    if (skipped) {
      await sql`
        UPDATE sync_runs
        SET status = 'skipped', finished_at = now(), rows_written = 0,
            duration_ms = ${Date.now() - startedAt}
        WHERE id = ${id}
      `;
      return result;
    }
    await sql`
      UPDATE sync_runs
      SET status = 'ok',
          finished_at = now(),
          rows_written = ${rowsWritten},
          duration_ms = ${Date.now() - startedAt}
      WHERE id = ${id}
    `;
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await sql`
        UPDATE sync_runs
        SET status = 'failed',
            finished_at = now(),
            duration_ms = ${Date.now() - startedAt},
            error = ${message.slice(0, 1000)}
        WHERE id = ${id}
      `;
    } catch (recordError) {
      // The original failure is the one to report; this one must not replace
      // it, and the row it leaves 'running' is read as terminated after ten
      // minutes rather than disappearing.
      console.error(`[sync] could not record the failure of ${connector}:`, recordError);
    }
    throw error;
  }
}

/**
 * A run still 'running' this long after it started was stopped before it could
 * report: a function here lives sixty seconds, so ten minutes is not "slow",
 * it is "killed". The row is left exactly as the kill left it, and read as
 * what it is. On 27 November 2026 the latest commerce run was such a row, and
 * every reading of it said "not ok, no error" — which is nothing to act on.
 */
export const TERMINATED_AFTER_MINUTES = 10;

/**
 * The connectors only the scheduled run records (or a cron-authenticated run
 * of the same route by hand). Backfills and rebuilds record under their own
 * names, and the dashboard's own page-view refresh records nothing here — so
 * the newest 'ok' among these is the schedule's own heartbeat, which the
 * page-view refresh cannot fake.
 */
export const SCHEDULED_CONNECTORS = [
  "commerce", "analytics", "ads", "air-quality", "realtime", "zone-air-response",
] as const;

/** Two firings a day; the first is 22–26 hours after the previous day's. */
export const SCHEDULE_MAX_AGE_HOURS = 26;

export type SyncStatus = {
  connector: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  rowsWritten: number;
  durationMs: number | null;
  error: string | null;
  ageHours: number | null;
  /** 'running' for longer than any function can live: stopped before it could report. */
  terminated: boolean;
};

/** Whether the scheduled sync itself is completing — a different fact from whether data is arriving. */
export type ScheduleHealth = {
  lastCompletedAt: string | null;
  hoursSinceCompleted: number | null;
  lastStartedAt: string | null;
  lastStatus: "ok" | "failed" | "running" | "terminated" | "none";
  /** No completed run within SCHEDULE_MAX_AGE_HOURS. */
  stale: boolean;
};

/** Latest run per connector, for the Data health screen. */
/**
 * Whether a connector has a successful run inside the last `hours`.
 *
 * Read from sync_runs rather than sync_state, because the nightly route
 * records through recordSync and never touches sync_state's last_success_at —
 * so isFresh() reads false for these connectors however well they ran, and a
 * catch-up gated on it would re-fetch everything every time.
 *
 * Only `status = 'ok'` counts. A skipped run means another writer held the
 * lease and a failed one means the fetch broke; both leave the connector
 * needing another attempt, which is exactly what the catch-up is for.
 */
export async function succeededWithin(
  connector: string,
  hours: number,
  client: SqlClient | null = getSql(),
): Promise<boolean> {
  const sql = client;
  if (!sql) return false;
  try {
    const rows = await sql`
      SELECT 1 FROM sync_runs
      WHERE connector = ${connector}
        AND status = 'ok'
        AND finished_at IS NOT NULL
        AND finished_at > now() - (${hours}::int * interval '1 hour')
      LIMIT 1`;
    return rows.length > 0;
  } catch {
    // Unreadable means unknown, and unknown must not stop the catch-up from
    // running: a skipped refresh is the thing being fixed here.
    return false;
  }
}

export async function latestSyncRuns(client: SqlClient | null = getSql()): Promise<SyncStatus[]> {
  const sql = client;
  if (!sql) return [];
  const rows = await sql`
    SELECT DISTINCT ON (connector)
      connector, status, started_at, finished_at, rows_written, duration_ms, error,
      -- Age is measured here rather than in the browser: the server's clock is
      -- the one the schedule runs on, and a viewer's may be anything at all.
      EXTRACT(EPOCH FROM (now() - started_at)) / 3600 AS age_hours,
      -- Still 'running' long after any function could be: the run was killed.
      (status = 'running'
        AND started_at < now() - (${TERMINATED_AFTER_MINUTES}::int * interval '1 minute')) AS terminated
    FROM sync_runs
    -- A skipped run is kept for history but is not this connector's state: it
    -- means another writer held the lease, not that this connector failed or
    -- succeeded. Taking it as the latest status would show a healthy connector
    -- as down for as long as a backfill runs.
    WHERE status <> 'skipped'
    ORDER BY connector, started_at DESC
  `;
  return rows.map((row) => ({
    connector: String(row.connector),
    status: String(row.status),
    startedAt: new Date(row.started_at as string).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at as string).toISOString() : null,
    rowsWritten: Number(row.rows_written) || 0,
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    error: row.error ? String(row.error) : null,
    ageHours: row.age_hours === null ? null : Number(row.age_hours),
    terminated: row.terminated === true,
  }));
}

/**
 * Has the scheduled sync been completing? Read from its own records.
 *
 * /api/health's per-platform age is measured where data lands, and the
 * dashboard's three-day refresh on every page view keeps that fresh — so for
 * fifteen days in November 2026 every platform read "delivering" while no
 * scheduled run had finished since the 12th and seven days had no rows. This
 * answers the question that screen could not: when did the schedule last
 * complete, and what state did its latest run end in.
 */
export async function scheduleHealth(client: SqlClient | null = getSql()): Promise<ScheduleHealth> {
  const none: ScheduleHealth = {
    lastCompletedAt: null, hoursSinceCompleted: null, lastStartedAt: null, lastStatus: "none", stale: true,
  };
  if (!client) return none;
  const placeholders = SCHEDULED_CONNECTORS.map((_, index) => `$${index + 1}`).join(", ");
  const rows = (await client.query(
    `WITH runs AS (
       SELECT status, started_at, finished_at FROM sync_runs
       WHERE connector IN (${placeholders}) AND status <> 'skipped'
     ), latest AS (
       SELECT status, started_at FROM runs ORDER BY started_at DESC LIMIT 1
     )
     SELECT (SELECT MAX(finished_at) FROM runs WHERE status = 'ok')                    AS last_ok,
            (SELECT started_at FROM latest)                                             AS last_started,
            (SELECT status FROM latest)                                                 AS last_status,
            (SELECT started_at < now() - ($${SCHEDULED_CONNECTORS.length + 1}::int * interval '1 minute')
               FROM latest)                                                             AS stopped_long_ago`,
    [...SCHEDULED_CONNECTORS, TERMINATED_AFTER_MINUTES],
  )) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return none;
  const lastOk = row.last_ok ? new Date(row.last_ok as string) : null;
  const hours = lastOk ? (Date.now() - lastOk.getTime()) / 3_600_000 : null;
  const raw = row.last_status ? String(row.last_status) : null;
  const lastStatus: ScheduleHealth["lastStatus"] =
    raw === null ? "none"
      : raw === "running" ? (row.stopped_long_ago === true ? "terminated" : "running")
        : raw === "ok" ? "ok" : "failed";
  return {
    lastCompletedAt: lastOk ? lastOk.toISOString() : null,
    hoursSinceCompleted: hours === null ? null : Math.round(hours * 10) / 10,
    lastStartedAt: row.last_started ? new Date(row.last_started as string).toISOString() : null,
    lastStatus,
    stale: hours === null || hours > SCHEDULE_MAX_AGE_HOURS,
  };
}

/**
 * When each source last actually delivered data.
 *
 * Credentials being present and well-formed is not the same as a connector
 * working, and the difference is not academic: Shiprocket's password stopped
 * being accepted on 4 September and the dashboard reported it as Connected for
 * twenty-three days, because the key was still there and still looked like a
 * key. Revenue quietly came from Shopify the whole time.
 *
 * Measured at the point data lands rather than from sync_runs, because a run
 * that succeeds while one of its sources failed still writes a successful row.
 * A table whose newest write is three weeks old is not open to interpretation.
 *
 * Fastrr is absent on purpose. It is webhook-driven, so silence means no
 * checkouts, which on a quiet evening is the truth and not a fault.
 */
export type PlatformDelivery = { platform: string; lastAt: string | null; ageHours: number | null };

export async function lastDeliveryByPlatform(): Promise<PlatformDelivery[]> {
  const sql = getSql();
  if (!sql) return [];
  try {
    const rows = await sql`
      SELECT 'shiprocket' AS platform, MAX(synced_at) AS last_at FROM commerce_daily WHERE source = 'shiprocket'
      UNION ALL SELECT 'shopify',      MAX(synced_at) FROM commerce_daily WHERE source = 'shopify'
      UNION ALL SELECT 'ga4',          MAX(synced_at) FROM sessions_daily
      UNION ALL SELECT 'meta',         MAX(synced_at) FROM platform_daily WHERE platform = 'meta'
      UNION ALL SELECT 'google-ads',   MAX(synced_at) FROM platform_daily WHERE platform = 'google'
    `;
    const now = Date.now();
    return rows.map((row) => {
      const lastAt = row.last_at ? new Date(row.last_at as string) : null;
      return {
        platform: String(row.platform),
        lastAt: lastAt ? lastAt.toISOString() : null,
        ageHours: lastAt ? (now - lastAt.getTime()) / 3_600_000 : null,
      };
    });
  } catch {
    // Without this the screen simply falls back to reporting configuration,
    // which is what it did before. Better than refusing to render.
    return [];
  }
}
