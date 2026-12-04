/**
 * Ties an approved historical repair to its exact-row backup, inside the
 * repair's own write transaction.
 *
 * The operator takes the backup first (ops/…/A-backup.sql): the exact rows the
 * repair may change, and a fingerprint of them. Without a tie between that
 * backup and the write, three windows stay open:
 *
 *   1. Between the backup and the repair, a sync changes a row. The repair
 *      overwrites it; a later rollback restores the backup and loses that
 *      change silently.
 *   2. Between the repair and a separate "seal" step, a sync changes a row.
 *      The seal records the changed state as the repair's own, and a rollback
 *      then wipes the change.
 *   3. While the repair writes, another session writes the same rows.
 *
 * So every transaction the repair makes runs, in order:
 *
 *   SET LOCAL lock_timeout  — waits at most a few seconds for a lock, then fails cleanly
 *   LOCK TABLE … SHARE ROW EXCLUSIVE — no other session can write these tables until commit
 *   GUARD  — raises unless every backed-up scope still holds exactly what the
 *            backup (or this run's previous transaction) recorded
 *   …the write…
 *   SEAL   — records each scope's new fingerprint, in the same transaction
 *
 * Windows 1 and 3 become refusals; window 2 no longer exists, because the
 * seal commits with the write.
 *
 * Nothing here talks to an external platform. It reads and writes AIRTH's own
 * database only, and only when a caller passes a backup id — the scheduled
 * syncs never do.
 */

import type { SqlClient } from "@/lib/db/client";
import type { WriteFence } from "@/lib/db/upsert";

export const REPAIR_BACKUP_TABLE = "ops_repair_backup";

/** Raised by the guard. A definite refusal: the transaction rolled back. */
export const GUARD_SQLSTATE = "AR001";

/**
 * Every scope's fingerprint. Must match A-backup.sql, B-verify.sql and
 * C-rollback.sql character for character, or nothing will ever agree.
 */
export const FINGERPRINT_SQL =
  "md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), ''))";

