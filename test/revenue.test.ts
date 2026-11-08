/**
 * What an order is worth.
 *
 * Nine places computed `currentTotalPriceSet - totalRefundedSet` and called it
 * revenue. It survived because no test in this suite had ever valued a
 * refunded order: changing the formula broke nothing, which is a statement
 * about the tests rather than the change. So the real orders that exposed it
 * are fixtures here, and the arithmetic that got it wrong is pinned as a
 * regression.
 *
 * Figures below are measured, not invented. Each `real(...)` is an actual
 * AIRTH order from the 2026-11-08 reconciliation, with the `netPayment` column
 * being Shopify's own `netPaymentSet` for that order — an independent witness,
 * since nothing in our code computes it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { netOrderValue, cancelledOrderValue, revenueAnomaly } from "../lib/metrics/revenue.ts";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** An order as the connector normalises it, with Shopify's own net payment. */
const real = (o: {
  name: string; grossTotal: number; currentTotal: number; refunded: number;
  netPayment: number; cancelled?: boolean; edited?: boolean;
}) => o;

/** What the nine broken sites did, kept only so the fix can be proven. */
const oldFormula = (o: { currentTotal: number; refunded: number }) =>
  o.currentTotal - o.refunded;

// ===========================================================================
// Real orders: the definition against an independent witness
// ===========================================================================

const SAMPLE = [
  // Partial refund, no return. currentTotal untouched, so the old formula was
  // accidentally right on these — 20 of the 22 refunded orders looked like this.
  real({ name: "#17394", grossTotal: 3708, currentTotal: 3708, refunded: 2349, netPayment: 1359 }),
  real({ name: "#2377", grossTotal: 7299.1, currentTotal: 7299.1, refunded: 1900, netPayment: 5399.1 }),
  real({ name: "#3429", grossTotal: 2879.1, currentTotal: 2879.1, refunded: 899, netPayment: 1980.1 }),
  real({ name: "#1172", grossTotal: 2850, currentTotal: 2850, refunded: 650, netPayment: 2200 }),
  real({ name: "#1241", grossTotal: 2200, currentTotal: 2200, refunded: 2000, netPayment: 200 }),
  // Refunded to the rupee, leaving ten paise of shipping.
  real({ name: "#16256", grossTotal: 4558.1, currentTotal: 4558.1, refunded: 4558, netPayment: 0.1 }),
  real({ name: "#13183", grossTotal: 13258.1, currentTotal: 13258.1, refunded: 13258, netPayment: 0.1 }),
  // Fully refunded with currentTotal UNTOUCHED.
  real({ name: "#1076", grossTotal: 2300, currentTotal: 2300, refunded: 2300, netPayment: 0 }),
  real({ name: "#1244", grossTotal: 4900, currentTotal: 4900, refunded: 4900, netPayment: 0 }),
  // Fully refunded with currentTotal ALREADY ZEROED. The two the old formula
  // got wrong, and the reason this file exists.
  real({ name: "#1028", grossTotal: 2499, currentTotal: 0, refunded: 2499, netPayment: 0 }),
  real({ name: "#1069", grossTotal: 2500, currentTotal: 0, refunded: 2500, netPayment: 0 }),
  // No refund at all.
  real({ name: "#18287", grossTotal: 3900, currentTotal: 3900, refunded: 0, netPayment: 3900 }),
  real({ name: "#18278", grossTotal: 11189, currentTotal: 11189, refunded: 0, netPayment: 11189 }),
];

test(`[${ZONE}] the definition matches Shopify's own net payment on every real order`, () => {
  // To the paise, not the bit. These are IEEE doubles — 4558.1 - 4558 is
  // 0.1000000000003638 — and the aggregates round after summing, as they
  // already did. A tolerance here is arithmetic, not slack: half a paise
  // cannot hide a refund.
  for (const order of SAMPLE) {
    const value = netOrderValue(order);
    assert.ok(
      Math.abs(value - order.netPayment) < 0.005,
      `${order.name}: netOrderValue ${value} but Shopify says ${order.netPayment}`,
    );
  }
});

