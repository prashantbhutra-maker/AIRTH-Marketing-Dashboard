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
  work: () => Promise<{ result: T; rowsWritten: number }>,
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
    const { result, rowsWritten } = await work();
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
    await sql`
      UPDATE sync_runs
      SET status = 'failed',
          finished_at = now(),
          duration_ms = ${Date.now() - startedAt},
          error = ${message.slice(0, 1000)}
      WHERE id = ${id}
    `;
    throw error;
  }
}

export type SyncStatus = {
  connector: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  rowsWritten: number;
  durationMs: number | null;
  error: string | null;
  ageHours: number | null;
};

/** Latest run per connector, for the Data health screen. */
export async function latestSyncRuns(): Promise<SyncStatus[]> {
  const sql = getSql();
  if (!sql) return [];
  const rows = await sql`
    SELECT DISTINCT ON (connector)
      connector, status, started_at, finished_at, rows_written, duration_ms, error,
      -- Age is measured here rather than in the browser: the server's clock is
      -- the one the schedule runs on, and a viewer's may be anything at all.
      EXTRACT(EPOCH FROM (now() - started_at)) / 3600 AS age_hours
    FROM sync_runs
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
  }));
}
