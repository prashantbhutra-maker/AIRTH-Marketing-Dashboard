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
export const MAX_PARAMS = 30_000;

/**
 * A precondition that must still hold INSIDE each write transaction.
 *
 * The problem it solves: a long job hands a month to a worker with a lease, and
 * the lease can expire while that worker is still going. Guarding only the
 * worker's status write — "did I still own this when I recorded my verdict" —
 * leaves the reporting rows unguarded, so a worker that lost its claim could
 * still overwrite the rows a newer worker had already written and verified. The
 * month would then be marked reconciled against data that is not the data
 * stored.
 *
 * Checking ownership just before the write does not fix it: the write is what
 * has to be conditional, and a check in a separate statement can always be
 * overtaken between the check and the write. So the caller supplies a statement
 * that RAISES when its precondition is gone, and it is the first statement of
 * every transaction here. Postgres then either commits the precondition and the
 * write together, or neither.
 *
 * Nothing in this file knows what the precondition means. It is a statement and
 * a description, which keeps the rebuild's lease out of the write layer.
 */
export type WriteFence = {
  /**
   * SQL that must raise when the precondition no longer holds.
   *
   * It must raise from a value the planner CANNOT fold to a constant — a
   * subquery over a table, not `1/0` — because Postgres may evaluate constant
   * subexpressions at plan time and would then raise on every call, including
   * the ones that should succeed.
   */
  text: string;
  values: Array<string | number | boolean | null>;
  /** Answers whether the precondition holds, so a failure can be explained. */
  check: { text: string; values: Array<string | number | boolean | null> };
  /** Plain language, for the error a person reads. */
  what: string;
  /**
   * Statements run BEFORE the fence in the same transaction — a `SET LOCAL
   * lock_timeout` and a `LOCK TABLE`, so no other session can write between
   * the fence's check and the commit. Absent for the rebuild, whose fence is a
   * row it owns.
   */
  before?: Statement[];
  /**
   * Statements run LAST in the same transaction, after the write — e.g. a
   * repair recording what it left, so that record and the rows it describes
   * commit together or not at all.
   */
  after?: Statement[];
};

/** One parameterised statement. */
export type Statement = { text: string; values: Array<string | number | boolean | null> };

/** The fence's statements, in transaction order, around a write. */
function fencedStatements(fence: WriteFence | undefined, write: Statement[]): Statement[] {
  if (!fence) return write;
  return [
    ...(fence.before ?? []),
    { text: fence.text, values: fence.values },
    ...write,
    ...(fence.after ?? []),
  ];
}

/** Thrown when a write was refused because its precondition had gone. */
export class WriteFenceLostError extends Error {
  readonly what: string;
  readonly cause?: unknown;
  constructor(what: string, cause?: unknown) {
    super(
      `Refused to write: ${what}. The transaction was rolled back, so nothing was changed — ` +
      `another worker owns this range and its data stands.`,
    );
    this.name = "WriteFenceLostError";
    this.what = what;
    this.cause = cause;
  }
}

/**
 * Runs a write, and turns a precondition failure into a clear error.
 *
 * The precondition is asserted by SQL that raises, so a lost fence arrives here
 * as whatever Postgres chose to say — most likely a division by zero. Rather
 * than match on that message, which would break the moment the idiom changes,
 * this asks the fence directly whether it still holds. A failure that is not a
 * lost fence is rethrown untouched.
 */
