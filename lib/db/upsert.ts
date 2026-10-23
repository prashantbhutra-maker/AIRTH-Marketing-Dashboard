/**
 * Bulk upsert helper.
 *
 * Neon's tagged-template API takes one statement at a time, so writing a few
 * thousand daily rows one INSERT at a time would mean a few thousand round
 * trips. This builds multi-row INSERT ... ON CONFLICT statements in chunks.
 *
 * Every write is an upsert keyed on the table's natural key, which is what makes
 * syncs safe to re-run: a repeated sync overwrites the same day rather than
 * doubling its revenue.
 */

import type { SqlClient } from "./client";

/** Postgres caps a statement at 65535 bound parameters; stay well clear. */
const MAX_PARAMS = 30_000;

export type UpsertOptions = {
  table: string;
  columns: string[];
  /** Columns forming the conflict target — the table's primary key. */
  conflict: string[];
  rows: Array<Array<string | number | boolean | null>>;
  /**
   * Timestamp column bumped on every write, so a stale table can be told apart
   * from one being written but unchanged. Most tables use `synced_at`;
   * news_items uses `fetched_at`. Pass null for a table with neither.
   */
  touchColumn?: string | null;
  /**
   * Columns to overwrite when the row already exists. Defaults to every
   * non-key column.
   *
   * Needed where two syncs own different halves of one row: the GA4 sync fills
   * sessions in geo_daily while the commerce sync fills orders and revenue.
   * Without this each would blank the other's work on every run.
   */
  updateColumns?: string[];
};

/**
 * Writes rows, replacing any that already exist on the conflict key.
 * Returns the number of rows sent.
 */
export async function upsert(sql: SqlClient, options: UpsertOptions): Promise<number> {
  const { table, columns, conflict, rows, touchColumn = "synced_at", updateColumns } = options;
  if (rows.length === 0) return 0;

  const perRow = columns.length;
  const rowsPerChunk = Math.max(1, Math.floor(MAX_PARAMS / perRow));

  // Every non-key column is refreshed, and the touch column is bumped so the
  // health screen can tell a stale table from one written but unchanged.
  const updatable = (updateColumns ?? columns).filter(
    (column) => !conflict.includes(column) && column !== touchColumn,
  );
  const setClause = [
    ...updatable.map((column) => `${column} = EXCLUDED.${column}`),
    ...(touchColumn && !columns.includes(touchColumn) ? [`${touchColumn} = now()`] : []),
  ].join(", ");

  let written = 0;

  for (let offset = 0; offset < rows.length; offset += rowsPerChunk) {
    const chunk = rows.slice(offset, offset + rowsPerChunk);
    const values: Array<string | number | boolean | null> = [];

    const placeholders = chunk
      .map((row) => {
        const slots = row.map((value) => {
          values.push(value);
          return `$${values.length}`;
        });
        return `(${slots.join(", ")})`;
      })
      .join(", ");

    const statement =
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${placeholders} ` +
      `ON CONFLICT (${conflict.join(", ")}) ` +
      (setClause ? `DO UPDATE SET ${setClause}` : "DO NOTHING");

    await sql.query(statement, values);
    written += chunk.length;
  }

  return written;
}

/**
 * Removes rows in a date range before a full reload.
 *
 * Upserts alone cannot express a deletion: if a campaign spent yesterday and was
 * deleted today, its old row would linger and keep counting toward spend. Ranges
 * that are fully re-fetched are therefore cleared first.
 */
export async function clearRange(
  sql: SqlClient,
  table: string,
  startDate: string,
  endDate: string,
  extra?: { column: string; value: string },
): Promise<void> {
  if (extra) {
    await sql.query(
      `DELETE FROM ${table} WHERE date BETWEEN $1::date AND $2::date AND ${extra.column} = $3`,
      [startDate, endDate, extra.value],
    );
    return;
  }
  await sql.query(`DELETE FROM ${table} WHERE date BETWEEN $1::date AND $2::date`, [startDate, endDate]);
}

/**
 * Zeroes one sync's columns on a row two syncs share, before it rewrites them.
 *
 * geo_daily and traffic_daily hold GA4 sessions and commerce orders. The
 * channel is part of the key now, so the two mostly write separate rows — but
 * the rows written before that was true carry both halves at channel = '', and
 * those are counted as they stand. A sync reloading a range must retire its own
 * half of them or the range is counted twice: once on the legacy row and once
 * on the new one.
 *
 * Deliberately not a delete. Deleting the legacy row would take the other
 * sync's half with it, and that half may be years of history nothing is about
 * to refetch.
 */
export async function clearSharedColumns(
  sql: SqlClient,
  table: string,
  startDate: string,
  endDate: string,
  columns: string[],
): Promise<void> {
  if (columns.length === 0) return;
  // Names are from the call sites in this repo, never from input, but a table
  // or column name cannot be a bound parameter — so they are checked rather
  // than trusted.
  for (const name of [table, ...columns]) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  }
  const assignments = columns.map((column) => `${column} = 0`).join(", ");
  const changed = columns.map((column) => `${column} <> 0`).join(" OR ");
  await sql.query(
    `UPDATE ${table} SET ${assignments}
      WHERE channel = '' AND (${changed}) AND date BETWEEN $1::date AND $2::date`,
    [startDate, endDate],
  );
}

/**
 * Removes rows left holding nothing after a reload.
 *
 * A place that stopped having sessions and never had orders, or a UTM that
 * stopped appearing, leaves a row of zeroes behind. They are harmless to a sum
 * and not harmless to everything else: they widen every scan, they appear in a
 * "cities with no orders" list as though someone had visited, and they make a
 * table's row count a poor signal of whether a sync did anything.
 *
 * Run after the write, not before. Before, it would delete the rows the write
 * is about to refresh and gain nothing.
 */
export async function dropEmptyRows(
  sql: SqlClient,
  table: string,
  startDate: string,
  endDate: string,
  columns: string[],
): Promise<void> {
  if (columns.length === 0) return;
  for (const name of [table, ...columns]) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  }
  const empty = columns.map((column) => `${column} = 0`).join(" AND ");
  await sql.query(
    `DELETE FROM ${table} WHERE ${empty} AND date BETWEEN $1::date AND $2::date`,
    [startDate, endDate],
  );
}
