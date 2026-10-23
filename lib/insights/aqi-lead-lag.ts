/**
 * How long after the air turns bad do people buy?
 *
 * The existing air-quality test asks whether orders were higher on days when a
 * zone's air was worse. That is a same-day question, and it is the wrong one:
 * somebody reads a severe-air headline on Tuesday, talks about it, and orders
 * on Wednesday or Thursday. Measured only at lag zero, a real two-day effect
 * reads as noise.
 *
 * This measures each zone at lags 0 to 3 and keeps the best one — which turns
 * the spike tracker from a post-mortem into a warning, because today's PM2.5
 * is already known and tomorrow's orders are not.
 *
 * ---------------------------------------------------------------------------
 * The part that decides whether any of this is trustworthy
 *
 * Testing 27 zones at 4 lags is 108 tests. At the usual two-standard-error
 * bar, roughly five will clear it on noise alone — and five confident,
 * entirely false "Delhi leads by two days" claims is far worse than no
 * feature, because they would be acted on with money.
 *
 * Three defences, and none of them is optional:
 *
 *   1. Only zones with enough orders to measure are tested at all. A zone
 *      averaging two orders a day cannot produce a stable ratio at any lag.
 *   2. Every day is compared only against other days in its own calendar
 *      month, exactly as the same-day test does. Without that control, "both
 *      air and demand worsen in November" masquerades as a lead-lag effect in
 *      every northern zone at once.
 *   3. The threshold is raised for the number of lags searched. Picking the
 *      best of four is four chances, so the bar is set where the best of four
 *      would clear it by chance about as often as a single test at the
 *      original bar — a Bonferroni step, blunt and honest.
 */

export type ZoneDay = { date: string; zone: string; orders: number };
export type ZoneAir = { date: string; zone: string; pm25: number };

export type LeadLag = {
  zone: string;
  /** Days between the air reading and the order response. */
  lag: number;
  /** Percentage-point gap in how often orders beat their monthly median. */
  gapPoints: number;
  /** Standard errors from zero, after the lag search is accounted for. */
  z: number;
  /** Day-pairs behind the estimate. */
  observations: number;
  /** How many lags were searched to find this one. */
  lagsSearched: number;
};

/** Lags tested. Beyond three days the link to a single day's air is gone. */
const LAGS = [0, 1, 2, 3];

/** Below this the ratio is arithmetic on noise. */
const MIN_OBSERVATIONS = 40;

/** A zone needs real order volume before any of this means anything. */
const MIN_TOTAL_ORDERS = 60;

/** Air at or above this is worth responding to; below it nobody notices. */
const MIN_PM25 = 60;