async function fenced<T>(
  sql: SqlClient,
  fence: WriteFence | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (!fence) return work();
  try {
    return await work();
  } catch (error) {
    let held = true;
    try {
      const answer: unknown = await sql.query(fence.check.text, fence.check.values);
      const read = Array.isArray(answer) ? answer : (answer as { rows?: unknown })?.rows;
      const first = Array.isArray(read) ? (read[0] as Record<string, unknown> | undefined) : undefined;
      // Fail closed on an unreadable answer: a precondition that cannot be
      // confirmed is not one to report as intact.
      held = first ? Object.values(first)[0] === true : false;
    } catch {
      held = false;
    }
    if (!held) throw new WriteFenceLostError(fence.what, error);
    throw error;
  }
}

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
  /**
   * A precondition that must hold inside every transaction this write makes.
   *
   * Optional, and absent for every ordinary sync: the scheduled jobs are
   * already serialised by their own lease and have no second owner to lose a
   * race to. The historical rebuild supplies one, because its months are
   * claimed and reclaimed and a stale claim must not be able to write.
   */
  fence?: WriteFence;
};

/**
 * Writes rows, replacing any that already exist on the conflict key.
 * Returns the number of rows sent.
 */
export async function upsert(sql: SqlClient, options: UpsertOptions): Promise<number> {
  const { table, columns, conflict, rows, touchColumn = "synced_at", updateColumns, fence } = options;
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

    /*
     * A fenced chunk goes in a transaction; an unfenced one does not.
     *
     * This path is not transactional by design — an upsert has nothing to roll
     * back, since every statement is idempotent on the natural key. But a
     * precondition only means anything if it commits with the write, so when
     * one is supplied the chunk is wrapped. Keeping the unfenced path exactly
     * as it was means every scheduled sync behaves identically to before.
     */
    if (fence) {
      await fenced(sql, fence, () => sql.transaction((txn) =>
        fencedStatements(fence, [{ text: statement, values }]).map((s) => txn.query(s.text, s.values))));
    } else {
      await sql.query(statement, values);
    }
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

/** One day earlier, on a YYYY-MM-DD string. Local to avoid a metrics import from the db layer. */
function previousDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const at = new Date(Date.UTC(y, m - 1, d - 1));
  return at.toISOString().slice(0, 10);
}

export type ReplaceRangeOptions = UpsertOptions & {
  startDate: string;
  endDate: string;
  /** Narrows the delete, e.g. { column: "source", value: "shopify" }. */
  scope?: { column: string; value: string };
  /** The date column, for a table that does not call it `date`. */
  dateColumn?: string;
  /**
   * Permit replacing populated dates with nothing.
   *
   * Off by default, and that default is the point. A transaction guarantees
   * the SQL is all-or-nothing; it says nothing about whether the rows being
   * committed are right. An upstream that answers successfully with an empty
   * result — a dropped `nodes` array, a missing `pageInfo` that ends
   * pagination early — produces a perfectly atomic deletion of real history.
   *
   * So replacing existing rows with none is refused unless a caller says it
   * means it. A range that was already empty is unaffected, which is what
   * keeps a genuinely quiet period from tripping this.
   */
  allowEmptyReplacement?: boolean;
};

/**
 * Replaces a date range atomically, one date boundary at a time.
 *
 * This supersedes calling clearRange() and then upsert(). Those were separate
 * HTTP requests, each its own implicit transaction, and upsert() issues several
 * of them when a range is large — so a failure after the delete and partway
 * through the inserts destroyed the range with nothing to put back. The guard
 * that already existed protects against a failed *fetch*; nothing protected
 * against a failed *write*.
 *
 * Partitioned by date rather than wrapped whole, because Neon's HTTP transaction
 * puts every statement into one request body: a year-long backfill would be
 * hundreds of thousands of bound parameters in a single request, and would fail
 * wholesale rather than degrade. The property that actually matters is not that
 * a whole sync is atomic — it is that **no single date is ever half-written**. A
 * partition that fails leaves its dates holding their previous complete data,
 * which is stale and correct rather than partial and wrong.
 *
 * The delete covers the full calendar range, including dates with no incoming
 * rows. That is deliberate and is the behaviour clearRange() had: a date whose
 * orders all stopped qualifying has to lose its old row, and an upsert cannot
 * express a deletion.
 */
