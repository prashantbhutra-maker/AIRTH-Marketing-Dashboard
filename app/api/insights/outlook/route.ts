/**
 * What is coming, and how this period compares with the same one in past years.
 *
 * Both answers come from the same daily series the rest of the dashboard uses,
 * and from the same seasonal model the spike detector uses. That is deliberate:
 * a forecast built on a second model would disagree with the spike tracker
 * about what "normal" means, and both would be quoted in the same meeting.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { resolveRange } from "@/lib/metrics/range";
import { getDaily } from "@/lib/sources";
import { forecast, backtest } from "@/lib/insights/forecast";
import { yearOnYear, annualGrowth } from "@/lib/insights/year-on-year";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Enough history for three prior years plus the seasonal windows they need. */
const HISTORY_DAYS = 1095;

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const params = request.nextUrl.searchParams;
    const { start, end } = resolveRange(params);

    const horizonRaw = Number(params.get("horizon") || 14);
    const horizon = Math.min(60, Math.max(1, Number.isFinite(horizonRaw) ? horizonRaw : 14));

    // Which prior years to set this period against. Explicit rather than a
    // count, so a year everyone knows was an outlier can be left out instead
    // of quietly dragging an average.
    const yearsParam = (params.get("years") || "1,2")
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isInteger(value) && value >= 1 && value <= 5);
    const years = yearsParam.length ? [...new Set(yearsParam)] : [1, 2];

    const daily = await getDaily(HISTORY_DAYS);
    const rows = daily.value;

    // Festival alignment by default: Diwali moved from 20 October 2025 to
    // 8 November 2026, and a date-aligned comparison sets an ordinary
    // Wednesday against the biggest shopping day of the previous year.
    const align = params.get("align") === "calendar" ? "calendar" : "festival";

    const outlook = forecast(rows, horizon);

    // The run-up to the projection, so the chart can show where the line has
    // been. Twice the horizon: enough to judge whether the forecast continues
    // the trend or departs from it, without compressing it to a sliver.
    const history = rows.slice(-Math.min(rows.length, horizon * 2)).map((row) => ({
      date: row.date,
      revenue: Number(row.revenue) || 0,
    }));
    const recent = backtest(rows, Math.min(30, horizon));
    const comparison = start && end ? yearOnYear(rows, start, end, years, align) : null;

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        available: rows.length > 0,
        forecast: outlook,
        history,
        backtest: recent,
        align,
        yearOnYear: comparison,
        annualGrowth: comparison ? annualGrowth(comparison) : null,
        historyDays: rows.length,
      },
      { headers: { "Cache-Control": "private, max-age=300, stale-while-revalidate=900" } },
    );
  } catch (error) {
    return failure(error);
  }
}
