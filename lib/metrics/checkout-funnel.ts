/**
 * Checkout funnel — daily counts and the conversion between stages.
 *
 * The webhook files every event at exactly one stage: the furthest one its
 * payload supports. So a completed order increments `order_placed` and nothing
 * else, and the four stage counts are comparable as a funnel rather than being
 * nested totals that each include the next.
 *
 * That property is an assumption about what Fastrr sends, not a guarantee, and
 * it is the thing most likely to break silently — a platform change that starts
 * emitting one event per session instead of one per stage would leave every
 * percentage here quietly wrong. `consistent` below exists to catch that: when
 * a later stage outnumbers an earlier one the funnel cannot be read as
 * conversion, and the screen says so instead of printing 140%.
 */

export type FunnelStage = "carts" | "phone" | "payment" | "orders";

export type FunnelDay = {
  date: string;
  carts: number;
  phone: number;
  payment: number;
  orders: number;
  abandoned: number;
  other: number;
};

export type FunnelStep = {
  from: FunnelStage;
  to: FunnelStage;
  label: string;
  fromCount: number;
  toCount: number;
  /** Percentage, or null when nothing entered the step — never 0. */
  rate: number | null;
  /** Signed: negative means the later stage outnumbered the earlier one. */
  lost: number;
};

export type FunnelSummary = {
  carts: number;
  phone: number;
  payment: number;
  orders: number;
  abandoned: number;
  other: number;
  events: number;
  steps: FunnelStep[];
  /** Cart through to order — the number the question is usually about. */
  overallRate: number | null;
  overallLost: number;
  /**
   * False when any later stage outnumbers an earlier one, which means the
   * events are not one-per-stage and the rates above are not conversion.
   */
  consistent: boolean;
};

const STEPS: Array<{ from: FunnelStage; to: FunnelStage; label: string }> = [
  { from: "carts", to: "phone", label: "Cart → Phone" },
  { from: "phone", to: "payment", label: "Phone → Payment" },
  { from: "payment", to: "orders", label: "Payment → Order" },
];

const EMPTY: Omit<FunnelDay, "date"> = {
  carts: 0, phone: 0, payment: 0, orders: 0, abandoned: 0, other: 0,
};

/**
 * A rate is null when nothing entered the step.
 *
 * Returning 0 would put "0%" on screen for a quiet night, which reads as total
 * failure rather than no traffic — the same confusion that made an empty
 * realtime snapshot look like a broken feed.
 */
function rateOf(from: number, to: number): number | null {
  return from > 0 ? (to / from) * 100 : null;
}

/** Folds stage rows into one summary, with the step-by-step conversion. */
export function summariseFunnel(days: FunnelDay[]): FunnelSummary {
  const total = days.reduce<Omit<FunnelDay, "date">>(
    (acc, day) => ({
      carts: acc.carts + day.carts,
      phone: acc.phone + day.phone,
      payment: acc.payment + day.payment,
      orders: acc.orders + day.orders,
      abandoned: acc.abandoned + day.abandoned,
      other: acc.other + day.other,
    }),
    { ...EMPTY },
  );

  const steps = STEPS.map((step) => {
    const fromCount = total[step.from];
    const toCount = total[step.to];
    return { ...step, fromCount, toCount, rate: rateOf(fromCount, toCount), lost: fromCount - toCount };
  });

  return {
    ...total,
    events: total.carts + total.phone + total.payment + total.orders + total.abandoned + total.other,
    steps,
    overallRate: rateOf(total.carts, total.orders),
    overallLost: total.carts - total.orders,
    // Only the ordered stages are checked. `abandoned` and `other` sit outside
    // the funnel and say nothing about whether it is well formed.
    consistent: total.carts >= total.phone && total.phone >= total.payment && total.payment >= total.orders,
  };
}

/** One summary per day, so a single day can be read on its own. */
export function summariseFunnelByDay(days: FunnelDay[]): Array<FunnelDay & { summary: FunnelSummary }> {
  return [...days]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((day) => ({ ...day, summary: summariseFunnel([day]) }));
}

/**
 * Fills the gaps in a date range.
 *
 * A day with no events must appear as a zero row rather than be missing. A
 * table that silently skips quiet days makes an outage look like a weekend,
 * which is exactly how twenty-three days of missing Shiprocket data went
 * unnoticed.
 */
export function fillFunnelDays(rows: FunnelDay[], start: string, end: string): FunnelDay[] {
  if (!start || !end || start > end) return rows;
  const byDate = new Map(rows.map((row) => [row.date, row]));
  const out: FunnelDay[] = [];

  // Stepped as UTC calendar days on purpose: these are date strings, not
  // instants, and adding 24h to a local Date crosses DST and repeats a day.
  for (let cursor = `${start}`; cursor <= end; cursor = nextDay(cursor)) {
    out.push(byDate.get(cursor) ?? { date: cursor, ...EMPTY });
  }
  return out;
}

function nextDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