export async function replaceRange(
  sql: SqlClient,
  options: ReplaceRangeOptions,
): Promise<number> {
  const {
    table, columns, conflict, rows, touchColumn = "synced_at", updateColumns,
    startDate, endDate, scope, dateColumn = "date", allowEmptyReplacement = false, fence,
  } = options;

  // Identifiers come from call sites in this repo, never from input — but a
  // table name cannot be a bound parameter, so they are checked, not trusted.
  for (const name of [table, dateColumn, ...columns, ...(scope ? [scope.column] : [])]) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  }

  const dateAt = columns.indexOf(dateColumn);
  if (dateAt === -1) {
    // Without the date in the row there is no way to partition, and silently
    // falling back to the non-atomic path would defeat the point of this.
    throw new Error(`${table}: rows must carry ${dateColumn} to be replaced atomically`);
  }

  // Rows outside the requested range are written without being cleared, which
  // is exactly what the clearRange + upsert pair did. Shopify's search window
  // is deliberately wider than the range, so a few orders land a day either
  // side; tightening that here would silently move numbers, which is a
  // separate decision from making the write atomic.
  const inRange = rows.filter((row) => {
    const date = String(row[dateAt]);
    return date >= startDate && date <= endDate;
  });
  const outsideRange = rows.filter((row) => {
    const date = String(row[dateAt]);
    return date < startDate || date > endDate;
  });

  const scopeSql = scope ? ` AND ${scope.column} = $3` : "";
  const rangeParams = scope ? [startDate, endDate, scope.value] : [startDate, endDate];

  // Nothing to write, over dates that currently hold something. Checked before
  // the transaction opens, because a non-interactive transaction cannot branch
  // on a result — and because refusing to start is the clearest failure there
  // is. The sync then reports failed, which is what makes this visible rather
  // than merely survivable.
  if (!allowEmptyReplacement && inRange.length === 0) {
    const answer: unknown = await sql.query(
      `SELECT count(*)::int AS n FROM ${table} ` +
      `WHERE ${dateColumn} BETWEEN $1::date AND $2::date${scopeSql}`,
      rangeParams,
    );

    // Read defensively, and fail closed.
    //
    // Neon's client resolves to the rows themselves; a test double once
    // resolved to { rows } instead, the count read as undefined, and the guard
    // quietly let the deletion through — it disabled itself exactly when it
    // was needed. A protection that depends on guessing a response shape is
    // not a protection, so an unreadable count refuses the write rather than
    // assuming the range is empty.
    const rows = Array.isArray(answer) ? answer : (answer as { rows?: unknown })?.rows;
    const held = Array.isArray(rows) ? Number((rows[0] as { n?: unknown } | undefined)?.n) : NaN;
    if (!Number.isFinite(held)) {
      throw new Error(
        `Could not read the current row count for ${table} between ${startDate} and ${endDate}, ` +
        `so refusing to replace it with an empty result.`,
      );
    }
    if (held > 0) {
      throw new Error(
        `Refusing to replace ${held} existing ${table} row(s) between ${startDate} and ${endDate}` +
        `${scope ? ` for ${scope.column}=${scope.value}` : ""} with an empty result. ` +
        `The source answered without error and returned nothing, which is far more often a ` +
        `truncated response than a real absence of data. Pass allowEmptyReplacement if it is real.`,
      );
    }
  }

  const updatable = (updateColumns ?? columns).filter(
    (column) => !conflict.includes(column) && column !== touchColumn,
  );
  const setClause = [
    ...updatable.map((column) => `${column} = EXCLUDED.${column}`),
    ...(touchColumn && !columns.includes(touchColumn) ? [`${touchColumn} = now()`] : []),
  ].join(", ");

  const insertFor = (chunk: UpsertOptions["rows"]) => {
    const values: Array<string | number | boolean | null> = [];
    const placeholders = chunk
      .map((row) => `(${row.map((value) => { values.push(value); return `$${values.length}`; }).join(", ")})`)
      .join(", ");
    const text =
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${placeholders} ` +
      `ON CONFLICT (${conflict.join(", ")}) ` +
      (setClause ? `DO UPDATE SET ${setClause}` : "DO NOTHING");
    return { text, values };
  };

  const byDate = new Map<string, UpsertOptions["rows"]>();
  for (const row of inRange) {
    const date = String(row[dateAt]);
    const bucket = byDate.get(date);
    if (bucket) bucket.push(row);
    else byDate.set(date, [row]);
  }

  // Contiguous sub-ranges closed at a date boundary, once the next date would
  // push the transaction past the budget. A single date that exceeds it on its
  // own still goes in one transaction: splitting a date is the thing this
  // exists to prevent, and an oversized request fails safely — the transaction
  // aborts and that date keeps what it had.
  const partitions: Array<{ from: string; to: string; rows: UpsertOptions["rows"] }> = [];
  let from = startDate;
  let carried: UpsertOptions["rows"] = [];
  for (const date of [...byDate.keys()].sort()) {
    const next = byDate.get(date)!;
    if (carried.length && (carried.length + next.length) * columns.length > MAX_PARAMS) {
      partitions.push({ from, to: previousDay(date), rows: carried });
      from = date;
      carried = [];
    }
    carried = carried.concat(next);
  }
  // The tail always runs to endDate, so dates after the last row are cleared.
  partitions.push({ from, to: endDate, rows: carried });

  const deleteSql =
    `DELETE FROM ${table} WHERE ${dateColumn} BETWEEN $1::date AND $2::date${scopeSql}`;

  let written = 0;
  for (const partition of partitions) {
    const perChunk = Math.max(1, Math.floor(MAX_PARAMS / columns.length));
    // One request, one transaction: the delete and every insert for these
    // dates commit together or not at all.
    await fenced(sql, fence, () => sql.transaction((txn) => {
      // The fence first, so the delete cannot commit without it.
      const write: Statement[] = [{
        text: deleteSql,
        values: scope ? [partition.from, partition.to, scope.value] : [partition.from, partition.to],
      }];
      for (let at = 0; at < partition.rows.length; at += perChunk) {
        write.push(insertFor(partition.rows.slice(at, at + perChunk)));
      }
      return fencedStatements(fence, write).map((s) => txn.query(s.text, s.values));
    }));
    written += partition.rows.length;
  }

  // Outside the cleared range, so plain upserts — same as before.
  if (outsideRange.length) {
    written += await upsert(sql, { ...options, rows: outsideRange });
  }

  return written;
}

export type ReplaceSharedRangeOptions = UpsertOptions & {
  startDate: string;
  endDate: string;
  /**
   * The column that tells the two syncs' rows apart.
   *
   * This sync owns the rows where it is non-empty. The other sync's rows sit
   * at '', and so do the legacy rows that predate the split and carry both
   * halves at once.
   */
  sharedColumn?: string;
  /**
   * A row with every one of these columns at zero is holding nothing and goes.
   *
   * Must name the other sync's columns too, or a legacy row stripped of its
   * commerce half stays behind as a city nobody visited and nobody bought from.
   */
  emptyWhenAllZero: string[];
  dateColumn?: string;
  allowEmptyReplacement?: boolean;
};

/**
 * Replaces one sync's half of a table two syncs write to, atomically per date.
 *
 * replaceRange() cannot do this. It deletes every row in range for one scope
 * value, and these tables must keep GA4's sessions while the commerce half is
 * rewritten beside them. Giving replaceRange a flag to invert its scope would
 * have deleted the channelled rows and left the legacy ones holding their old
 * orders — counted, because a row at channel = '' is counted as it stands. The
 * range would have come out of the repair still wrong, and quieter about it.
 *
 * So the operation is three statements, not two:
 *
 *   1. zero this sync's columns on the shared rows, keeping the other sync's
 *   2. delete this sync's own channelled rows
 *   3. insert the fresh ones
 *
 * and then a fourth that removes whatever step 1 emptied out. Order matters:
 * step 3 before the cleanup, or the cleanup deletes the rows step 3 just
 * wrote. One transaction per contiguous sub-range, so no date is ever half
 * replaced — a failure anywhere leaves every date in that sub-range exactly as
 * it was.
 *
 * Not a general-purpose helper. It serves the two tables where a commerce sync
 * and the GA4 sync meet, and the columns it touches are derived from the write
 * itself rather than configured.
 */
export async function replaceSharedRange(
  sql: SqlClient,
  options: ReplaceSharedRangeOptions,
): Promise<number> {
  const {
    table, columns, conflict, rows, touchColumn = "synced_at", updateColumns,
    startDate, endDate, sharedColumn = "channel", emptyWhenAllZero,
    dateColumn = "date", allowEmptyReplacement = false, fence,
  } = options;

  for (const name of [table, dateColumn, sharedColumn, ...columns, ...emptyWhenAllZero]) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  }

  // What this sync owns: everything it writes that is not part of the key.
  // Derived rather than passed, so the reset and the insert can never disagree
  // about which columns belong to whom.
  const owned = (updateColumns ?? columns).filter(
    (column) => !conflict.includes(column) && column !== touchColumn,
  );
  if (owned.length === 0) throw new Error(`${table}: no columns to replace`);
  if (emptyWhenAllZero.length === 0) throw new Error(`${table}: emptyWhenAllZero cannot be empty`);

  const dateAt = columns.indexOf(dateColumn);
  if (dateAt === -1) {
    throw new Error(`${table}: rows must carry ${dateColumn} to be replaced atomically`);
  }

  const inRange = rows.filter((row) => {
    const date = String(row[dateAt]);
    return date >= startDate && date <= endDate;
  });
  const outsideRange = rows.filter((row) => {
    const date = String(row[dateAt]);
    return date < startDate || date > endDate;
  });

  // A date inside the range with no orders is ordinary and must still be
  // cleared — a day that had sales and then had them refunded away reports
  // nothing, and leaving its old rows up would be the bug. A whole range with
  // no orders is a different thing, and far more often a truncated response
  // than a real absence of sales.
  if (!allowEmptyReplacement && inRange.length === 0) {
    const mine = [
      `${sharedColumn} <> ''`,
      ...owned.map((column) => `${column} <> 0`),
    ].join(" OR ");
    const answer: unknown = await sql.query(
      `SELECT count(*)::int AS n FROM ${table} ` +
      `WHERE ${dateColumn} BETWEEN $1::date AND $2::date AND (${mine})`,
      [startDate, endDate],
    );
    // Read defensively and fail closed, for the reason recorded on
    // replaceRange: a guard that guesses the driver's response shape is not a
    // guard, and this one disabled itself once already.
    const read = Array.isArray(answer) ? answer : (answer as { rows?: unknown })?.rows;
    const held = Array.isArray(read) ? Number((read[0] as { n?: unknown } | undefined)?.n) : NaN;
    if (!Number.isFinite(held)) {
      throw new Error(
        `Could not read how much of ${table} between ${startDate} and ${endDate} belongs to ` +
        `this sync, so refusing to replace it with an empty result.`,
      );
    }
    if (held > 0) {
      throw new Error(
        `Refusing to clear ${held} ${table} row(s) between ${startDate} and ${endDate} with an ` +
        `empty result. The source answered without error and returned nothing. ` +
        `Pass allowEmptyReplacement if it is real.`,
      );
    }
  }

  const setClause = [
    ...owned.map((column) => `${column} = EXCLUDED.${column}`),
    ...(touchColumn && !columns.includes(touchColumn) ? [`${touchColumn} = now()`] : []),
  ].join(", ");

  const insertFor = (chunk: UpsertOptions["rows"]) => {
    const values: Array<string | number | boolean | null> = [];
    const placeholders = chunk
      .map((row) => `(${row.map((value) => { values.push(value); return `$${values.length}`; }).join(", ")})`)
      .join(", ");
    return {
      text:
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${placeholders} ` +
        `ON CONFLICT (${conflict.join(", ")}) ` +
        (setClause ? `DO UPDATE SET ${setClause}` : "DO NOTHING"),
      values,
    };
  };

  const byDate = new Map<string, UpsertOptions["rows"]>();
  for (const row of inRange) {
    const date = String(row[dateAt]);
    const bucket = byDate.get(date);
    if (bucket) bucket.push(row);
    else byDate.set(date, [row]);
  }

  // Contiguous sub-ranges whose union is exactly [startDate, endDate], so a
  // date carrying no new rows is still reset and cleared rather than skipped.
  const partitions: Array<{ from: string; to: string; rows: UpsertOptions["rows"] }> = [];
  let from = startDate;
  let carried: UpsertOptions["rows"] = [];
  for (const date of [...byDate.keys()].sort()) {
    const next = byDate.get(date)!;
    if (carried.length && (carried.length + next.length) * columns.length > MAX_PARAMS) {
      partitions.push({ from, to: previousDay(date), rows: carried });
      from = date;
      carried = [];
    }
    carried = carried.concat(next);
  }
  partitions.push({ from, to: endDate, rows: carried });

  const resetSql =
    `UPDATE ${table} SET ${owned.map((column) => `${column} = 0`).join(", ")} ` +
    `WHERE ${sharedColumn} = '' AND (${owned.map((column) => `${column} <> 0`).join(" OR ")}) ` +
    `AND ${dateColumn} BETWEEN $1::date AND $2::date`;
  const deleteSql =
    `DELETE FROM ${table} WHERE ${sharedColumn} <> '' ` +
    `AND ${dateColumn} BETWEEN $1::date AND $2::date`;
  const dropEmptySql =
    `DELETE FROM ${table} WHERE ${emptyWhenAllZero.map((c) => `${c} = 0`).join(" AND ")} ` +
    `AND ${dateColumn} BETWEEN $1::date AND $2::date`;

  let written = 0;
  for (const partition of partitions) {
    const perChunk = Math.max(1, Math.floor(MAX_PARAMS / columns.length));
    const bounds = [partition.from, partition.to];
    await fenced(sql, fence, () => sql.transaction((txn) => {
      // The fence first, so neither the reset nor the delete can commit without it.
      const write: Statement[] = [
        { text: resetSql, values: bounds },
        { text: deleteSql, values: bounds },
      ];
      for (let at = 0; at < partition.rows.length; at += perChunk) {
        write.push(insertFor(partition.rows.slice(at, at + perChunk)));
      }
      // Last, so it sees the inserts. Inside the transaction, so a row is
      // never observed emptied-but-not-yet-removed.
      write.push({ text: dropEmptySql, values: bounds });
      return fencedStatements(fence, write).map((s) => txn.query(s.text, s.values));
    }));
    written += partition.rows.length;
  }

  if (outsideRange.length) {
    written += await upsert(sql, { ...options, rows: outsideRange });
  }

  return written;
}