test(`[${ZONE}] the old formula is wrong on exactly the two return-linked orders`, () => {
  const wrong = SAMPLE.filter((o) => Math.abs(oldFormula(o) - o.netPayment) > 0.005);
  assert.deepEqual(wrong.map((o) => o.name), ["#1028", "#1069"]);

  // And it was wrong by producing NEGATIVE revenue, not a small discrepancy.
  for (const order of wrong) {
    assert.ok(oldFormula(order) < 0, `${order.name}: expected a negative figure`);
    assert.equal(netOrderValue(order), 0, `${order.name}: the correct value is zero`);
  }

  // The totals, which is how the defect was found.
  const sum = (f: (o: typeof SAMPLE[number]) => number) =>
    Math.round(SAMPLE.reduce((s, o) => s + f(o), 0) * 100) / 100;
  assert.equal(sum(netOrderValue), sum((o) => o.netPayment), "the definition reconciles in total");
  assert.equal(
    sum((o) => o.netPayment) - sum(oldFormula), 4999,
    "the old formula understates by exactly the two refunds it double-deducted",
  );
});

// ===========================================================================
// Edge cases
// ===========================================================================

test(`[${ZONE}] an edit that RAISES the order value raises its revenue`, () => {
  // An edit moves totalPriceSet, so the definition follows it. 2,000 ordered,
  // edited up to 3,000, nothing refunded.
  const order = { grossTotal: 3000, currentTotal: 3000, refunded: 0, edited: true };
  assert.equal(netOrderValue(order), 3000);
  assert.equal(revenueAnomaly(order), null, "an edit without a refund is unambiguous");
});

test(`[${ZONE}] an edit that LOWERS the order value lowers its revenue`, () => {
  const order = { grossTotal: 1200, currentTotal: 1200, refunded: 0, edited: true };
  assert.equal(netOrderValue(order), 1200);
  assert.equal(revenueAnomaly(order), null);
});

test(`[${ZONE}] an edited AND refunded order is flagged, not silently valued`, () => {
  // THE KNOWN LIMITATION. All 48 sampled orders were unedited, so whether a
  // downward edit's refund appears in both the lower gross total and the
  // refund is unverified. The figure is still produced — it is the best
  // available — but the shape is counted so the exposure is visible.
  const order = { grossTotal: 1200, currentTotal: 1200, refunded: 800, edited: true };
  assert.equal(netOrderValue(order), 400, "still valued, not skipped");
  assert.equal(revenueAnomaly(order), "edited-and-refunded");
});

test(`[${ZONE}] a cancellation is valued at the gross total, never the current one`, () => {
  // Shopify zeroes currentTotalPriceSet on some cancellations, so using it
  // recorded those cancellations as having cost nothing.
  const cancelled = real({
    name: "#18193", grossTotal: 2680, currentTotal: 0, refunded: 2680, netPayment: 0, cancelled: true,
  });
  assert.equal(cancelledOrderValue(cancelled), 2680, "what the cancellation cost");
  assert.notEqual(cancelledOrderValue(cancelled), cancelled.currentTotal);

  // A voided order: cancelled before payment, so nothing was refunded either.
  const voided = real({
    name: "#18228", grossTotal: 3840, currentTotal: 0, refunded: 0, netPayment: 0, cancelled: true,
  });
  assert.equal(cancelledOrderValue(voided), 3840);
});

test(`[${ZONE}] a cancelled order contributes nothing to revenue, by exclusion`, () => {
  // The formula is never the thing that excludes a cancellation — the
  // cancelled flag is, at every call site. If that were ever left to the
  // arithmetic, a voided order would contribute its full gross value.
  const voided = { grossTotal: 3840, currentTotal: 0, refunded: 0 };
  assert.equal(netOrderValue(voided), 3840, "the formula alone does not zero it");

  for (const path of ["lib/sync/commerce.ts", "lib/insights/reconcile.ts"]) {
    const source = read(path);
    assert.ok(
      /order\.cancelled/.test(source),
      `${path} must decide cancellations by the flag, not by the totals`,
    );
  }
});

