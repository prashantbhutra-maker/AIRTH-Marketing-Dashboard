/**
 * T-23 — the refund diagnostic, and the limits that make it safe to deploy.
 *
 * Two halves. The first asserts the security properties against the source,
 * because "it is read-only" is worth nothing as an intention: this route
 * carries production Shopify credentials and will be pointed at live financial
 * records, so the absence of writes, of customer fields and of caching has to
 * be a property a test enforces.
 *
 * The second half proves the judgement it exists to make. The diagnostic's
 * whole value is deciding whether `currentTotalPriceSet` already has the
 * refund taken out, and a wrong judgement would come back as a clean,
 * confident answer that sends nine revenue calculations the wrong way. So both
 * worlds are built as fixtures and the verdict must tell them apart — and must
 * refuse where the evidence cannot.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  analyseOrder, scenarioOf, conclude, BUCKETS, MAX_PER_BUCKET,
} from "../lib/insights/refund-audit.ts";
import type { OrderFinancials } from "../lib/connectors/shopify.ts";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * The source with its prose removed, for scans that would otherwise match a
 * comment explaining the very thing they forbid — "DELETE THIS FILE" in a
 * removal note, or a comment stating that customer fields are not requested.
 *
 * Block comments and whole-line comments only. No code line is ever dropped,
 * so this can produce a false alarm but never hide a real one — which is the
 * right direction for a check standing in for a security property.
 */
const code = (path: string) =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join("\n");

// ===========================================================================
// Security and authorisation
// ===========================================================================

test(`[${ZONE}] the diagnostic contains no write of any kind`, () => {
  const source = code("lib/insights/refund-audit.ts");
  for (const forbidden of [
    "upsert(", "replaceRange(", "replaceSharedRange(", "clearRange(",
    "clearSharedColumns(", "dropEmptyRows(", "syncCommerce(", "acquireLease(",
    "INSERT ", "UPDATE ", "DELETE ", "getSql(",
  ]) {
    assert.ok(
      !source.includes(forbidden),
      `refund-audit.ts must not contain ${forbidden.trim()} — it is read-only by construction`,
    );
  }
  assert.ok(!source.includes('from "@/lib/sync/'), "it must not import the sync layer at all");
  assert.ok(!source.includes('from "@/lib/db/'), "and it must not open a database");
});

test(`[${ZONE}] the route is GET-only`, () => {
  const route = read("app/api/admin/refund-audit/route.ts");
  assert.match(route, /export async function GET/);
  for (const verb of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
    assert.ok(
      !new RegExp(`export async function ${verb}\\b`).test(route),
      `a ${verb} handler would imply this endpoint changes something`,
    );
  }
});

test(`[${ZONE}] the route authorises before it does any work`, () => {
  const route = read("app/api/admin/refund-audit/route.ts");
  // requireDiagnostic, not requireSession: this app has one shared password
  // and no role concept, so a session proves only that somebody knew it. See
  // the authorisation test in data-accuracy.test.ts for the full reasoning.
  assert.match(route, /requireDiagnostic\(request\)/, "it must use the second-factor guard");

  // Order matters: a guard placed after the fetch would spend Shopify quota
  // for an anonymous caller and only then refuse them.
  const guardAt = route.indexOf("await requireDiagnostic(request)");
  const workAt = route.indexOf("refundAudit(");
  assert.ok(guardAt > 0 && workAt > 0, "both must be present");
  assert.ok(guardAt < workAt, "the guard must run before the Shopify work");
  assert.match(route, /if \(denied\) return denied;/, "and its refusal must be returned");
});

test(`[${ZONE}] the response is never cached`, () => {
  const route = read("app/api/admin/refund-audit/route.ts");
  assert.match(route, /"Cache-Control": "private, no-store"/);
  assert.match(route, /force-dynamic/);
});