// ===========================================================================
// One transaction for a whole range
// ===========================================================================

/**
 * The most one transaction may carry.
 *
 * Neon's HTTP endpoint runs every statement of a non-interactive transaction
 * from one request body, documented at 64 MB. These limits sit well inside it,
 * so a request is never refused for its size after the work of building it:
 * 300,000 bound values is several times the largest realistic GA4 repair (ten
 * days of city and landing-page rows), and 16 MB of JSON is a quarter of the
 * documented ceiling.
 *
 * Beyond either limit the write is refused whole, before anything is sent.
 * Splitting it silently would be the one outcome this exists to prevent: a
 * range half-replaced and reported as done.
 */
export const MAX_TRANSACTION_VALUES = 300_000;
export const MAX_TRANSACTION_BYTES = 16 * 1024 * 1024;

/** Refused before sending: the range is too large to replace in one transaction. Nothing was written. */
export class TransactionTooLargeError extends Error {
  constructor(what: string, values: number, bytes: number) {
    super(
      `${what}: refused before writing anything. One transaction would carry ${values} values ` +
      `(${(bytes / 1024 / 1024).toFixed(1)} MB), beyond the ${MAX_TRANSACTION_VALUES}-value / ` +
      `${MAX_TRANSACTION_BYTES / 1024 / 1024} MB limit for an all-or-nothing write. Use a shorter range.`,
    );
    this.name = "TransactionTooLargeError";
  }
}

