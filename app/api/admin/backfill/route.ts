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
import { syncCommerce } from "@/lib/sync/commerce";
import { syncAnalytics } from "@/lib/sync/analytics";
import { syncAds } from "@/lib/sync/ads";
import { syncAirQuality } from "@/lib/sync/air-quality";
import { syncZoneAirResponse } from "@/lib/sync/zone-air-response";
import { daysBetween, isValidDate } from "@/lib/dashboard/range";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** A month plus a day of slack. Beyond this the function is stopped mid-write. */
const MAX_WINDOW_DAYS = 32;

const CONNECTORS = {
  commerce: syncCommerce,
  analytics: syncAnalytics,
  ads: syncAds,
  "air-quality": syncAirQuality,
  /**
   * The start date is deliberately ignored.
   *
   * Every other connector fetches a window. This one measures a relationship
   * over everything stored, so a window is meaningless to it — asking for
   * "October" would produce an October-only measurement that then overwrote
   * the two-year one. The end date is honoured, because it is what the stored
   * row records as the window it covers.
   */
  "zone-air-response": (_start: string, end: string) => syncZoneAirResponse(end),
} as const;

type Connector = keyof typeof CONNECTORS;

export async function POST(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const body = (await request.json()) as {
      connector?: string;
      start?: string;
      end?: string;
    };

    const connector = String(body.connector ?? "") as Connector;
    if (!(connector in CONNECTORS)) {
      return NextResponse.json(
        { ok: false, error: `Unknown connector. Expected one of: ${Object.keys(CONNECTORS).join(", ")}.` },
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
    const result = await recordSync(`backfill:${connector}`, async () => {
      const outcome = (await CONNECTORS[connector](start, end)) as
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
