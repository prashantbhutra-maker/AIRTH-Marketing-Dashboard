/**
 * The on-demand backfill's two careful paths, kept out of the route so they
 * can be driven by tests against a real Postgres.
 *
 *   runCommerceBackfill — a Maintenance backfill of commerce: Shopify's rows,
 *     with the fetch bounded. Shiprocket has its own job (lib/sync/shiprocket).
 *
 *   runGuardedRepair — an approved historical repair, tied to an exact-row
 *     backup taken beforehand (ops/…/A-backup.sql). Strict validation before
 *     any write; the backup's guard and seal inside every write transaction;
 *     a read-back afterwards. It never retries and never rolls back: every
 *     outcome is reported for a person to decide on.
 *
 * External platforms are only read, through lib/http/client.ts and its
 * assertReadOnly guard. Writes go to AIRTH's own database and nowhere else.
 */

import { randomUUID } from "node:crypto";
import { recordSync, requireSql } from "@/lib/db/client";
import { isDefiniteDatabaseFailure, TransactionTooLargeError } from "@/lib/db/upsert";
import { shiftDays, today as reportingToday } from "@/lib/metrics/range";
import { syncCommerce, type CommerceSyncResult } from "./commerce";
import { syncAds } from "./ads";
import { syncAnalytics, readGa4Range, datesBetween } from "./analytics";
import {
  repairFence, repairState, isGuardRefusal, isValidBackupId,
  RepairRefusedError, UnknownRepairOutcomeError, PartialRepairError,
  type RepairKind, type ScopeState,
} from "./repair-guard";

/**
 * The same arithmetic the scheduled run uses (app/api/cron/all): 60 s of
 * function, 6 s of margin, 24 s for everything after the fetch. A backfill of
 * a few days writes far less than the scheduled 14, so the allowance is ample.
 */
export const BACKFILL_LIMIT_MS = 60_000;
export const BACKFILL_MARGIN_MS = 6_000;
export const BACKFILL_AFTER_FETCH_ALLOWANCE_MS = 24_000;
export const BACKFILL_COMMERCE_FETCH_BUDGET_MS =
  BACKFILL_LIMIT_MS - BACKFILL_MARGIN_MS - BACKFILL_AFTER_FETCH_ALLOWANCE_MS;

/** Repairs stop this many days before today: newer platform data is not final. */
export const REPAIR_SETTLE_DAYS = 3;

export type BackfillReport = {
  status: number;
  body: Record<string, unknown>;
};

/**
 * A Maintenance commerce backfill, bounded.
 *
 * Shiprocket is not part of it: its rows are kept by its own scheduled job.
 */
export async function runCommerceBackfill(
  start: string,
  end: string,
  options: { fetchBudgetMs?: number } = {},
): Promise<CommerceSyncResult> {
  const fetchBudgetMs = options.fetchBudgetMs ?? BACKFILL_COMMERCE_FETCH_BUDGET_MS;
  const outcome = await recordSync("backfill:commerce", async () => {
    const result = await syncCommerce(start, end, { fetchBudgetMs });
    return { result, rowsWritten: result.rowsWritten, skipped: result.skipped };
  });
  return outcome;
}

/** One repair run's identity, carried into every guarded transaction. */
export function newRepairToken(kind: RepairKind): string {
  return `${kind}:${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}:${randomUUID().slice(0, 8)}`;
}

/** Problems with a repair request itself, before anything is fetched. */
export function repairRequestProblems(
  kind: string,
  start: string,
  end: string,
  backupId: unknown,
  today: string = reportingToday(),
): string[] {
  const problems: string[] = [];
  if (!["commerce", "ads", "analytics"].includes(kind)) problems.push(`${kind} has no guarded repair`);
  if (!isValidBackupId(backupId)) problems.push("backupId must name the exact-row backup taken with A-backup.sql");
  const latest = shiftDays(today, -REPAIR_SETTLE_DAYS);
  if (end > latest) {
    problems.push(`a repair must end on or before ${latest}: platforms are still revising the last ${REPAIR_SETTLE_DAYS} days`);
  }
  return problems;
}

