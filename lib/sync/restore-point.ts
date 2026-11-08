/**
 * A restore point for the date range a rebuild is about to rewrite.
 *
 * Re-running a month is idempotent, so a rebuild cannot double a figure. What
 * it can do is replace a month's rows with WORSE ones — a Shopify response
 * that came back short, a rule that turns out to be wrong — and redeploying
 * the previous code does not put the old rows back. The rows are data; the
 * deploy is code.
 *
 * So the range is copied before it is touched, and can be put back exactly.
 *
 * ---------------------------------------------------------------------------
 * What this is not
 *
 * Not a backup of the database. It covers the four reporting tables over one
 * date range, which is precisely what a rebuild writes and nothing more.
 * Whole-database recovery belongs to the database provider — Neon's branches
 * and point-in-time restore — and this does not replace either. It exists
 * because those are coarse: restoring the whole database to undo one bad month
 * also undoes every sync since, and that is a worse trade than it sounds.
 *
 * ---------------------------------------------------------------------------
 * Restoring is a historical write
 *
 * `restoreSnapshot` deletes a date range and puts the old rows back. That is a
 * write to historical figures, which needs explicit authorisation every time —
 * so the route that calls it demands a typed confirmation, and this function
 * reports exactly what it changed rather than returning quietly.
 *
 * It restores the range WHOLE, including rows other syncs have written since:
 * GA4 sessions in geo_daily and traffic_daily, and Shiprocket's rows in the
 * ledger. That is what "put it back as it was" means, and it is stated here
 * because it is the one surprising consequence.
 */

import { getSql } from "@/lib/db/client";
import type { SqlClient } from "@/lib/db/client";
import { monthsBetween, monthWindow } from "./rebuild";
import type { Month } from "./rebuild";

/**
 * The tables a rebuild writes, and the only ones this will ever touch.
 *
 * A fixed list rather than a parameter: a restore issues a DELETE with the
 * table name interpolated, because a table name cannot be a bound parameter.
 * Taking that name from a caller is how one of these functions would become a
 * way to empty any table in the database.
 */
export const SNAPSHOT_TABLES = [
  "commerce_daily",
  "order_geo_daily",
  "geo_daily",
  "traffic_daily",
] as const;

export type SnapshotTable = (typeof SNAPSHOT_TABLES)[number];

const need = (client: SqlClient | null): SqlClient => {
  if (!client) throw new Error("No database is configured, so there is nowhere to keep a restore point.");
  return client;
};

/** The first and last day covered by a month range. */
function bounds(from: Month, to: Month): { start: string; end: string } {
  const months = monthsBetween(from, to);
  if (!months.length) throw new Error(`${from}..${to} covers no months.`);
  return {
    start: monthWindow(months[0]).start,
    end: monthWindow(months[months.length - 1]).end,
  };
}

export type SnapshotSummary = {
  id: string;
  fromMonth: Month;
  toMonth: Month;
  takenAt: string | null;
  restoredAt: string | null;
  note: string;
  tables: Array<{ table: SnapshotTable; rows: number }>;
  totalRows: number;
};

/**
 * Copies every row of the four reporting tables over a month range.
 *
 * One statement per table, each `INSERT ... SELECT jsonb_agg(...)`, so the
 * copy happens inside the database and no rows travel to this process. A
 * month of AIRTH's history is a few hundred rows per table.
 *
 * `ON CONFLICT DO UPDATE` so taking a restore point twice for the same id
 * refreshes it rather than failing — and so a second attempt after a partial
 * failure completes rather than needing a new id.
 */
export async function takeSnapshot(options: {
  id: string;
  from: Month;
  to: Month;
  jobId?: string | null;
  note?: string;
  client?: SqlClient | null;
}): Promise<SnapshotSummary> {
  const sql = need(options.client ?? getSql());
  const { start, end } = bounds(options.from, options.to);
  const note = (options.note ?? "").slice(0, 500);

  for (const table of SNAPSHOT_TABLES) {
    // The table name is interpolated because it cannot be bound — and it comes
    // from the constant above, never from a caller.
    await sql.query(
      `INSERT INTO rebuild_snapshots (id, job_id, from_month, to_month, table_name, rows, row_count, note)
       SELECT $1, $2, $3, $4, '${table}',
              COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.date), '[]'::jsonb),
              count(*)::int,
              $7
         FROM ${table} t
        WHERE t.date BETWEEN $5::date AND $6::date
       ON CONFLICT (id, table_name) DO UPDATE
          SET rows = EXCLUDED.rows, row_count = EXCLUDED.row_count,
              taken_at = now(), restored_at = NULL, note = EXCLUDED.note`,
      [options.id, options.jobId ?? null, options.from, options.to, start, end, note],
    );
  }
  const summary = await readSnapshot(options.id, sql);
  if (!summary) throw new Error(`The restore point ${options.id} was not written.`);
  return summary;
}

