/**
 * Backfill one window of history, on demand, from the dashboard.
 *
 * History the pipeline never collected cannot appear on its own — something has
 * to go and fetch it once. That something should be the dashboard, not a script
 * on somebody's laptop: a laptop is not part of the system, it cannot be audited,
 * and work done from one leaves no record of who did it or when.
 *
 * One bounded window per call, because a serverless function is stopped at 60
 * seconds and a two-year backfill takes about ten minutes. The caller walks the
 * range a month at a time and can stop, resume, or repeat any part of it: every
 * write is an upsert on the natural key, so a repeated month overwrites itself
 * rather than doubling.
 *
 * Runs are recorded in sync_runs like any other, so a backfill is visible on the
 * Data health screen next to the scheduled syncs rather than being invisible
 * work that happened to the database.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { recordSync } from "@/lib/db/client";
import { CONNECTORS, CONNECTOR_NAMES, isConnector } from "@/lib/sync/registry";
import { syncAirQuality } from "@/lib/sync/air-quality";
import { runCommerceBackfill, runGuardedRepair } from "@/lib/sync/backfill-run";
import type { RepairKind } from "@/lib/sync/repair-guard";
import { daysBetween, isValidDate } from "@/lib/dashboard/range";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** A month plus a day of slack. Beyond this the function is stopped mid-write. */
const MAX_WINDOW_DAYS = 32;

export async function POST(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const body = (await request.json()) as {
      connector?: string;
      start?: string;
      end?: string;
      /** Air quality only: refuse unless the range holds no rows at all. */
      expectEmpty?: boolean;
      /**
       * Commerce, ads or analytics: an approved repair, tied to the exact-row
       * backup of this id (ops/…/A-backup.sql). Strict, guarded, never retried.
       */
      backupId?: string;
    };

    // `isConnector` rather than `connector in CONNECTORS`, which was a bug:
    // `in` walks the prototype chain, so "toString" and "constructor" passed
    // the check and were then called as if they were connectors.
    const connector = String(body.connector ?? "");
    if (!isConnector(connector)) {
      return NextResponse.json(
        { ok: false, error: `Unknown connector. Expected one of: ${CONNECTOR_NAMES.join(", ")}.` },
        { status: 400 },
      );
    }

    const start = String(body.start ?? "");
    const end = String(body.end ?? "");
    if (!isValidDate(start) || !isValidDate(end)) {
      return NextResponse.json({ ok: false, error: "start and end must be YYYY-MM-DD dates." }, { status: 400 });
    }
    if (start > end) {
      return NextResponse.json({ ok: false, error: "start must not be after end." }, { status: 400 });
    }

    const span = daysBetween(start, end);
    if (span > MAX_WINDOW_DAYS) {
      return NextResponse.json(
        {
          ok: false,
          error: `That window is ${span} days. Request at most ${MAX_WINDOW_DAYS} at a time — the function is stopped at 60 seconds.`,
        },
        { status: 400 },
      );
    }

    const began = Date.now();

    // An approved repair: its own path, which reports committed, refused,
    // partial or unknown — never a bare success over a range it did not finish.
    if (body.backupId !== undefined) {
      const report = await runGuardedRepair(connector as RepairKind, start, end, String(body.backupId));
      return NextResponse.json(report.body, { status: report.status });
    }

    // Commerce is bounded: Shiprocket's walk gets the same fetch budget the
    // scheduled run gives it, on its own deadline, and its outcome is recorded
    // as backfill:shiprocket. Unbounded, a slow Shiprocket held the function
    // until Vercel stopped it — before any write, with the run left 'running'.
    const result = connector === "commerce"
      ? await runCommerceBackfill(start, end)
      : await recordSync(`backfill:${connector}`, async () => {
      // An air-quality backfill is a repair of finished days, so it is strict:
      // every zone, every date, all 24 hours, or nothing written. Only here —
      // the scheduled run and rebuilds keep their own behaviour.
      const run = connector === "air-quality"
        ? (s: string, e: string) => syncAirQuality(s, e, { strict: true, expectEmpty: body.expectEmpty === true })
        : CONNECTORS[connector];
      const outcome = (await run(start, end)) as
        { rowsWritten?: number; warnings?: string[]; skipped?: boolean };
      return { result: outcome, rowsWritten: Number(outcome?.rowsWritten) || 0 };
    });

    const outcome = result as { rowsWritten?: number; warnings?: string[]; skipped?: boolean };

    // Said plainly rather than reported as a zero-row success. Maintenance
    // walks a range month by month, so a silent "0 rows" would look like a
    // month with no data and the operator would move on past it.
    if (outcome?.skipped) {
      return NextResponse.json(
        {
          ok: false,
          connector,
          range: { start, end },
          skipped: true,
          error:
            "Another sync is already writing this data, so nothing was fetched. " +
            "Nothing was lost — wait a moment and run this month again.",
        },
        { status: 409 },
      );
    }

    return NextResponse.json({
      ok: true,
      connector,
      range: { start, end },
      days: span,
      rowsWritten: Number(outcome?.rowsWritten) || 0,
      // Returned so the screen can show what the sync decided, not only how
      // many rows it wrote. The commerce sync names every channel it counted
      // and every one it excluded, and that is the whole diagnosis — without
      // it a wrong total is just a number somebody has to argue with.
      warnings: outcome?.warnings ?? [],
      durationMs: Date.now() - began,
    });
  } catch (error) {
    return failure(error);
  }
}