export type RepairKind = "commerce" | "ads" | "analytics";
export type RepairScope = { table: string; where: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BACKUP_ID = /^[a-z0-9][a-z0-9._-]{2,79}$/;
const TOKEN = /^[a-z0-9:._-]{8,120}$/;

export function isValidBackupId(value: unknown): value is string {
  return typeof value === "string" && BACKUP_ID.test(value);
}

/**
 * The rows each repair may change, as the WHERE clause the backup must use.
 *
 * A Shopify repair owns Shopify's ledger rows, its order geography, and the
 * channelled halves of the two shared tables. A Meta repair owns Meta's rows
 * of the platform and campaign tables. A GA4 repair owns the sessions table and
 * the unchannelled (GA4) halves of the shared tables. Nothing else.
 */
export function repairScopes(kind: RepairKind, startDate: string, endDate: string): RepairScope[] {
  if (!DATE.test(startDate) || !DATE.test(endDate) || startDate > endDate) {
    throw new Error(`Invalid repair range ${startDate}..${endDate}`);
  }
  const range = `date BETWEEN '${startDate}' AND '${endDate}'`;
  switch (kind) {
    case "commerce":
      return [
        { table: "commerce_daily", where: `${range} AND source = 'shopify'` },
        { table: "order_geo_daily", where: `${range} AND source = 'shopify'` },
        { table: "geo_daily", where: `${range} AND channel <> ''` },
        { table: "traffic_daily", where: `${range} AND channel <> ''` },
      ];
    case "ads":
      return [
        { table: "platform_daily", where: `${range} AND platform = 'meta'` },
        { table: "campaign_daily", where: `${range} AND platform = 'meta'` },
      ];
    case "analytics":
      return [
        { table: "sessions_daily", where: range },
        { table: "geo_daily", where: `${range} AND channel = ''` },
        { table: "traffic_daily", where: `${range} AND channel = ''` },
      ];
  }
}

/** A SQL string literal. Inputs here come from this file's own validated values. */
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

/**
 * The fence a guarded repair writes under.
 *
 * `token` identifies one repair run. Its first transaction may only start from
 * the backup's own state; each later transaction of the same run may only
 * start from what the previous one sealed. A second run against an already
 * used backup is refused — re-running a repair is a decision, not a retry.
 */
export function repairFence(
  kind: RepairKind,
  startDate: string,
  endDate: string,
  backupId: string,
  token: string,
): WriteFence {
  if (!isValidBackupId(backupId)) throw new Error(`Invalid backup id: ${backupId}`);
  if (!TOKEN.test(token)) throw new Error(`Invalid repair token: ${token}`);
  const scopes = repairScopes(kind, startDate, endDate);
  const expected = literal(JSON.stringify(Object.fromEntries(scopes.map((s) => [s.table, s.where]))));
  const id = literal(backupId);
  const run = literal(token);
  const raise = (message: string, ...args: string[]) =>
    `RAISE EXCEPTION ${literal(`REPAIR GUARD: ${message} Nothing was written.`)}${args.length ? ", " + args.join(", ") : ""} USING ERRCODE = '${GUARD_SQLSTATE}';`;

  const guard = `DO $guard$
DECLARE
  expected jsonb := ${expected}::jsonb;
  t text; w text; live text; n int;
  r_scope text; r_before text; r_after text; r_by text; r_restored timestamptz;
BEGIN
  IF to_regclass('public.${REPAIR_BACKUP_TABLE}') IS NULL THEN
    ${raise("there is no exact-row backup table. Run A-backup.sql first.")}
  END IF;
  EXECUTE 'SELECT count(*) FROM ${REPAIR_BACKUP_TABLE} WHERE repair_id = $1' INTO n USING ${id};
  IF n <> (SELECT count(*) FROM jsonb_object_keys(expected)) THEN
    ${raise("backup % covers % table(s); this repair writes %.", id, "n", "(SELECT count(*) FROM jsonb_object_keys(expected))")}
  END IF;
  FOR t, w IN SELECT key, value FROM jsonb_each_text(expected) LOOP
    r_scope := NULL;
    EXECUTE 'SELECT scope, before_fp, after_fp, sealed_by, restored_at FROM ${REPAIR_BACKUP_TABLE} WHERE repair_id = $1 AND table_name = $2'
      INTO r_scope, r_before, r_after, r_by, r_restored USING ${id}, t;
    IF r_scope IS NULL THEN ${raise("backup % has no copy of %.", id, "t")} END IF;
    IF r_scope IS DISTINCT FROM w THEN ${raise("backup % for % covers [%], but this repair writes [%].", id, "t", "r_scope", "w")} END IF;
    IF r_restored IS NOT NULL THEN ${raise("backup % has already been rolled back.", id)} END IF;
    IF r_after IS NOT NULL AND r_by IS DISTINCT FROM ${run} THEN
      ${raise("backup % was already used by repair run %; a repair is not re-run against the same backup.", id, "r_by")}
    END IF;
    EXECUTE format('SELECT ${FINGERPRINT_SQL.replace(/'/g, "''")} FROM %I x WHERE %s', t, w) INTO live;
    IF live IS DISTINCT FROM COALESCE(r_after, r_before) THEN
      ${raise("% changed after the backup was taken (a sync or another session wrote there).", "t")}
    END IF;
  END LOOP;
END
$guard$`;

  const seal = `DO $seal$
DECLARE
  expected jsonb := ${expected}::jsonb;
  t text; w text; live text;
BEGIN
  FOR t, w IN SELECT key, value FROM jsonb_each_text(expected) LOOP
    EXECUTE format('SELECT ${FINGERPRINT_SQL.replace(/'/g, "''")} FROM %I x WHERE %s', t, w) INTO live;
    EXECUTE 'UPDATE ${REPAIR_BACKUP_TABLE} SET after_fp = $1, sealed_at = now(), sealed_by = $2 WHERE repair_id = $3 AND table_name = $4'
      USING live, ${run}, ${id}, t;
  END LOOP;
END
$seal$`;

  const tables = scopes.map((s) => s.table).join(", ");
  return {
    text: guard,
    values: [],
    // The guard reports itself by SQLSTATE; any other failure is rethrown as it came.
    check: { text: "SELECT true AS held", values: [] },
    what: `the exact-row backup ${backupId} no longer matches the rows this repair would replace`,
    before: [
      { text: "SET LOCAL lock_timeout = '5s'", values: [] },
      { text: `LOCK TABLE ${tables} IN SHARE ROW EXCLUSIVE MODE`, values: [] },
    ],
    after: [{ text: seal, values: [] }],
  };
}

/** True when an error is the guard refusing. The transaction rolled back. */
export function isGuardRefusal(error: unknown): boolean {
  const seen = new Set<unknown>();
  let at: unknown = error;
  while (at && typeof at === "object" && !seen.has(at)) {
    seen.add(at);
    if ((at as { code?: unknown }).code === GUARD_SQLSTATE) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

export type ScopeState = {
  table: string;
  /** unchanged: as backed up, never written. written: this run's sealed state. unexpected: neither. */
  state: "unchanged" | "written" | "unexpected";
};

/**
 * What a guarded repair actually left, read without writing anything.
 *
 * Used after a failure or a lost reply, never to decide a retry. A scope is
 * "written" only if the live rows match a seal made by THIS run's token —
 * which can only exist if that transaction committed.
 */
export async function repairState(
  sql: SqlClient,
  kind: RepairKind,
  startDate: string,
  endDate: string,
  backupId: string,
  token: string,
): Promise<ScopeState[]> {
  const out: ScopeState[] = [];
  for (const scope of repairScopes(kind, startDate, endDate)) {
    const held = (await sql.query(
      `SELECT before_fp, after_fp, sealed_by FROM ${REPAIR_BACKUP_TABLE} WHERE repair_id = $1 AND table_name = $2`,
      [backupId, scope.table],
    )) as Array<{ before_fp: string; after_fp: string | null; sealed_by: string | null }>;
    const live = (await sql.query(
      `SELECT ${FINGERPRINT_SQL} AS fp FROM ${scope.table} x WHERE ${scope.where}`,
      [],
    )) as Array<{ fp: string }>;
    const row = held[0];
    const now = live[0]?.fp;
    let state: ScopeState["state"] = "unexpected";
    if (row && row.sealed_by === token && row.after_fp && now === row.after_fp) {
      state = row.after_fp === row.before_fp ? "unchanged" : "written";
    } else if (row && row.sealed_by !== token && now === row.before_fp) {
      state = "unchanged";
    }
    out.push({ table: scope.table, state });
  }
  return out;
}

/** A repair that wrote nothing, because a check refused it first. */
export class RepairRefusedError extends Error {
  readonly problems: string[];
  constructor(what: string, problems: string[]) {
    const shown = problems.slice(0, 25);
    super(
      `${what} refused; nothing was written. ${problems.length} problem(s): ${shown.join("; ")}` +
      (problems.length > shown.length ? `; and ${problems.length - shown.length} more` : ""),
    );
    this.name = "RepairRefusedError";
    this.problems = problems;
  }
}

/**
 * The write was sent and its result never came back. It may have committed.
 * Never retried, never rolled back automatically.
 */
export class UnknownRepairOutcomeError extends Error {
  readonly state: ScopeState[] | null;
  constructor(what: string, cause: unknown, state: ScopeState[] | null) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const read = state
      ? ` Re-read afterwards: ${state.map((s) => `${s.table} ${s.state}`).join(", ")}.`
      : " The database could not be re-read either.";
    super(
      `UNKNOWN WRITE OUTCOME for ${what}: the write was sent but not confirmed (${reason}).${read} ` +
      `Do not retry. Check the backup and the rows, then decide.`,
    );
    this.name = "UnknownRepairOutcomeError";
    this.state = state;
  }
}

/**
 * Some of a multi-transaction repair committed and the rest did not.
 * Never reported as success; the committed scopes are named.
 */
export class PartialRepairError extends Error {
  readonly state: ScopeState[];
  constructor(what: string, cause: unknown, state: ScopeState[]) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const written = state.filter((s) => s.state === "written").map((s) => s.table);
    super(
      `PARTIAL REPAIR for ${what}: stopped by ${reason}. Committed: ${written.length ? written.join(", ") : "nothing"}. ` +
      `Not committed: ${state.filter((s) => s.state !== "written").map((s) => `${s.table} (${s.state})`).join(", ") || "nothing"}. ` +
      `The range is NOT reconciled. Do not retry; decide on rollback (C-rollback.sql) or completion.`,
    );
    this.name = "PartialRepairError";
    this.state = state;
  }
}