/** What a restore point holds, without reading the rows themselves. */
export async function readSnapshot(
  id: string,
  client: SqlClient | null = getSql(),
): Promise<SnapshotSummary | null> {
  const sql = need(client);
  const rows = await sql`
    SELECT id, from_month, to_month, table_name, row_count, note,
           to_char(taken_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS taken_at,
           to_char(restored_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS restored_at
      FROM rebuild_snapshots WHERE id = ${id} ORDER BY table_name
  `;
  if (!rows.length) return null;
  return {
    id,
    fromMonth: String(rows[0].from_month),
    toMonth: String(rows[0].to_month),
    takenAt: rows[0].taken_at === null ? null : String(rows[0].taken_at),
    restoredAt: rows[0].restored_at === null ? null : String(rows[0].restored_at),
    note: String(rows[0].note ?? ""),
    tables: rows.map((row) => ({
      table: String(row.table_name) as SnapshotTable,
      rows: Number(row.row_count) || 0,
    })),
    totalRows: rows.reduce((sum, row) => sum + (Number(row.row_count) || 0), 0),
  };
}

/** Every restore point, newest first. */
export async function listSnapshots(
  client: SqlClient | null = getSql(),
): Promise<SnapshotSummary[]> {
  const sql = need(client);
  const ids = await sql`
    SELECT id FROM rebuild_snapshots GROUP BY id ORDER BY max(taken_at) DESC LIMIT 25
  `;
  const out: SnapshotSummary[] = [];
  for (const row of ids) {
    const summary = await readSnapshot(String(row.id), sql);
    if (summary) out.push(summary);
  }
  return out;
}

export type RestoreResult = {
  id: string;
  range: { start: string; end: string };
  tables: Array<{ table: SnapshotTable; removed: number; restored: number }>;
};

/**
 * Puts a range back exactly as the restore point holds it.
 *
 * One transaction per table: the delete and the re-insert commit together, so
 * a failure leaves that table as it was rather than empty. Across tables it is
 * four transactions, for the same reason every other write here is partitioned
 * — one request carrying four tables of rows would fail wholesale.
 *
 * `jsonb_populate_recordset` maps each stored row back onto the table's own
 * shape BY NAME, so column order cannot drift. What it does not do is apply
 * defaults: a column added to the table after the snapshot was taken is absent
 * from the stored JSON and comes back NULL, and if that column is NOT NULL the
 * insert fails and the transaction rolls back. That is the right way round —
 * a restore that cannot reproduce the rows should stop rather than write
 * something approximate — but it means a restore point is for undoing a
 * rebuild soon after, not for archiving a range across a schema change.
 *
 * A HISTORICAL WRITE. The caller is responsible for having authorisation; this
 * function reports what it changed so that it is on the record.
 */
export async function restoreSnapshot(
  id: string,
  client: SqlClient | null = getSql(),
): Promise<RestoreResult> {
  const sql = need(client);
  const summary = await readSnapshot(id, sql);
  if (!summary) throw new Error(`There is no restore point called ${id}.`);
  const { start, end } = bounds(summary.fromMonth, summary.toMonth);

  const tables: RestoreResult["tables"] = [];
  for (const table of SNAPSHOT_TABLES) {
    const held = summary.tables.find((entry) => entry.table === table);
    if (!held) continue;

    const removed = await sql.query(
      `SELECT count(*)::int AS n FROM ${table} WHERE date BETWEEN $1::date AND $2::date`,
      [start, end],
    );
    const before = Number((removed as Array<{ n?: unknown }>)[0]?.n) || 0;

    await sql.transaction((txn) => [
      txn.query(`DELETE FROM ${table} WHERE date BETWEEN $1::date AND $2::date`, [start, end]),
      txn.query(
        `INSERT INTO ${table}
         SELECT * FROM jsonb_populate_recordset(
           null::${table},
           (SELECT rows FROM rebuild_snapshots WHERE id = $1 AND table_name = '${table}'))`,
        [id],
      ),
    ]);

    tables.push({ table, removed: before, restored: held.rows });
  }

  await sql`UPDATE rebuild_snapshots SET restored_at = now() WHERE id = ${id}`;
  return { id, range: { start, end }, tables };
}