/**
 * Chunked `INSERT ... ON CONFLICT` statements, built but not sent.
 * The same SQL `upsert()` sends, for inclusion in a larger transaction.
 */
export function insertStatements(options: Omit<UpsertOptions, "fence">): Statement[] {
  const { table, columns, conflict, rows, touchColumn = "synced_at", updateColumns } = options;
  for (const name of [table, ...columns, ...conflict, ...(updateColumns ?? [])]) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  }
  const updatable = (updateColumns ?? columns).filter(
    (column) => !conflict.includes(column) && column !== touchColumn,
  );
  const setClause = [
    ...updatable.map((column) => `${column} = EXCLUDED.${column}`),
    ...(touchColumn && !columns.includes(touchColumn) ? [`${touchColumn} = now()`] : []),
  ].join(", ");
  const perChunk = Math.max(1, Math.floor(MAX_PARAMS / columns.length));
  const out: Statement[] = [];
  for (let at = 0; at < rows.length; at += perChunk) {
    const values: Array<string | number | boolean | null> = [];
    const placeholders = rows.slice(at, at + perChunk)
      .map((row) => `(${row.map((value) => { values.push(value); return `$${values.length}`; }).join(", ")})`)
      .join(", ");
    out.push({
      text:
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${placeholders} ` +
        `ON CONFLICT (${conflict.join(", ")}) ` +
        (setClause ? `DO UPDATE SET ${setClause}` : "DO NOTHING"),
      values,
    });
  }
  return out;
}

/**
 * Commits a list of statements as ONE transaction: every statement or none.
 *
 * Checked for size before anything is sent. A fence, when given, wraps the
 * write exactly as it does everywhere else in this file: its `before`
 * statements, its check, the write, its `after` statements.
 *
 * Errors are rethrown as they came. Whether a failure is definite (Postgres
 * said so, and rolled the transaction back) or unknown (the reply never
 * arrived) is the caller's question — see `isDefiniteDatabaseFailure`.
 */
export async function commitInOneTransaction(
  sql: SqlClient,
  write: Statement[],
  options: { what: string; fence?: WriteFence },
): Promise<void> {
  const statements = fencedStatements(options.fence, write);
  const values = statements.reduce((sum, s) => sum + s.values.length, 0);
  const bytes = Buffer.byteLength(JSON.stringify(statements.map((s) => ({ query: s.text, params: s.values }))));
  if (values > MAX_TRANSACTION_VALUES || bytes > MAX_TRANSACTION_BYTES) {
    throw new TransactionTooLargeError(options.what, values, bytes);
  }
  await fenced(sql, options.fence, () =>
    sql.transaction((txn) => statements.map((s) => txn.query(s.text, s.values))));
}

/**
 * Whether a failed write is KNOWN not to have committed.
 *
 * True only when the write was refused before sending, or Postgres itself
 * reported an error — it then aborted the transaction, so nothing in it was
 * kept. Anything else (a timeout, a dropped connection, a 5xx from the HTTP
 * endpoint, a reply that never arrived) may have happened after the commit,
 * and must be treated as an unknown outcome: re-read, never retry.
 */
export function isDefiniteDatabaseFailure(error: unknown): boolean {
  if (error instanceof TransactionTooLargeError) return true;
  const inner = error instanceof WriteFenceLostError ? error.cause : error;
  if (error instanceof WriteFenceLostError && inner === undefined) return true;
  const code = (inner as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);
}
