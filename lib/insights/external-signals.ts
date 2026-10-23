/**
 * External signals: what happened outside the business that might explain a day.
 *
 * Kept apart from spike detection on purpose. A spike answers "what changed";
 * this answers "what else was happening" — and the two are only ever joined by
 * evidence, never by assumption. An air quality event coinciding with a good
 * day is not a cause, and the wording never says it is.
 *
 * What makes that more than a disclaimer is the base rate. Air quality and
 * sales both rise in winter, so on any high-AQI day sales are likely to be
 * above average whether or not the air had anything to do with it. The only
 * honest question is comparative:
 *
 *   how often did orders beat their own median on days when the air was worse
 *   than usual for that month, against days when it was better?
 *
 * Measured that way across two years, the effect survives in one zone and is
 * indistinguishable from noise in seven. So this module reports air quality as
 * evidence only where the zone's own history supports it, and reports how
 * strong that support is rather than asserting a number.
 */

import { getSql } from "@/lib/db/client";
import { zoneForCity } from "@/lib/metrics/air-zones";
import { median } from "@/lib/insights/seasonality";

/**
 * Standard errors before a zone's effect is worth showing at all.
 *
 * Signed, not absolute. Kolkata measures -2.26: worse air there coincides with
 * *fewer* orders. Taking the magnitude would have quoted that as evidence of
 * pollution-driven demand, which is the opposite of what it says — and with
 * around twenty zones tested, one result past two standard errors is what
 * chance alone predicts, so a lone negative is the likeliest place for it to
 * land.
 */
const MIN_Z = 1.3;

/**
 * Absolute floor, in µg/m³, before unusual air is worth mentioning.
 *
 * Relative change alone is not enough. Chennai reading 29 against a June norm
 * of 17 is 1.7x its usual and still categorically Good — nobody buys an air
 * purifier because the air went from clean to slightly less clean, and putting
 * that beside a sales spike manufactures a story out of arithmetic.
 *
 * Sixty is the top of the CPCB "Satisfactory" band, so anything quoted here is
 * at least Moderate: air a person would notice.
 */
const MIN_PM25 = 60;

export type ZoneEffect = {
  zone: string;
  /** Percentage-point gap: orders above median on bad-air days versus good. */
  gapPoints: number;
  /** Standard errors from zero. Twelve zones were tested, so ~2 is the floor for "real". */
  z: number;
  /** Day-pairs behind the estimate. */
  observations: number;
};

export type AqiEvidence = {
  zone: string;
  pm25: number;
  category: string | null;
  /** How far above that zone's normal for the time of year, as a multiple. */
  versusNormal: number;
  orders: number;
  /** Orders as a multiple of that zone's typical day. */
  ordersVersusNormal: number | null;
  effect: ZoneEffect | null;
};

/**
 * Each zone's measured air-quality effect, controlled for season.
 *
 * Every day is compared only against other days in its own calendar month, so
 * "both rise in November" cannot masquerade as a relationship. Without that
 * control Mumbai reads +16 points; with it, +6.
 */
