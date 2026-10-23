/**
 * Was the spike bought?
 *
 * Revenue up ₹2L reads the same whether spend was flat or doubled, and the two
 * mean opposite things. Flat spend is a windfall worth understanding and
 * repeating. Doubled spend at unchanged efficiency is not a spike at all — it
 * is a purchase, and calling it a good day is how a business congratulates
 * itself for spending money.
 *
 * The number that separates them is the return on the *extra* spend, not the
 * day's blended ROAS. Blended ROAS on a good day stays respectable while the
 * marginal rupee earns nothing, because the organic base carries it.
 *
 * Nothing here claims the extra spend caused the extra revenue. It reports
 * what the increment returned, which is the arithmetic a budget decision
 * actually needs — attribution is a separate and much harder question.
 */

export type SpendMove = {
  /** Revenue above the baseline day. */
  revenueDelta: number;
  /** Spend above the baseline day. */
  spendDelta: number;
  /**
   * Revenue per rupee of additional spend. Null when spend did not rise —
   * dividing by zero or by a cut produces a number that reads as performance
   * and is not.
   */
  incrementalRoas: number | null;
  /** Share of the revenue rise that arrived without extra spend. */
  earnedShare: number | null;
  verdict: "earned" | "bought" | "bought-well" | "cut-and-grew" | "spent-without-return" | "unclear";
  headline: string;
  detail: string;
};

/** Spend within this band of the baseline counts as unchanged. */
const SPEND_FLAT = 0.1;

/**
 * Incremental return below this is a bad purchase.
 *
 * Set against the blended account ROAS rather than 1.0 on purpose: an
 * increment returning 1.2x when the account runs at 7x has dragged the average
 * down, even though it more than paid for itself in isolation.
 */
const WEAK_INCREMENTAL = 1.5;

const money = (value: number) => {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 10_000_000) return `${sign}₹${(abs / 10_000_000).toFixed(2)}Cr`;
  if (abs >= 100_000) return `${sign}₹${(abs / 100_000).toFixed(2)}L`;
  if (abs >= 1_000) return `${sign}₹${(abs / 1_000).toFixed(1)}K`;
  return `${sign}₹${Math.round(abs).toLocaleString("en-IN")}`;
};

/**
 * Splits a day's revenue movement against the spend that accompanied it.
 *
 * `baselineSpend` of zero is treated as unknown rather than as a hundred
 * percent increase: an account that was simply not syncing that day would
 * otherwise produce an infinite rise.
 */
export function assessSpendMove(
  revenue: number,
  baselineRevenue: number,
  spend: number,
  baselineSpend: number,
): SpendMove | null {
  if (!Number.isFinite(revenue) || !Number.isFinite(baselineRevenue)) return null;
  if (!Number.isFinite(spend) || !Number.isFinite(baselineSpend)) return null;
  if (baselineSpend <= 0 && spend <= 0) return null;

  const revenueDelta = revenue - baselineRevenue;
  const spendDelta = spend - baselineSpend;

  const spendRatio = baselineSpend > 0 ? spend / baselineSpend : null;
  const spendFlat = spendRatio !== null && Math.abs(spendRatio - 1) <= SPEND_FLAT;
  const spendUp = spendRatio !== null && spendRatio > 1 + SPEND_FLAT;
  const spendDown = spendRatio !== null && spendRatio < 1 - SPEND_FLAT;

  const incrementalRoas = spendDelta > 0 ? revenueDelta / spendDelta : null;
  const earnedShare =
    revenueDelta > 0 && spendDelta > 0 ? Math.max(0, (revenueDelta - spendDelta) / revenueDelta) : null;

  const pct = (value: number | null) =>
    value === null ? "—" : `${value >= 1 ? "+" : ""}${Math.round((value - 1) * 100)}%`;

  const base = { revenueDelta, spendDelta, incrementalRoas, earnedShare };

  if (revenueDelta > 0 && spendFlat) {
    return {
      ...base,
      verdict: "earned",
      headline: "Sales rose without spending more",
      detail:
        `${money(revenueDelta)} more in sales, with ad spend unchanged at ${money(spend)}. ` +
        `You did not buy this day — so whatever caused it is worth finding, because repeating it costs nothing.`,
    };
  }

  if (revenueDelta > 0 && spendDown) {
    return {
      ...base,
      verdict: "cut-and-grew",
      headline: "Sales rose even though you spent less",
      detail:
        `${money(revenueDelta)} more in sales while spending ${money(Math.abs(spendDelta))} less. ` +
        `Either demand rose on its own, or the ads you cut were not doing anything. Those call for ` +
        `opposite decisions, so it is worth finding out which.`,
    };
  }

  if (revenueDelta > 0 && spendUp && incrementalRoas !== null) {
    const strong = incrementalRoas >= WEAK_INCREMENTAL;
    return {
      ...base,
      verdict: strong ? "bought-well" : "bought",
      headline: strong
        ? `Every extra ₹1 of ads brought back ₹${incrementalRoas.toFixed(1)}`
        : `Every extra ₹1 of ads brought back only ₹${incrementalRoas.toFixed(1)}`,
      detail:
        `You spent ${money(spendDelta)} more and took ${money(revenueDelta)} more. ` +
        (strong
          ? `${Math.round((earnedShare ?? 0) * 100)}% of the extra sales is profit above what the ads cost, ` +
            `so this is a day worth repeating on purpose.`
          : `The day looks good overall, but the extra spending barely paid for itself. Before treating ` +
            `this as a win, ask whether that money would have done better somewhere else.`),
    };
  }

  if (revenueDelta <= 0 && spendUp) {
    return {
      ...base,
      verdict: "spent-without-return",
      headline: "You spent more and sales did not follow",
      detail:
        `${money(spendDelta)} more spent, and sales moved by ${money(revenueDelta)}. ` +
        `Whatever that budget bought did not turn into sales on this day. It may still arrive later, ` +
        `so check the next few days before cutting anything.`,
    };
  }

  return {
    ...base,
    verdict: "unclear",
    headline: "Spending and sales both moved, with no clear story",
    detail:
      `Sales moved ${money(revenueDelta)} and spending moved ${money(spendDelta)}. ` +
      `No single explanation fits both.`,
  };
}
