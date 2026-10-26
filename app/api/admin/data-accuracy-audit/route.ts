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
import { requireDiagnostic, failure } from "@/lib/api/guard";
import { dataAccuracyAudit } from "@/lib/insights/data-accuracy";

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
    // failure() keeps the message and drops the stack, so a malformed query
    // cannot return a trace naming the schema or the connection.
    return failure(error);
  }
}
