/** Search terms and keywords — which queries are absorbing spend. */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getSql } from "@/lib/db/client";
import { resolveRange } from "@/lib/metrics/range";
import { summariseTerms, wastedTerms, wastedSpendTotal } from "@/lib/metrics/search-terms";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const sql = getSql();
    if (!sql) {
      return NextResponse.json({ ok: true, range: { start, end }, terms: [], wasted: [], wastedTotal: 0, available: false });
    }

    const rows = await sql`
      SELECT kind, campaign_name, term, match_type,
             SUM(spend)::float8 AS spend,
             SUM(impressions)::bigint AS impressions,
             SUM(clicks)::bigint AS clicks,
             SUM(google_conversions)::float8 AS google_conversions
      FROM search_terms_daily
      WHERE date BETWEEN ${start}::date AND ${end}::date
      GROUP BY kind, campaign_name, term, match_type
    `;

    const summaries = summariseTerms(
      rows.map((row) => ({
        term: String(row.term ?? ""),
        kind: String(row.kind ?? ""),
        campaignName: String(row.campaign_name ?? ""),
        matchType: String(row.match_type ?? ""),
        spend: Number(row.spend) || 0,
        impressions: Number(row.impressions) || 0,
        clicks: Number(row.clicks) || 0,
        googleConversions: Number(row.google_conversions) || 0,
      })),
    );

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        terms: summaries.filter((entry) => entry.kind === "search_term").slice(0, 40),
        keywords: summaries.filter((entry) => entry.kind === "keyword").slice(0, 40),
        wasted: wastedTerms(summaries).slice(0, 15),
        wastedTotal: wastedSpendTotal(summaries),
        available: summaries.length > 0,
      },
      { headers: { "Cache-Control": "private, max-age=60, stale-while-revalidate=300" } },
    );
  } catch (error) {
    return failure(error);
  }
}