test(`[${ZONE}] the Shopify work is bounded and cannot become a crawl`, () => {
  const route = read("app/api/admin/refund-audit/route.ts");
  const source = read("lib/insights/refund-audit.ts");

  // Bounded twice: at the edge where user input arrives, and again inside, so
  // a future caller that skips the route cannot lift the ceiling.
  assert.match(route, /Math\.min\(MAX_PER_BUCKET/, "the route must clamp `per`");
  assert.match(source, /Math\.min\(MAX_PER_BUCKET/, "and the function must clamp it too");
  assert.ok(MAX_PER_BUCKET <= 15, `MAX_PER_BUCKET is ${MAX_PER_BUCKET}; keep the sample small`);
  assert.ok(BUCKETS.length <= 8, `${BUCKETS.length} buckets; each is a Shopify query`);

  // No pagination anywhere: one page per bucket, by construction.
  assert.ok(!source.includes("hasNextPage"), "the diagnostic must not paginate");
  assert.ok(!source.includes("endCursor"), "and must not follow cursors");
});

test(`[${ZONE}] a non-numeric or oversized \`per\` cannot escape the bound`, () => {
  const route = read("app/api/admin/refund-audit/route.ts");
  assert.match(route, /Number\.isFinite\(requested\)/, "NaN must not reach Math.min");
  assert.match(route, /Math\.max\(1,/, "and zero or negative must not either");
});

test(`[${ZONE}] no customer-identifying field is ever requested`, () => {
  // The selection set is built in the connector, so that is where this has to
  // be enforced. Checked against the temporary block only: the ordinary order
  // fetch legitimately reads shippingAddress for geography.
  const connector = code("lib/connectors/shopify.ts");
  const start = connector.indexOf("export async function fetchOrderFinancials");
  assert.ok(start > 0, "the function must exist");
  // Bounded to this function. Slicing to end-of-file would swallow
  // fetchOrders, which legitimately reads shippingAddress for geography, and
  // the scan would fail for the wrong reason.
  const after = connector.indexOf("\nexport ", start + 1);
  const block = connector.slice(start, after > start ? after : undefined);
  assert.ok(block.length > 200 && block.length < 6000, `block is ${block.length} chars; check bounds`);

  for (const field of [
    "customer", "email", "phone", "billingAddress", "shippingAddress",
    "firstName", "lastName", "displayAddress", "customerJourney",
  ]) {
    assert.ok(
      !block.includes(field),
      `fetchOrderFinancials must not request ${field} — this question is about money`,
    );
  }
});

test(`[${ZONE}] the evidence returned carries no credential and no personal data`, () => {
  const source = code("lib/insights/refund-audit.ts");
  for (const leak of [
    "TOKEN", "SECRET", "accessToken", "access_token", "CLIENT_ID", "CLIENT_SECRET",
    "readCredential", "requireCredential", "process.env",
  ]) {
    assert.ok(!source.includes(leak), `refund-audit.ts must not touch ${leak}`);
  }
  // The shape is fixed in code, so an order object cannot be spread into the
  // response wholesale and carry something unintended with it.
  assert.ok(
    !/\.\.\.order\b/.test(source),
    "an order must never be spread into the result; every field is named",
  );
});

test(`[${ZONE}] the diagnostic is marked temporary, with removal instructions`, () => {
  // It carries production credentials and exists to answer one question. The
  // next person needs to know it is meant to go.
  for (const path of [
    "lib/insights/refund-audit.ts",
    "app/api/admin/refund-audit/route.ts",
  ]) {
    const source = read(path);
    assert.match(source, /TEMPORARY/, `${path} must say so`);
    assert.match(source, /DELETE TH/i, `${path} must say what to remove`);
  }
});

// ===========================================================================
// The judgement
// ===========================================================================

const order = (over: Partial<OrderFinancials> = {}): OrderFinancials => ({
  name: "#1",
  createdAt: "2026-03-04T10:00:00Z",
  processedAt: "2026-03-04T10:00:00Z",
  cancelledAt: null,
  test: false,
  edited: false,
  financialStatus: "PAID",
  currency: "INR",
  channel: "Online Store",
  money: { totalPriceSet: 10000, currentTotalPriceSet: 10000, totalRefundedSet: 0, netPaymentSet: 10000 },
  transactions: [],
  refundRecords: 0,
  returns: [],
  ...over,
});

const money = (gross: number, current: number, refunded: number, extra: Record<string, number> = {}) =>
  ({ totalPriceSet: gross, currentTotalPriceSet: current, totalRefundedSet: refunded, ...extra });

const txn = (kind: string, amount: number, status = "SUCCESS") => ({ kind, status, amount });

test(`[${ZONE}] a refund that moved the current total reads as NET`, () => {
  // World A: Shopify adjusted the order. 10,000 placed, 2,500 refunded,
  // current total 7,500. Subtracting the refund again would give 5,000.
  const evidence = analyseOrder(order({
    money: money(10000, 7500, 2500), financialStatus: "PARTIALLY_REFUNDED",
  }));
  assert.equal(evidence.verdict, "CURRENT-IS-NET");
  assert.equal(evidence.drop, 2500);
  assert.equal(evidence.f1CurrentMinusRefunded, 5000, "the double-deducted figure");
  assert.equal(evidence.f2CurrentOnly, 7500, "the figure that matches the refund");
});

test(`[${ZONE}] a refund that did not move the current total reads as GROSS`, () => {
  const evidence = analyseOrder(order({
    money: money(10000, 10000, 2500), financialStatus: "PARTIALLY_REFUNDED",
  }));
  assert.equal(evidence.verdict, "CURRENT-IS-GROSS");
  assert.equal(evidence.drop, 0);
  assert.equal(evidence.f1CurrentMinusRefunded, 7500, "matches what was actually kept");
});

test(`[${ZONE}] an edited order is withheld even when the arithmetic looks clean`, () => {
  // The trap. drop == refunded exactly, which on an unedited order would be
  // proof of NET — but an edit moves the current total too, so the match may
  // be coincidence. This is why one arithmetic test is not sufficient.
  const evidence = analyseOrder(order({
    edited: true, money: money(10000, 7500, 2500), financialStatus: "PARTIALLY_REFUNDED",
  }));
  assert.equal(evidence.drop, 2500, "the arithmetic does match");
  assert.equal(evidence.verdict, "INDETERMINATE-EDITED", "and it is still refused");
  assert.match(evidence.because, /edited/);
});

test(`[${ZONE}] an order adjusted by some other amount is not forced into either answer`, () => {
  const evidence = analyseOrder(order({ money: money(10000, 6000, 2500) }));
  assert.equal(evidence.verdict, "PARTIAL-ADJUSTMENT");
});

test(`[${ZONE}] an unrefunded order is never used as evidence`, () => {
  // Without this, `drop == 0` on a clean order would be miscounted as proof
  // that the current total is gross.
  assert.equal(analyseOrder(order()).verdict, "no-refund");
});

test(`[${ZONE}] rounding is tolerated; a rupee is not`, () => {
  assert.equal(
    analyseOrder(order({ money: money(10000, 7500.004, 2499.999) })).verdict,
    "CURRENT-IS-NET",
  );
  assert.equal(
    analyseOrder(order({ money: money(10000, 7499, 2500) })).verdict,
    "PARTIAL-ADJUSTMENT",
    "tolerance must not be wide enough to swallow a real discrepancy",
  );
});

test(`[${ZONE}] cash flow is read from transactions, and only successful ones`, () => {
  const evidence = analyseOrder(order({
    money: money(10000, 7500, 2500),
    transactions: [
      txn("SALE", 10000),
      txn("REFUND", 2500),
      txn("REFUND", 9999, "FAILURE"),  // must not count
      txn("AUTHORIZATION", 10000),     // not a movement of money
    ],
  }));
  assert.equal(evidence.receivedCash, 10000);
  assert.equal(evidence.refundedCash, 2500, "a failed refund moved no money");
  assert.equal(evidence.netCash, 7500);
});

test(`[${ZONE}] the cash side corroborates, and can contradict`, () => {
  const supportsNet = analyseOrder(order({
    money: money(10000, 7500, 2500),
    transactions: [txn("SALE", 10000), txn("REFUND", 2500)],
  }));
  assert.match(supportsNet.corroboration, /supports NET/);

  const supportsGross = analyseOrder(order({
    money: money(10000, 10000, 2500),
    transactions: [txn("SALE", 10000), txn("REFUND", 2500)],
  }));
  assert.match(supportsGross.corroboration, /supports GROSS/);
});

test(`[${ZONE}] with no transactions the cash check abstains rather than guessing`, () => {
  const evidence = analyseOrder(order({ money: money(10000, 7500, 2500), transactions: [] }));
  assert.equal(evidence.corroboration, "none available");
  assert.equal(evidence.refundFieldMatchesCash, null);
});

test(`[${ZONE}] a refund field disagreeing with the refund transactions is flagged`, () => {
  const evidence = analyseOrder(order({
    money: money(10000, 7500, 2500),
    transactions: [txn("SALE", 10000), txn("REFUND", 1000)],
  }));
  assert.equal(evidence.refundFieldMatchesCash, false);
});

test(`[${ZONE}] a missing money field is absent, never zero`, () => {
  // A field this API version does not expose must not read as ₹0.00 and enter
  // a total as though it had been measured.
  const evidence = analyseOrder(order({ money: { totalPriceSet: 10000 } }));
  assert.equal(evidence.current, null);
  assert.equal(evidence.netPaymentField, null);
  assert.equal(evidence.gross, 10000);
});

// --------------------------------------------------------------- conclusions

test(`[${ZONE}] a run of only edited orders concludes nothing`, () => {
  const rows = [
    analyseOrder(order({ name: "#1", edited: true, money: money(10000, 7500, 2500) })),
    analyseOrder(order({ name: "#2", edited: true, money: money(5000, 4000, 1000) })),
  ];
  const result = conclude(rows);
  assert.equal(result.verdict, "INSUFFICIENT EVIDENCE");
  assert.equal(result.safeToAct, false);
  assert.equal(result.counts.editedOut, 2);
});

test(`[${ZONE}] thirty unrefunded orders still conclude nothing`, () => {
  const rows = Array.from({ length: 30 }, (_, i) => analyseOrder(order({ name: `#${i}` })));
  const result = conclude(rows);
  assert.equal(result.verdict, "INSUFFICIENT EVIDENCE");
  assert.equal(result.counts.withRefund, 0);
  assert.equal(result.safeToAct, false);
});

test(`[${ZONE}] disagreeing orders report MIXED, not a majority verdict`, () => {
  const rows = [
    analyseOrder(order({ name: "#1", money: money(10000, 7500, 2500) })),
    analyseOrder(order({ name: "#2", money: money(10000, 7500, 2500) })),
    analyseOrder(order({ name: "#3", money: money(10000, 10000, 2500) })),
  ];
  const result = conclude(rows);
  assert.equal(result.verdict, "MIXED — DEPENDS ON SCENARIO");
  assert.equal(result.safeToAct, false, "a 2-1 split is not a licence to change the formula");
});

test(`[${ZONE}] a clean sweep concludes, and names the consequence`, () => {
  const rows = [1, 2, 3].map((i) => analyseOrder(order({
    name: `#${i}`, money: money(10000, 7500, 2500),
    transactions: [txn("SALE", 10000), txn("REFUND", 2500)],
  })));
  const result = conclude(rows);
  assert.equal(result.verdict, "CURRENT IS NET OF REFUNDS");
  assert.match(result.detail, /DOUBLE-DEDUCTS/);
  assert.equal(result.safeToAct, true);
});

test(`[${ZONE}] a verdict the cash contradicts is not safe to act on`, () => {
  // Arithmetic says NET; the cash says the current total is gross receipts.
  // Something is being misread and the run must not be used.
  const rows = [analyseOrder(order({
    money: money(10000, 7500, 2500),
    transactions: [txn("SALE", 7500), txn("REFUND", 2500)],
  }))];
  const result = conclude(rows);
  assert.equal(result.cash.supportsGross, 1);
  assert.equal(result.contradicted, true);
  assert.equal(result.safeToAct, false);
});

test(`[${ZONE}] a cancelled order is never evidence about refunds`, () => {
  // Cancellation zeroes the current total, so without excluding these the
  // bucket would fill with false NET readings.
  const rows = [analyseOrder(order({
    cancelledAt: "2026-03-05T00:00:00Z", money: money(10000, 0, 10000),
  }))];
  const result = conclude(rows);
  assert.equal(result.counts.withRefund, 0);
  assert.equal(result.verdict, "INSUFFICIENT EVIDENCE");
});

// ----------------------------------------------------------------- scenarios

test(`[${ZONE}] every scenario the brief names is recognised`, () => {
  const cases: Array<[string, OrderFinancials]> = [
    ["No refund", order()],
    ["Edited, no refund", order({ edited: true })],
    ["Partial refund WITHOUT return", order({ money: money(10000, 7500, 2500) })],
    ["Partial refund WITH returned items", order({
      money: money(10000, 7500, 2500), returns: [{ status: "CLOSED" }],
    })],
    ["Refunded shipping", order({
      money: money(10000, 9800, 200, { totalRefundedShippingSet: 200 }),
    })],
    ["Fully refunded", order({ money: money(10000, 0, 10000) })],
    ["Edited AND refunded", order({ edited: true, money: money(10000, 7500, 2500) })],
    ["Cancelled order", order({ cancelledAt: "2026-03-05T00:00:00Z" })],
  ];
  for (const [expected, input] of cases) {
    assert.equal(scenarioOf(analyseOrder(input)), expected, `misfiled: ${expected}`);
  }
});

test(`[${ZONE}] cancellation is filed as cancellation even when also refunded`, () => {
  const evidence = analyseOrder(order({
    cancelledAt: "2026-03-05T00:00:00Z", money: money(10000, 0, 10000),
  }));
  assert.equal(scenarioOf(evidence), "Cancelled order");
});

test(`[${ZONE}] the oldest refunded orders are sampled, not only the newest`, () => {
  // Sampling only recent orders would describe today's Shopify behaviour and
  // then apply the answer to three years of history.
  assert.ok(
    BUCKETS.some((bucket) => bucket.oldest === true),
    "at least one bucket must read from the oldest end",
  );
  assert.ok(
    BUCKETS.some((bucket) => bucket.search.includes("partially_refunded") && bucket.oldest),
    "including a partial-refund bucket, which is the discriminating case",
  );
});

// ---------------------------------------------------------------------------
// Edit detection must not depend on one optional field
//
// `edited` is read from the schema and may be absent in an API version. The
// first implementation read `order.edited === true`, so an absent flag meant
// nothing was ever withheld — and an edited order would have been counted as
// clean evidence, which is the single failure this diagnostic exists to avoid.
// ---------------------------------------------------------------------------

test(`[${ZONE}] an absent edited flag does not silently mean "not edited"`, () => {
  // No flag, no originalTotalPriceSet: an edit cannot be ruled out, so no
  // verdict may be given. Previously this produced a confident CURRENT-IS-NET.
  const evidence = analyseOrder(order({
    edited: null, money: money(10000, 7500, 2500),
  }));
  assert.equal(evidence.wasEdited, null, "it is unknown, not false");
  assert.equal(evidence.editEvidence, "none");
  assert.equal(evidence.verdict, "INDETERMINATE-EDIT-UNKNOWN");
  assert.match(evidence.because, /cannot be ruled out/);
});

test(`[${ZONE}] with no flag, the totals establish whether an order was edited`, () => {
  // originalTotalPriceSet is the total at creation and totalPriceSet the total
  // before returns, so a difference between them is an edit and nothing else.
  const edited = analyseOrder(order({
    edited: null,
    money: { ...money(10000, 7500, 2500), originalTotalPriceSet: 12000 },
  }));
  assert.equal(edited.wasEdited, true);
  assert.equal(edited.editEvidence, "totals");
  assert.equal(edited.editShift, 2000);
  assert.equal(edited.verdict, "INDETERMINATE-EDITED");

  const untouched = analyseOrder(order({
    edited: null,
    money: { ...money(10000, 7500, 2500), originalTotalPriceSet: 10000 },
  }));
  assert.equal(untouched.wasEdited, false, "equal totals mean no edit");
  assert.equal(untouched.editEvidence, "totals");
  assert.equal(untouched.verdict, "CURRENT-IS-NET", "so the evidence is usable");
});

test(`[${ZONE}] the flag wins over the totals when both are present`, () => {
  // Shopify's own answer is better evidence than an inference from two fields.
  const evidence = analyseOrder(order({
    edited: true,
    money: { ...money(10000, 7500, 2500), originalTotalPriceSet: 10000 },
  }));
  assert.equal(evidence.editEvidence, "flag");
  assert.equal(evidence.wasEdited, true);
  assert.equal(evidence.verdict, "INDETERMINATE-EDITED");
});

test(`[${ZONE}] the original total is reported alongside the current one`, () => {
  // The brief asks for original order totals and current totals as distinct
  // quantities. They differ only on an edited order, which is why the field
  // was fetched; it was being fetched and then dropped.
  const evidence = analyseOrder(order({
    money: { ...money(10000, 7500, 2500), originalTotalPriceSet: 12000 },
  }));
  assert.equal(evidence.originalAtCreation, 12000, "at creation");
  assert.equal(evidence.gross, 10000, "before returns");
  assert.equal(evidence.current, 7500, "after returns and edits");
});

test(`[${ZONE}] an unknown-edit order is withheld from the conclusion, not counted`, () => {
  const rows = [1, 2, 3].map((i) => analyseOrder(order({
    name: `#${i}`, edited: null, money: money(10000, 7500, 2500),
  })));
  const result = conclude(rows);
  assert.equal(result.counts.editedOut, 3, "all three are withheld");
  assert.equal(result.verdict, "INSUFFICIENT EVIDENCE");
  assert.equal(result.safeToAct, false);
});
