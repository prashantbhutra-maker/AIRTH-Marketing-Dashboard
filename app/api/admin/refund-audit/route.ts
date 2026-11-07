/**
 * TEMPORARY (T-23) — read-only Shopify financial evidence for the refund question.
 *
 * GET only, and deliberately so. Every other admin route in this directory
 * writes; this one observes. A POST handler would invite the assumption that
 * it corrects what it finds, and it does not: the worst it can do is take
 * time and spend Shopify quota.
 *
 * Why it exists at all: `currentTotalPriceSet - totalRefundedSet` is used as
 * revenue in nine places, and Shopify documents `currentTotalPriceSet` as the
 * total AFTER returns. Settling whether that double-deducts needs fields the
 * ordinary sync does not carry, and the credentials live only here — they are
 * stored as Secret in Vercel and cannot be read by a local script, so there is
 * no way to ask this question from a laptop.
 *
 * DELETE THIS ROUTE, lib/insights/refund-audit.ts and the connector's
 * fetchOrderFinancials / introspectOrderFields once the formula is documented.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireDiagnostic } from "@/lib/api/guard";
import { refundAudit, MAX_PER_BUCKET } from "@/lib/insights/refund-audit";

/** Names this route in the server log; never returned to the caller. */
const ROUTE = "refund-audit";

export const dynamic = "force-dynamic";
/** Eight bounded Shopify queries; the default ten seconds is too tight. */
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = await requireDiagnostic(request);
  if (denied) return denied;

  // Bounded before it reaches the connector. An unbounded `per` would turn a
  // diagnostic into a crawl and be stopped mid-fetch by the function timeout.
  const requested = Number(request.nextUrl.searchParams.get("per") ?? "8");
  const per = Number.isFinite(requested)
    ? Math.max(1, Math.min(MAX_PER_BUCKET, Math.floor(requested)))
    : 8;

  try {
    const audit = await refundAudit(per);
    return NextResponse.json(
      { ok: true, ...audit },
      // Financial evidence that a person is about to make a decision from must
      // never be served from a cache; and no CDN should retain it either.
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