class UnexpectedRepairStateError extends Error {
  constructor(what: string, detail: string) {
    super(
      `UNEXPECTED STATE after the ${what} repair: ${detail}. The write committed, but the rows no longer ` +
      `read back as written — another session or sync may have written there the moment it committed. ` +
      `Stop and investigate; do not retry or roll back automatically.`,
    );
    this.name = "UnexpectedRepairStateError";
  }
}

const describe = (state: ScopeState[]) => state.map((s) => `${s.table}: ${s.state}`).join(", ");

/**
 * An approved repair, guarded by its exact-row backup.
 *
 * Commerce writes four tables in several transactions, each under the guard and
 * each sealing what it left. Meta and GA4 write their whole range in ONE
 * transaction. Whatever happens, the reply says exactly what was committed.
 */
export async function runGuardedRepair(
  kind: RepairKind,
  start: string,
  end: string,
  backupId: string,
  options: { token?: string; today?: string; fetchBudgetMs?: number } = {},
): Promise<BackfillReport> {
  const problems = repairRequestProblems(kind, start, end, backupId, options.today);
  if (problems.length) {
    return { status: 400, body: { ok: false, outcome: "refused", error: problems.join("; ") } };
  }
  const token = options.token ?? newRepairToken(kind);
  const fence = repairFence(kind, start, end, backupId, token);
  const what = `${kind} ${start} to ${end}`;
  const sql = requireSql();
  const began = Date.now();

  const readState = async (): Promise<ScopeState[] | null> => {
    try { return await repairState(sql, kind, start, end, backupId, token); } catch { return null; }
  };

  try {
    const result = await recordSync(`backfill:${kind}`, async () => {
      let rowsWritten = 0;
      let warnings: string[] = [];
      if (kind === "commerce") {
        const outcome = await syncCommerce(start, end, {
          fence, fetchBudgetMs: options.fetchBudgetMs ?? BACKFILL_COMMERCE_FETCH_BUDGET_MS,
        });
        if (outcome.skipped) throw new RepairRefusedError(`${what} repair`, ["another sync holds the shared rows; nothing was fetched"]);
        if (outcome.officialFailed) {
          throw new RepairRefusedError(`${what} repair`, [`Shopify could not be read: ${outcome.warnings.find((w) => /Shopify/.test(w)) ?? "unknown"}`]);
        }
        rowsWritten = outcome.rowsWritten;
        warnings = outcome.warnings;
      } else if (kind === "ads") {
        const outcome = await syncAds(start, end, { strict: true, fence });
        rowsWritten = outcome.rowsWritten;
        warnings = outcome.warnings;
        // Read back what the transaction left and compare it, row by row, with
        // what was sent. Days Meta reported no delivery for hold no row, by design.
        const sent = outcome.written;
        if (!sent) throw new UnexpectedRepairStateError(what, "the Meta write did not report what it sent");
        const stored = (await sql.query(
          `SELECT to_char(date, 'YYYY-MM-DD') AS date, account_id, spend::float8 AS spend, impressions::float8 AS impressions, clicks::float8 AS clicks
             FROM platform_daily WHERE platform = 'meta' AND date BETWEEN $1::date AND $2::date`,
          [start, end],
        )) as Array<{ date: string; account_id: string; spend: number; impressions: number; clicks: number }>;
        const ads = (await sql.query(
          `SELECT count(*)::int AS n FROM campaign_daily WHERE platform = 'meta' AND date BETWEEN $1::date AND $2::date`,
          [start, end],
        )) as Array<{ n: number }>;
        const mismatch = sent.daily.filter((row) => !stored.some((got) =>
          got.date === row.date && got.account_id === row.accountId && Math.abs(Number(got.spend) - row.spend) < 0.005 &&
          Number(got.impressions) === row.impressions && Number(got.clicks) === row.clicks));
        if (stored.length !== sent.daily.length || mismatch.length || Number(ads[0]?.n) !== sent.adRows) {
          throw new UnexpectedRepairStateError(what,
            `sent ${sent.daily.length} account-days and ${sent.adRows} ad rows; platform_daily holds ${stored.length} ` +
            `(${mismatch.length} not as sent) and campaign_daily ${ads[0]?.n}`);
        }
      } else {
        const outcome = await syncAnalytics(start, end, { strict: true, fence });
        if (outcome.skipped) throw new RepairRefusedError(`${what} repair`, ["another sync holds the shared rows; nothing was fetched"]);
        rowsWritten = outcome.rowsWritten;
        warnings = outcome.warnings;
        // Read back what the transaction left and compare it, date by date,
        // with what was sent.
        const stored = await readGa4Range(sql, start, end);
        for (const sent of outcome.written ?? []) {
          const got = stored.find((row) => row.date === sent.date);
          if (!got || got.daily !== sent.daily || got.geography !== sent.geography || got.traffic !== sent.traffic) {
            throw new UnexpectedRepairStateError(what, `${sent.date} sent ${JSON.stringify(sent)} but reads ${JSON.stringify(got ?? null)}`);
          }
        }
      }

      const state = await repairState(sql, kind, start, end, backupId, token);
      if (state.some((s) => s.state === "unexpected")) {
        throw new UnexpectedRepairStateError(what, describe(state));
      }
      if (kind === "analytics") {
        // A GA4 range is one transaction: all of it, or the guard would have
        // refused. Every date must now hold data. (A Meta range is read back
        // row by row above: Meta has days without delivery, GA4 has no days
        // without sessions.)
        const table = "sessions_daily";
        const where = "sessions > 0";
        const held = (await sql.query(
          `SELECT count(DISTINCT date)::int AS n FROM ${table} WHERE ${where} AND date BETWEEN $1::date AND $2::date`,
          [start, end],
        )) as Array<{ n: number }>;
        const expected = datesBetween(start, end).length;
        if (Number(held[0]?.n) !== expected) {
          throw new UnexpectedRepairStateError(what, `${held[0]?.n} of ${expected} dates hold data in ${table}`);
        }
      }
      return { result: { rowsWritten, warnings, state }, rowsWritten };
    });

    return {
      status: 200,
      body: {
        ok: true, outcome: "committed", connector: kind, range: { start, end },
        repair: { backupId, token, state: result.state },
        rowsWritten: result.rowsWritten, warnings: result.warnings,
        durationMs: Date.now() - began,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UnexpectedRepairStateError) {
      return { status: 500, body: { ok: false, outcome: "unexpected", error: message, state: await readState() } };
    }

    // Refused before writing, or Postgres said no: nothing in THAT transaction
    // committed. For a single-transaction repair that is the whole story; for
    // commerce, earlier transactions may have committed, and the state says.
    const definite = error instanceof RepairRefusedError || error instanceof TransactionTooLargeError ||
      isGuardRefusal(error) || isDefiniteDatabaseFailure(error);
    const state = await readState();
    if (definite) {
      if (state && state.some((s) => s.state === "written")) {
        const partial = new PartialRepairError(what, error, state);
        return { status: 500, body: { ok: false, outcome: "partial", error: partial.message, state } };
      }
      return {
        // 422: refused by a check, nothing sent or rolled back. 500: Postgres itself failed the write.
        status: error instanceof RepairRefusedError || error instanceof TransactionTooLargeError || isGuardRefusal(error) ? 422 : 500,
        body: {
          ok: false, outcome: "refused", error: `${message} Nothing was written.`,
          state, problems: error instanceof RepairRefusedError ? error.problems : undefined,
        },
      };
    }
    const unknown = new UnknownRepairOutcomeError(what, error, state);
    return { status: 502, body: { ok: false, outcome: "unknown", error: unknown.message, state } };
  }
}

export { datesBetween };
