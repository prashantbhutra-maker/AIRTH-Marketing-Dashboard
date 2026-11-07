/**
 * TEMPORARY (T-23) — read-only consistency audit of the stored reporting tables.
 *
 * GET only. It reads four reporting tables, the channel policy and the stored
 * attribution figures, aggregates them in SQL and reports where they disagree.
 * It changes nothing, and a POST handler would imply otherwise.
 *
 * Why it exists on the server: DATABASE_URL and every Postgres variable are
 * stored as type Secret in Vercel and cannot be read back by the CLI, so these
 * questions cannot be asked from a laptop.
 *
 * Authorised by requireDiagnostic, not requireSession alone — this application
 * has one shared password and no role concept, so a session proves only that
 * somebody knew it. See lib/api/guard.ts.
 *
 * DELETE THIS ROUTE, lib/insights/data-accuracy.ts and requireDiagnostic once
 * the discrepancies are recorded.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireDiagnostic } from "@/lib/api/guard";
import { dataAccuracyAudit } from "@/lib/insights/data-accuracy";

/** Names this route in the server log; never returned to the caller. */
const ROUTE = "data-accuracy-audit";

export const dynamic = "force-dynamic";
/** Five aggregate queries over three years of daily rows. */
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = await requireDiagnostic(request);
  if (denied) return denied;

  try {
    const audit = await dataAccuracyAudit();
    return NextResponse.json(
      { ok: true, ...audit },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    /*
     * Generic to the caller, detailed in the log.
     *
     * failure() returns error.message, and a Postgres or Shopify message can
     * name a column, a table, a query shape or a host — implementation detail
     * that a diagnostic endpoint has no business handing back. The detail goes
     * to the Vercel function log, which only the project's own members can
     * read, and the caller gets a reference and nothing else.
     */
    const reference = Math.random().toString(36).slice(2, 10);
    console.error(`[%s] %s failed:`, reference, ROUTE, error);
    return NextResponse.json(
      {
        ok: false,
        error: "The diagnostic could not complete. Check the function logs for reference " + reference + ".",
        reference,
      },
      { status: 502, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}
