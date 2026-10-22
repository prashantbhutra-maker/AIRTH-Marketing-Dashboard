/**
 * Air quality by zone, with orders set beside it.
 *
 * The readings are shown freely. The *relationship* between air and sales is
 * not: it comes from aqiEffectByZone, which compares each day only against
 * other days in its own calendar month, because both air and demand worsen in
 * November and an uncontrolled correlation would hand the credit to the air.
 *
 * Measured once on two years of history, exactly one zone of twenty cleared
 * that bar. The strength label is carried through so the screen can say which
 * zones have a real relationship and which are noise, rather than implying
 * every city's air drives its own sales.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { resolveRange } from "@/lib/metrics/range";
import { airQuality, ordersByZone } from "@/lib/sources/postgres";
import { AIR_ZONES } from "@/lib/metrics/air-zones";
import { overallAir, summariseZones, zoneSeries } from "@/lib/metrics/air-quality";
import { aqiEffectByZone, strengthOf } from "@/lib/insights/external-signals";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const { start, end } = resolveRange(request.nextUrl.searchParams);
    const focus = request.nextUrl.searchParams.get("zone") ?? "";

    const [{ rows, coverage }, orders, effects] = await Promise.all([
      airQuality(start, end),
      ordersByZone(start, end, AIR_ZONES.map((z) => ({ zone: z.zone, cities: z.cities }))),
      // A failed effect measurement must not take the readings down with it —
      // the air data stands on its own, the relationship is the extra.
      aqiEffectByZone().catch(() => new Map()),
    ]);

    const zones = summariseZones(rows).map((zone) => {
      const effect = effects.get(zone.zone) ?? null;
      const zoneOrders = orders.filter((row) => row.zone === zone.zone);
      return {
        ...zone,
        orders: zoneOrders.reduce((sum, row) => sum + row.orders, 0),
        revenue: zoneOrders.reduce((sum, row) => sum + row.revenue, 0),
        effect: effect ? { gapPoints: effect.gapPoints, z: effect.z, observations: effect.observations } : null,
        strength: strengthOf(effect),
      };
    });

    // The daily series for one zone, only when asked — sending every zone's
    // series for every range would make this the heaviest route on the site.
    const series = focus
      ? {
          zone: focus,
          air: zoneSeries(rows, focus),
          orders: orders.filter((row) => row.zone === focus).map((row) => ({ date: row.date, orders: row.orders })),
        }
      : null;

    return NextResponse.json(
      {
        ok: true,
        range: { start, end },
        coverage,
        available: rows.length > 0,
        overall: overallAir(zones),
        zones,
        series,
      },
      { headers: { "Cache-Control": "private, max-age=300, stale-while-revalidate=900" } },
    );
  } catch (error) {
    return failure(error);
  }
}