export async function aqiEffectByZone(): Promise<Map<string, ZoneEffect>> {
  const sql = getSql();
  if (!sql) return new Map();

  // Read from the daily measurement when it is there, which is the ordinary
  // case. This used to compute itself on every page load, out of the whole of
  // two tables, before the spike tracker could render a single row.
  const stored = await sql`
    SELECT zone, gap_points, z, observations FROM zone_air_response WHERE observations > 0
  `.catch(() => []);
  if (stored.length) {
    return new Map(
      stored.map((row) => [
        String(row.zone),
        {
          zone: String(row.zone),
          gapPoints: Number(row.gap_points) || 0,
          z: Number(row.z) || 0,
          observations: Number(row.observations) || 0,
        },
      ]),
    );
  }

  // Nothing stored yet — a fresh deploy before the first sync, or a database
  // that has not taken the migration. Measured here instead, which is slow and
  // correct, rather than reporting no relationship anywhere.
  //
  // Computed in TypeScript rather than in SQL. The zone a city belongs to lives
  // here — an order arrives from "South West Delhi" and the reading covers
  // Delhi — and duplicating that mapping into a query would give two
  // definitions of the same thing, which is how they drift apart.
  const [air, orders] = await Promise.all([
    sql`SELECT to_char(date, 'YYYY-MM-DD') AS date, zone, pm25_mean FROM air_quality_daily WHERE pm25_mean IS NOT NULL`,
    // geo_daily_counted, not geo_daily: the air-quality effect must be measured
    // on the same orders every other screen counts. Measured on all of them it
    // would include showroom sales, which are not weather-driven demand and
    // would dilute the very effect this is looking for.
    sql`SELECT to_char(date, 'YYYY-MM-DD') AS date, city, SUM(orders) AS orders
        FROM geo_daily_counted WHERE counted AND orders > 0 GROUP BY 1, 2`,
  ]);

  const zoneDays: ZoneDayOrders[] = [];
  for (const raw of orders) {
    const row = raw as { date: string; city: string; orders: number };
    const zone = zoneForCity(row.city);
    if (!zone) continue;
    zoneDays.push({ date: row.date, zone: zone.zone, orders: Number(row.orders) || 0 });
  }

  return zoneEffects(
    zoneDays,
    (air as Array<{ date: string; zone: string; pm25_mean: number }>).map((row) => ({
      date: row.date,
      zone: row.zone,
      pm25: Number(row.pm25_mean),
    })),
  );
}

export type ZoneDayOrders = { date: string; zone: string; orders: number };
export type ZoneReading = { date: string; zone: string; pm25: number };

/**
 * The same-day air-quality effect per zone, from data already in hand.
 *
 * Split out of the function above so the daily sync can compute it from the
 * rows it has already loaded, instead of every reader loading them again. The
 * arithmetic is untouched: the boundary moved, the method did not.
 */
export function zoneEffects(
  orders: ZoneDayOrders[],
  readings: ZoneReading[],
): Map<string, ZoneEffect> {
  const ordersByZoneDay = new Map<string, number>();
  for (const row of orders) {
    const key = `${row.zone}|${row.date}`;
    ordersByZoneDay.set(key, (ordersByZoneDay.get(key) ?? 0) + (Number(row.orders) || 0));
  }

  // One bucket per zone per calendar month: every day is judged only against
  // others in its own month, so "both rise in November" cannot pass itself off
  // as a relationship. Without this control Mumbai reads +16 points; with it, +6.
  const buckets = new Map<string, Array<{ pm: number; orders: number }>>();
  for (const row of readings) {
    const key = `${row.zone}|${row.date.slice(0, 7)}`;
    const entry = buckets.get(key) ?? [];
    entry.push({
      pm: row.pm25,
      orders: ordersByZoneDay.get(`${row.zone}|${row.date}`) ?? 0,
    });
    buckets.set(key, entry);
  }

  const tally = new Map<string, { badAir: number; badRose: number; goodAir: number; goodRose: number }>();
  for (const [key, days] of buckets) {
    if (days.length < 20) continue;
    const zone = key.split("|")[0];
    const pmMid = median(days.map((d) => d.pm));
    const orderMid = median(days.map((d) => d.orders));
    const entry = tally.get(zone) ?? { badAir: 0, badRose: 0, goodAir: 0, goodRose: 0 };
    for (const day of days) {
      const rose = day.orders > orderMid;
      if (day.pm > pmMid) { entry.badAir++; if (rose) entry.badRose++; }
      else { entry.goodAir++; if (rose) entry.goodRose++; }
    }
    tally.set(zone, entry);
  }

  const effects = new Map<string, ZoneEffect>();
  for (const [zone, t] of tally) {
    if (t.badAir < 60 || t.goodAir < 60) continue;
    const pBad = t.badRose / t.badAir;
    const pGood = t.goodRose / t.goodAir;
    const pooled = (t.badRose + t.goodRose) / (t.badAir + t.goodAir);
    const se = Math.sqrt(pooled * (1 - pooled) * (1 / t.badAir + 1 / t.goodAir));
    const gap = pBad - pGood;
    effects.set(zone, {
      zone,
      gapPoints: gap * 100,
      z: se > 0 ? gap / se : 0,
      observations: t.badAir + t.goodAir,
    });
  }
  return effects;
}

