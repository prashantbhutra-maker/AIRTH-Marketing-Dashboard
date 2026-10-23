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
      headline: "People tried to buy and could not — this looks like a fault",
      detail:
        `${day.carts.toLocaleString("en-IN")} people started checkout, against ` +
        `${baseline.carts.toLocaleString("en-IN")} on the comparison day — so just as many wanted to buy. ` +
        `But only ${rate(completionDay)} of them finished, against ${rate(completionBase)} normally. ` +
        `Demand was fine; something stopped them paying. Check the payment gateway, the pincode or ` +
        `delivery check, and the checkout itself before looking at any campaign.`,
    };
  }

  if (cartsDown && completionRatio !== null && Math.abs(completionRatio - 1) <= CARTS_FLAT) {
    return {
      ...base,
      kind: "demand-drop",
      operational: false,
      headline: "Fewer people came to buy — checkout itself is working",
      detail:
        `${pct(cartRatio - 1)} fewer people started checkout — ${baseline.carts.toLocaleString("en-IN")} ` +
        `down to ${day.carts.toLocaleString("en-IN")} — but those who did still bought at the usual ` +
        `${rate(completionBase)}. Nothing is broken on the site. Fewer people arrived in the first ` +
        `place, so look at traffic, targeting or ad spend.`,
    };
  }

  if (cartsUp && completionRatio !== null && Math.abs(completionRatio - 1) <= CARTS_FLAT) {
    return {
      ...base,
      kind: "demand-surge",
      operational: false,
      headline: "More people came to buy, and bought at the usual rate",
      detail:
        `${pct(cartRatio - 1)} more people started checkout — ${baseline.carts.toLocaleString("en-IN")} ` +
        `up to ${day.carts.toLocaleString("en-IN")} — and they bought at the usual ${rate(completionBase)}. ` +
        `The site behaved normally and simply had more people to serve. Whatever caused this happened ` +
        `before anyone reached the checkout: an ad, a mention, or the weather.`,
    };
  }

  if (completionRatio !== null && cartsFlat && completionRatio > 1 + COMPLETION_BROKEN) {
    return {
      ...base,
      kind: "conversion-gain",
      operational: false,
      headline: "The same number of people, but far more of them bought",
      detail:
        `About the same number started checkout (${day.carts.toLocaleString("en-IN")}), but ` +
        `${rate(completionDay)} of them finished against ${rate(completionBase)} normally. ` +
        `Worth finding out what changed — an offer, a new payment option, a bug someone fixed — ` +
        `because unlike buying more traffic, keeping this costs nothing.`,
    };
  }

  return {
    ...base,
    kind: "mixed",
    operational: false,
    headline: "Both the number of buyers and the share who bought moved",
    detail:
      `People starting checkout: ${pct(cartRatio - 1)}. Share of them who finished: ` +
      `${completionRatio === null ? "not available" : pct(completionRatio - 1)}. ` +
      `No single explanation covers both.`,
  };
}
