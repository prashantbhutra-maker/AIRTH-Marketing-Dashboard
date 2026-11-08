/**
 * What an order is worth, defined once.
 *
 * This existed in nine places as `order.revenue - order.refunded`, and it was
 * wrong in all nine — not by a rounding error but by producing NEGATIVE
 * revenue on some orders. The cause was a field called `revenue` that was not
 * revenue: it held Shopify's `currentTotalPriceSet`.
 *
 * ---------------------------------------------------------------------------
 * The evidence, because this is a financial definition and should not rest on
 * anybody's reading of a doc page
 *
 * 48 real AIRTH orders, 30 non-cancelled, 22 refunded, spanning 2023-11 to
 * 2026-11, each checked against money that actually moved (SALE and CAPTURE
 * transactions minus REFUND transactions) and independently against Shopify's
 * own `netPaymentSet`:
 *
 *   totalPriceSet - totalRefundedSet          30/30   <- this definition
 *   currentTotalPriceSet - totalRefundedSet   28/30   <- what the code did
 *   currentTotalPriceSet alone                10/30
 *
 * The two failures were #1028 (gross 2,499.00, current 0.00, refunded
 * 2,499.00) and #1069 (gross 2,500.00, current 0.00, refunded 2,500.00),
 * which the old expression valued at -2,499.00 and -2,500.00.
 *
 * `currentTotalPriceSet` is reduced by RETURNS, not by refunds. Twenty of the
 * twenty-two refunded orders had a refund with no return, which left it
 * untouched and made the old expression accidentally right. On the two
 * return-linked orders it had already fallen, so subtracting the refund again
 * deducted it twice. `totalPriceSet` is the pre-return total, so subtracting
 * all refunds from it once is correct whether or not anything came back.
 *
 * ---------------------------------------------------------------------------
 * Net order sales is not cash collected
 *
 * These agreed in all 30 sampled orders only because every one of them was
 * paid. They diverge wherever payment and the sale do not coincide:
 *
 *   - a COD or unpaid order has a net order value and zero cash collected
 *   - a refund issued after month end moves cash in a later month than the
 *     sale it belongs to
 *
 * The dashboard reports NET ORDER SALES: what was sold, less what was given
 * back, attributed to the date of the order. That is the figure a marketing
 * dashboard needs, and it is deliberately not `netPaymentSet`. Anything that
 * wants cash should take it from transactions and call it cash.
 */

/** The money fields any order valuation needs. Deliberately minimal. */
export type ValuedOrder = {
  /** Shopify `totalPriceSet`: the order total before returns, after edits. */
  grossTotal: number;
  /**
   * Shopify `totalRefundedSet`: everything refunded against the order, ever.
   *
   * Optional because Shiprocket reports none. Absent means nothing was
   * refunded, which is the only reading that cannot overstate revenue.
   */
  refunded?: number;
};

/**
 * Net order sales for one order: what was sold, less what was given back.
 *
 * NOT clamped at zero. A negative result would mean more was refunded than the
 * order was ever worth, which is a data fault worth seeing rather than hiding
 * — clamping is what let the old expression's negative values pass unnoticed
 * inside a day's total. `revenueAnomaly` below is how a caller spots one.
 */
export function netOrderValue(order: ValuedOrder): number {
  return order.grossTotal - (order.refunded ?? 0);
}

/**
 * What a cancellation cost, for the cancelled-revenue columns.
 *
 * The gross total, not the current one. Shopify zeroes `currentTotalPriceSet`
 * on some cancellations, so using it recorded the cost of those cancellations
 * as 0.00 — which is how `order_geo_daily.cancelled_revenue` came to disagree
 * with `commerce_daily`'s, since only one of the two used the gross figure.
 */
export function cancelledOrderValue(order: ValuedOrder): number {
  return order.grossTotal;
}

/** Why an order's value may not be trustworthy. Empty means no concern. */
export type RevenueAnomaly = "negative-net" | "edited-and-refunded" | null;

/**
 * Flags the two shapes this definition is not known to handle.
 *
 * Reported, never corrected. A caller counts these and surfaces the count; it
 * must not silently adjust the figure, because an adjustment nobody can see is
 * how the original defect survived as long as it did.
 *
 *   negative-net         more refunded than the order was worth. Impossible
 *                        under this definition unless the source data is
 *                        inconsistent, so worth knowing about immediately.
 *
 *   edited-and-refunded  THE KNOWN LIMITATION. All 48 sampled orders had
 *                        `originalTotalPriceSet == totalPriceSet`, so none had
 *                        been edited and the control case could not be run. An
 *                        edit moves `totalPriceSet`; if an edit that removes
 *                        items is also refunded, the reduction may appear both
 *                        in the lower gross total and in the refund, and this
 *                        definition would deduct it twice. Unverified either
 *                        way. Counting these makes the exposure visible
 *                        instead of assumed to be nil.
 */
export function revenueAnomaly(
  order: ValuedOrder & { edited?: boolean | null },
): RevenueAnomaly {
  if (netOrderValue(order) < -0.005) return "negative-net";
  if (order.edited === true && (order.refunded ?? 0) > 0.005) return "edited-and-refunded";
  return null;
}