const median = (values: number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Calendar days between two ISO dates. */
function addDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/**
 * The bar a reported effect must clear, having searched several lags.
 *
 * Bonferroni: dividing the error rate by the number of lags is the same as
 * requiring a larger z. Crude — it assumes the four lags are independent when
 * consecutive days plainly are not, so it errs towards demanding too much.
 * That is the right direction to err when the output is a budget decision.
 */
export function thresholdFor(lagsSearched: number): number {
  // One lag gives back the conventional two-sided five percent, 1.96. Each
  // additional lag searched raises the bar a reported result must clear.
  // Normal quantile for a two-sided test at 0.05 / lags, by bisection. Cheap,
  // exact enough, and avoids importing a statistics package for one number.
  const target = 0.05 / Math.max(1, lagsSearched);
  let lo = 0;
  let hi = 6;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    // Two-sided tail: 2 * (1 - Phi(mid))
    const tail = 2 * (1 - normalCdf(mid));
    if (tail > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Abramowitz and Stegun 26.2.17 — accurate to about 7 decimal places. */
function normalCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

/**
 * Measures one zone at one lag.
 *
 * The statistic is a difference of proportions: how often orders beat their
 * own monthly median on days following bad air, against how often they beat it
 * otherwise. Proportions rather than means because order counts are skewed and
 * a single festival day would otherwise carry the estimate.
 */
function measure(
  pairs: Array<{ month: string; bad: boolean; beat: boolean }>,
): { gapPoints: number; z: number; observations: number } | null {
  if (pairs.length < MIN_OBSERVATIONS) return null;

  // Pooled within month, so a month that is both dirtier and busier than
  // average cannot supply the entire effect.
  const byMonth = new Map<string, typeof pairs>();
  for (const pair of pairs) {
    const list = byMonth.get(pair.month);
    if (list) list.push(pair);
    else byMonth.set(pair.month, [pair]);
  }

  let weightedGap = 0;
  let weight = 0;
  let varianceSum = 0;

  for (const list of byMonth.values()) {
    const bad = list.filter((p) => p.bad);
    const good = list.filter((p) => !p.bad);
    // A month with nothing to contrast cannot speak to the question.
    if (bad.length < 3 || good.length < 3) continue;

    const pBad = bad.filter((p) => p.beat).length / bad.length;
    const pGood = good.filter((p) => p.beat).length / good.length;
    const n = bad.length + good.length;

    weightedGap += (pBad - pGood) * n;
    weight += n;
    // Variance of a difference of proportions, weighted by the same n.
    varianceSum +=
      ((pBad * (1 - pBad)) / bad.length + (pGood * (1 - pGood)) / good.length) * n * n;
  }

  if (weight === 0) return null;
  const gap = weightedGap / weight;
  const standardError = Math.sqrt(varianceSum) / weight;
  if (!Number.isFinite(standardError) || standardError === 0) return null;

  return { gapPoints: gap * 100, z: gap / standardError, observations: weight };
}

/**
 * Each zone's best lag, or nothing when no lag survives the corrected bar.
 *
 * Returning nothing is the expected outcome for most zones and is not a
 * failure. The same-day version of this test cleared one zone in twenty.
 */
export function leadLagByZone(orders: ZoneDay[], air: ZoneAir[]): Map<string, LeadLag> {
  const ordersByZone = new Map<string, Map<string, number>>();
  const totals = new Map<string, number>();
  for (const row of orders) {
    const zone = ordersByZone.get(row.zone) ?? new Map<string, number>();
    zone.set(row.date, (zone.get(row.date) ?? 0) + row.orders);
    ordersByZone.set(row.zone, zone);
    totals.set(row.zone, (totals.get(row.zone) ?? 0) + row.orders);
  }

  const airByZone = new Map<string, Map<string, number>>();
  for (const row of air) {
    const zone = airByZone.get(row.zone) ?? new Map<string, number>();
    zone.set(row.date, row.pm25);
    airByZone.set(row.zone, zone);
  }

  const threshold = thresholdFor(LAGS.length);
  const out = new Map<string, LeadLag>();

  for (const [zone, days] of ordersByZone) {
    if ((totals.get(zone) ?? 0) < MIN_TOTAL_ORDERS) continue;
    const airDays = airByZone.get(zone);
    if (!airDays) continue;

    // The order level each day is judged against: its own calendar month.
    const byMonth = new Map<string, number[]>();
    for (const [date, count] of days) {
      const month = date.slice(0, 7);
      const list = byMonth.get(month) ?? [];
      list.push(count);
      byMonth.set(month, list);
    }
    const monthMedian = new Map([...byMonth].map(([month, counts]) => [month, median(counts)]));

    // Bad air is relative to the zone's own month as well — Delhi's quiet day
    // is worse than Kochi's worst, and an absolute cut would test only Delhi.
    const airByMonth = new Map<string, number[]>();
    for (const [date, pm] of airDays) {
      const month = date.slice(0, 7);
      const list = airByMonth.get(month) ?? [];
      list.push(pm);
      airByMonth.set(month, list);
    }
    const airMedian = new Map([...airByMonth].map(([month, values]) => [month, median(values)]));

    let best: LeadLag | null = null;

    for (const lag of LAGS) {
      const pairs: Array<{ month: string; bad: boolean; beat: boolean }> = [];
      for (const [airDate, pm] of airDays) {
        const orderDate = addDays(airDate, lag);
        const count = days.get(orderDate);
        if (count === undefined) continue;
        const month = orderDate.slice(0, 7);
        const normalOrders = monthMedian.get(month);
        const normalAir = airMedian.get(airDate.slice(0, 7));
        if (normalOrders === undefined || normalAir === undefined) continue;

        // Both conditions, so "bad" means worse than usual for the time of
        // year AND bad enough that somebody would notice it.
        const bad = pm > normalAir && pm >= MIN_PM25;
        pairs.push({ month, bad, beat: count > normalOrders });
      }

      const result = measure(pairs);
      if (!result) continue;
      if (result.z < threshold) continue;
      if (!best || result.z > best.z) {
        best = { zone, lag, ...result, lagsSearched: LAGS.length };
      }
    }

    if (best) out.set(zone, best);
  }

  return out;
}

/** Plain words for a measured lead, with the lag stated. */
export function describeLead(lead: LeadLag): string {
  const when =
    lead.lag === 0 ? "the same day" : lead.lag === 1 ? "the next day" : `${lead.lag} days later`;
  return (
    `When the air in ${lead.zone} is worse than usual, orders there come in above average ` +
    `${Math.abs(lead.gapPoints).toFixed(0)} times in every 100 more often ${when}. ` +
    `Based on ${lead.observations} days, each compared only against other days in the same month ` +
    `so that winter being both dirtier and busier cannot be mistaken for a link.`
  );
}
