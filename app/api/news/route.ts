/**
 * Market and category news.
 *
 * Context for interpreting a spike or a slump — never presented as a cause.
 * The crawler stores only headline, source, and link; it does not reproduce
 * article bodies.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getNews } from "@/lib/sources";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const requested = Number(request.nextUrl.searchParams.get("limit") || 20);
    const limit = Math.min(60, Math.max(1, Number.isFinite(requested) ? requested : 20));
    const items = await getNews(limit);
    return NextResponse.json(
      { ok: true, items, available: items.length > 0 },
      { headers: { "Cache-Control": "private, max-age=300, stale-while-revalidate=900" } },
    );
  } catch (error) {
    return failure(error);
  }
}