test(`[${ZONE}] net order sales is not cash collected`, () => {
  // The two agreed on all 30 sampled orders only because every one was paid.
  // A COD order has sold value and no cash yet; reporting cash as revenue
  // would make a COD month look empty.
  const cod = { grossTotal: 4500, currentTotal: 4500, refunded: 0 };
  assert.equal(netOrderValue(cod), 4500, "the sale happened");
  // Its netPaymentSet would be 0.00. The definition deliberately ignores that.
  const partiallyPaid = { grossTotal: 10000, currentTotal: 10000, refunded: 0 };
  assert.equal(netOrderValue(partiallyPaid), 10000, "a deposit does not reduce the sale");
});

test(`[${ZONE}] a refund processed later still belongs to the order's own date`, () => {
  // totalRefundedSet is cumulative and carries no date, so a refund issued in
  // a later month reduces the month the ORDER falls in. That is the intended
  // behaviour for net order sales, and it means a closed month can move.
  const order = { grossTotal: 5000, currentTotal: 5000, refunded: 1500 };
  assert.equal(netOrderValue(order), 3500);
  // Nothing in the definition consults a refund date, by construction.
  const source = read("lib/metrics/revenue.ts");
  assert.ok(
    !/refundedAt|refundDate|processedAt/.test(source),
    "the definition must not pretend to attribute refunds by their own date",
  );
});

test(`[${ZONE}] a draft order needs no special case`, () => {
  // Draft Orders are an approved channel, not a different kind of money. The
  // channel decides eligibility; the valuation is the same.
  const draft = { grossTotal: 61647, currentTotal: 61647, refunded: 0 };
  assert.equal(netOrderValue(draft), 61647);
  const source = read("lib/metrics/revenue.ts");
  assert.ok(!/draft/i.test(source.replace(/\/\*[\s\S]*?\*\//g, "")), "no channel logic belongs here");
});

// ===========================================================================
// The shape of the fix
// ===========================================================================

test(`[${ZONE}] nothing is clamped to hide the old defect`, () => {
  // Clamping at zero would have made the original bug invisible: the two bad
  // orders would have read 0.00 instead of -2,499.00 and nobody would have
  // noticed for another year.
  const impossible = { grossTotal: 1000, currentTotal: 1000, refunded: 1500 };
  assert.equal(netOrderValue(impossible), -500, "a negative result is reported, not swallowed");
  assert.equal(revenueAnomaly(impossible), "negative-net", "and flagged");

  const source = read("lib/metrics/revenue.ts");
  assert.ok(!/Math\.max\(0/.test(source), "no clamp in the definition");
});

test(`[${ZONE}] every net-revenue site goes through the one helper`, () => {
  // The arithmetic must not come back. Nine copies is how it got wrong nine
  // times, and a tenth would be wrong on arrival.
  for (const path of ["lib/sync/commerce.ts", "lib/insights/reconcile.ts"]) {
    const code = read(path)
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
    assert.ok(
      !/currentTotal\s*-\s*\(?\s*order\.refunded/.test(code),
      `${path} must not subtract refunds from the current total`,
    );
    assert.match(code, /netOrderValue\(/, `${path} must use the shared definition`);
  }
  // And the misleading field name is gone, so the mistake cannot be retyped.
  const connector = read("lib/connectors/shopify.ts");
  assert.ok(
    !/^\s{2}revenue: number;/m.test(connector),
    "NormalisedOrder must not have a field called `revenue` that is not revenue",
  );
  assert.match(connector, /grossTotal: amount\(order\.totalPriceSet\)/);
});
