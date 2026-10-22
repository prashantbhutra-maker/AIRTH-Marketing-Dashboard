/**
 * Telling a demand problem from a broken checkout.
 *
 * Revenue halved. Two worlds produce that number and they call for opposite
 * responses: fewer people wanted to buy, or the same people tried and could
 * not. Until now the dashboard could not distinguish them, so a payment
 * gateway failing overnight looked exactly like a quiet Tuesday — and the
 * reaction to a quiet Tuesday is to wait, which is the worst possible reaction
 * to a gateway outage.
 *
 * The Fastrr funnel separates them. Carts are intent: somebody opened
 * checkout. Orders are completion. If intent held and completion collapsed,
 * nothing happened to demand and something happened to us.
 *
 * This is deliberately not a statistical test. An outage is not a subtle
 * effect to be teased out of noise — it is a step change, and the thresholds
 * below are set where a human would already have said "that is not normal".
 */

import type { FunnelDay } from "@/lib/metrics/checkout-funnel";

export type CheckoutDiagnosis = {
  kind: "checkout-breakage" | "demand-drop" | "demand-surge" | "conversion-gain" | "mixed" | "unknown";
  /** One line, written for somebody deciding what to do in the next hour. */
  headline: string;
  detail: string;
  /** True when the right response is to check a system rather than a campaign. */
  operational: boolean;
  carts: { day: number; baseline: number; ratio: number | null };
  completion: { day: number | null; baseline: number | null; ratio: number | null };
};

/**
 * Carts within this band of the baseline count as unchanged.
 *
 * Fifteen percent is wide on purpose. Daily cart counts are noisy, and the
 * claim being made — "demand did not move" — only has to be good enough to
 * decide whether to look at the checkout or at the marketing.
 */
const CARTS_FLAT = 0.15;

/** Completion falling by more than this, with intent intact, is a fault. */
const COMPLETION_BROKEN = 0.3;

/** Below this many carts a ratio is arithmetic on noise, not a signal. */
const MIN_CARTS = 20;

const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);

/**
 * Reads the funnel on a day against its baseline.
 *
 * Both days must carry enough carts to be worth dividing. On a store doing a
 * handful of checkouts an hour, two quiet days produce a dramatic ratio and
 * mean nothing.
 */
export function diagnoseCheckout(
  day: FunnelDay | undefined,
  baseline: FunnelDay | undefined,
): CheckoutDiagnosis | null {
  if (!day || !baseline) return null;
  if (day.carts < MIN_CARTS || baseline.carts < MIN_CARTS) return null;

  const cartRatio = ratio(day.carts, baseline.carts);
  if (cartRatio === null) return null;

  // Completion is orders per cart: the share of people who started checkout
  // and finished. Unlike order counts it is unaffected by how many came.
  const completionDay = ratio(day.orders, day.carts);
  const completionBase = ratio(baseline.orders, baseline.carts);
  const completionRatio =
    completionDay !== null && completionBase !== null && completionBase > 0
      ? completionDay / completionBase
      : null;

  const base = {
    carts: { day: day.carts, baseline: baseline.carts, ratio: cartRatio },
    completion: { day: completionDay, baseline: completionBase, ratio: completionRatio },
  };

  const pct = (value: number) => `${value >= 0 ? "+" : ""}${Math.round(value * 100)}%`;
  const rate = (value: number | null) => (value === null ? "—" : `${(value * 100).toFixed(1)}%`);

  const cartsFlat = Math.abs(cartRatio - 1) <= CARTS_FLAT;
  const cartsDown = cartRatio < 1 - CARTS_FLAT;
  const cartsUp = cartRatio > 1 + CARTS_FLAT;

  if (completionRatio !== null && cartsFlat && completionRatio < 1 - COMPLETION_BROKEN) {
    return {
      ...base,
      kind: "checkout-breakage",
      operational: true,
      headline: "Checkout stopped converting — demand did not move",
      detail:
        `${day.carts.toLocaleString("en-IN")} carts opened against ${baseline.carts.toLocaleString("en-IN")} ` +
        `on the baseline day, so the same number of people tried to buy. ` +
        `Completion fell from ${rate(completionBase)} to ${rate(completionDay)} (${pct(completionRatio - 1)}). ` +
        `That is a payment, delivery-check or checkout fault, not a marketing one — ` +
        `the people arrived and could not finish.`,
    };
  }

  if (cartsDown && completionRatio !== null && Math.abs(completionRatio - 1) <= CARTS_FLAT) {
    return {
      ...base,
      kind: "demand-drop",
      operational: false,
      headline: "Fewer people reached checkout — the checkout itself is fine",
      detail:
        `Carts fell ${pct(cartRatio - 1)}, from ${baseline.carts.toLocaleString("en-IN")} to ` +
        `${day.carts.toLocaleString("en-IN")}, while completion held near ${rate(completionBase)}. ` +
        `Everyone who started still finished at the usual rate, so this is upstream: ` +
        `traffic, targeting or spend, not the funnel.`,
    };
  }

  if (cartsUp && completionRatio !== null && Math.abs(completionRatio - 1) <= CARTS_FLAT) {
    return {
      ...base,
      kind: "demand-surge",
      operational: false,
      headline: "More people reached checkout, converting at the usual rate",
      detail:
        `Carts rose ${pct(cartRatio - 1)}, from ${baseline.carts.toLocaleString("en-IN")} to ` +
        `${day.carts.toLocaleString("en-IN")}, with completion steady near ${rate(completionBase)}. ` +
        `The funnel behaved normally and simply had more to work with — ` +
        `whatever caused this happened before the checkout.`,
    };
  }

  if (completionRatio !== null && cartsFlat && completionRatio > 1 + COMPLETION_BROKEN) {
    return {
      ...base,
      kind: "conversion-gain",
      operational: false,
      headline: "The same traffic converted far better",
      detail:
        `Carts were flat at ${day.carts.toLocaleString("en-IN")}, but completion rose from ` +
        `${rate(completionBase)} to ${rate(completionDay)} (${pct(completionRatio - 1)}). ` +
        `Worth finding out what changed at checkout — an offer, a payment method, a fixed bug — ` +
        `because unlike traffic it costs nothing to keep.`,
    };
  }

  return {
    ...base,
    kind: "mixed",
    operational: false,
    headline: "Both intent and completion moved",
    detail:
      `Carts ${pct(cartRatio - 1)} and completion ${completionRatio === null ? "unavailable" : pct(completionRatio - 1)}. ` +
      `No single explanation accounts for this on its own.`,
  };
}
