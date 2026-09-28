/**
 * Order geography as a CSV download.
 *
 * The screen is for reading; this is for the work that follows — handing a
 * pincode list to a media buyer, sizing installation capacity in a city,
 * choosing where a channel partner is worth having. Those happen in a
 * spreadsheet, and asking someone to retype what is already on screen is how
 * numbers get transcribed wrong.
 *
 * Two shapes, because the two uses are different: a summary, one row per place
 * over the whole range, which is what the screen shows; and daily, one row per
 * place per day, for anyone who needs to see a trend rather than a total.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { resolveRange } from "@/lib/metrics/range";
import { orderGeography } from "@/lib/sources/postgres";

export const dynamic = "force-dynamic";

/**
 * One CSV field, escaped.
 *
 * A field is quoted when it contains a comma, a quote or a newline, and inner
 * quotes are doubled — RFC 4180. Indian city names carry commas often enough
 * ("Bengaluru, Rural") that skipping this silently shifts every later column.
 */
function field(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const row = (cells: Array<string | number | null>): string => cells.map(field).join(",");

/** Two decimals, no thousands separators — a spreadsheet must read it as a number. */
const amount = (value: number): string => (Math.round(value * 100) / 100).toFixed(2);

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const daily = request.nextUrl.searchParams.get("granularity") === "daily";
    // Shopify unless asked otherwise: it is the only source with more than two
    // months of pincode history.
    const sourceParam = request.nextUrl.searchParams.get("source");
    const source = sourceParam === "shiprocket" ? "shiprocket" : "shopify";
    const rows = await orderGeography(start, end, source);

    const lines: string[] = [];

    if (daily) {
      lines.push(row(["Date", "State", "City", "Pincode", "Orders", "Revenue", "AOV", "Cancelled", "Cancelled revenue", "Returned", "Returned revenue"]));
      for (const item of rows) {
        lines.push(row([
          item.date, item.state, item.city, item.pincode,
          item.orders, amount(item.revenue),
          amount(item.orders ? item.revenue / item.orders : 0),
          item.cancelled, amount(item.cancelledRevenue),
          item.returned, amount(item.returnedRevenue),
        ]));
      }
    } else {
      const totals = new Map<string, {
        state: string; city: string; pincode: string;
        orders: number; revenue: number; cancelled: number; cancelledRevenue: number;
        returned: number; returnedRevenue: number; days: Set<string>;
      }>();

      for (const item of rows) {
        const key = `${item.state}|${item.city}|${item.pincode}`;
        const entry = totals.get(key) ?? {
          state: item.state, city: item.city, pincode: item.pincode,
          orders: 0, revenue: 0, cancelled: 0, cancelledRevenue: 0,
          returned: 0, returnedRevenue: 0, days: new Set<string>(),
        };
        entry.orders += item.orders;
        entry.revenue += item.revenue;
        entry.cancelled += item.cancelled;
        entry.cancelledRevenue += item.cancelledRevenue;
        entry.returned += item.returned;
        entry.returnedRevenue += item.returnedRevenue;
        if (item.orders > 0) entry.days.add(item.date);
        totals.set(key, entry);
      }

      const totalOrders = [...totals.values()].reduce((sum, item) => sum + item.orders, 0);

      lines.push(row([
        "State", "City", "Pincode", "Orders", "Revenue", "AOV",
        "Share of orders %", "Days with an order", "Cancelled", "Cancelled revenue",
        "Returned", "Returned revenue",
      ]));

      for (const item of [...totals.values()].sort((a, b) => b.orders - a.orders || b.revenue - a.revenue)) {
        lines.push(row([
          item.state, item.city, item.pincode,
          item.orders, amount(item.revenue),
          amount(item.orders ? item.revenue / item.orders : 0),
          totalOrders ? ((item.orders / totalOrders) * 100).toFixed(2) : "0.00",
          item.days.size,
          item.cancelled, amount(item.cancelledRevenue),
          item.returned, amount(item.returnedRevenue),
        ]));
      }
    }

    const filename = `airth-order-geography-${daily ? "daily-" : ""}${start}-to-${end}.csv`;

    return new NextResponse(
      // A byte-order mark, so Excel reads it as UTF-8. Without it, every city
      // with a non-ASCII character opens as mojibake and someone "fixes" the
      // data by hand.
      "﻿" + lines.join("\r\n") + "\r\n",
      {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "private, no-store",
        },
      },
    );
  } catch (error) {
    return failure(error);
  }
}