/**
 * Air quality evidence for one date, in zones where it means something.
 *
 * A zone appears only when its air was genuinely unusual for the time of year
 * *and* its own history shows orders responding. Somewhere the effect is
 * indistinguishable from noise, an unusual reading is still just weather.
 */
export async function aqiEvidenceFor(date: string, effects: Map<string, ZoneEffect>): Promise<AqiEvidence[]> {
  const sql = getSql();
  if (!sql || effects.size === 0) return [];

  try {
    const rows = await sql`
      WITH today AS (
        SELECT zone, pm25_mean, category FROM air_quality_daily WHERE date = ${date}::date
      ),
      -- The same calendar month across the whole record: what "normal for the
      -- time of year" actually means for this zone.
      norm AS (
        SELECT zone,
               PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY pm25_mean) AS pm_normal
        FROM air_quality_daily
        WHERE pm25_mean IS NOT NULL
          AND to_char(date, 'MM') = to_char(${date}::date, 'MM')
        GROUP BY zone
      ),
      orders_today AS (
        SELECT COALESCE(SUM(orders), 0) AS orders
        FROM geo_daily_counted WHERE counted AND date = ${date}::date
      ),
      orders_normal AS (
        SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY daily) AS typical
        FROM (SELECT date, SUM(orders) AS daily
              FROM geo_daily_counted WHERE counted GROUP BY date) d
        WHERE to_char(d.date, 'MM') = to_char(${date}::date, 'MM')
      )
      SELECT t.zone, t.pm25_mean, t.category, n.pm_normal,
             (SELECT orders FROM orders_today)   AS orders,
             (SELECT typical FROM orders_normal) AS orders_normal
      FROM today t JOIN norm n ON n.zone = t.zone
      WHERE t.pm25_mean IS NOT NULL AND n.pm_normal > 0
        AND t.pm25_mean >= n.pm_normal * 1.3
        AND t.pm25_mean >= ${MIN_PM25}`;

    return rows
      .map((raw) => {
        const row = raw as Record<string, unknown>;
        const zone = String(row.zone);
        const pm25 = Number(row.pm25_mean);
        const normal = Number(row.pm_normal);
        const orders = Number(row.orders) || 0;
        const ordersNormal = Number(row.orders_normal) || 0;
        return {
          zone,
          pm25,
          category: row.category ? String(row.category) : null,
          versusNormal: pm25 / normal,
          orders,
          ordersVersusNormal: ordersNormal > 0 ? orders / ordersNormal : null,
          effect: effects.get(zone) ?? null,
        };
      })
      // Only zones whose own history shows orders responding to worse air by
      // rising. A negative effect is not weaker evidence for the same claim,
      // it is evidence against it.
      .filter((item) => item.effect !== null && item.effect.z >= MIN_Z)
      .sort((a, b) => (b.effect?.z ?? 0) - (a.effect?.z ?? 0));
  } catch {
    return [];
  }
}

/**
 * How much weight the evidence carries, stated in words.
 *
 * Deliberately not a percentage. A confidence of "89%" implies a calibration
 * nobody has done — and twelve zones were tested, so roughly one result past
 * two standard errors is expected by chance alone. These labels say what the
 * numbers support and no more.
 */
export function strengthOf(effect: ZoneEffect | null): string {
  if (!effect) return "not enough history here to tell";
  if (effect.z >= 2.6) return "this has held up consistently here";
  if (effect.z >= 1.96) return "probably real, but not proven";
  if (effect.z >= MIN_Z) return "a hint, nothing more";
  if (effect.z <= -MIN_Z) return "here it actually works the other way round";
  return "no clearer than random chance";
}
