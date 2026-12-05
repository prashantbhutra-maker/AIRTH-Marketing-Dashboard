/**
 * A successful HTTP response is not a complete one.
 *
 * fetchOrders used optional chaining at every step of its pagination loop, so
 * each malformed shape below became "we are done" rather than an error: a
 * missing nodes array read as an empty page, a missing pageInfo read as the
 * last page, and a next-page flag without a cursor read as the end. The sync
 * would then clear the range and write the short result, and the only symptom
 * would be a quiet month.
 *
 * These drive the real fetchOrders against a stubbed transport, so the
 * pagination logic under test is the shipped one rather than a restatement.
 */

import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { readFileSync } from "node:fs";

const ZONE = process.env.TZ ?? "(unset)";

/** One order node, shaped as the query asks for it. */
const order = (id: string) => ({
  id, name: `#${id}`, createdAt: "2026-09-10T08:00:00Z", test: false,
  currentTotalPriceSet: { shopMoney: { amount: "1000", currencyCode: "INR" } },
  totalPriceSet: { shopMoney: { amount: "1000", currencyCode: "INR" } },
  totalRefundedSet: { shopMoney: { amount: "0", currencyCode: "INR" } },
  displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED",
  cancelledAt: null, sourceName: "web", customAttributes: [],
  channelInformation: { channelDefinition: { channelName: "Online Store", handle: "online-store" } },
  shippingAddress: { city: "Mumbai", provinceCode: "MH", province: "Maharashtra", zip: "400001" },
});

/**
 * Runs fetchOrders against a scripted sequence of GraphQL bodies.
 *
 * The module reads credentials at call time, so they are supplied here; no
 * request leaves the process because fetch itself is replaced.
 */
async function fetchWith(pages: unknown[]): Promise<{ error?: string; count?: number }> {
  // The connector reads these at call time. A static access token short-
  // circuits the OAuth exchange, so no second request shape is needed here.
  // Values are obvious placeholders and reach nothing: fetch is replaced below.
  process.env.SHOPIFY_STORE_DOMAIN = "example.myshopify.com";
  process.env.SHOPIFY_ADMIN_ACCESS_TOKEN = "test-token-not-a-real-credential";
  let at = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    const body = pages[Math.min(at++, pages.length - 1)];
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const { fetchOrders } = await import("../lib/connectors/shopify.ts");
    const orders = await fetchOrders("2026-09-01", "2026-09-30");
    return { count: orders.length };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    globalThis.fetch = original;
    mock.restoreAll();
  }
}

const page = (nodes: unknown[], hasNextPage = false, endCursor: string | null = null) => ({
  data: { orders: { nodes, pageInfo: { hasNextPage, endCursor } } },
});

test(`[${ZONE}] a missing nodes array is an error, not an empty page`, async () => {
  // Read as zero orders this silently drops everything on the page, and the
  // sync then clears the range and writes nothing.
  const result = await fetchWith([{ data: { orders: { pageInfo: { hasNextPage: false } } } }]);
  assert.match(result.error ?? "", /no nodes array/);
});

test(`[${ZONE}] a missing pageInfo is an error, not the last page`, async () => {
  const result = await fetchWith([{ data: { orders: { nodes: [order("1")] } } }]);
  assert.match(result.error ?? "", /no pageInfo/);
});

test(`[${ZONE}] more pages with no cursor is an error, not the end`, async () => {
  // The shape that truncates most quietly: the API says there is more and
  // gives nothing to continue from, and the loop simply stopped.
  const result = await fetchWith([page([order("1")], true, null)]);
  assert.match(result.error ?? "", /no cursor to continue from/);
});

test(`[${ZONE}] a genuinely empty result is not an error`, async () => {
  // The false positive to avoid. A range with no orders — a quiet period, or
  // dates before the store existed — must come back as zero, not a failure.
  const result = await fetchWith([page([], false, null)]);
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.count, 0);
});

test(`[${ZONE}] a well-formed multi-page fetch still works`, async () => {
  // The checks must not break the ordinary path.
  const result = await fetchWith([
    page([order("1"), order("2")], true, "cursor-1"),
    page([order("3")], false, null),
  ]);
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.count, 3);
});

test(`[${ZONE}] the volume guard is applied before anything is written`, () => {
  // It lives in the sync rather than the connector, because only the sync
  // knows what is already stored. A refusal after the delete would be no
  // protection at all, so the ordering is asserted.
  const sync = readFileSync(new URL("../lib/sync/commerce.ts", import.meta.url), "utf8");
  const guardAt = sync.indexOf("suspiciousDrop(comparable");
  // Every clear now happens inside a replace, in the write's own transaction.
  assert.equal(sync.indexOf("clearRange(sql,"), -1, "no delete is sent apart from its write");
  const firstWriteAt = sync.indexOf("await replaceRange(sql,");
  assert.ok(guardAt > 0 && firstWriteAt > 0);
  assert.ok(guardAt < firstWriteAt, "the guard must run before the first write");

  // Both sides must be counted over the same calendar window. The Shopify
  // search deliberately runs a day early and two days late, so counting the
  // raw fetch would inflate it and hide the truncation this looks for.
  assert.match(
    sync,
    /shopifyAll\.filter\(\s*\(order\) => order\.date >= startDate && order\.date <= endDate,?\s*\)\.length/,
    "the fetched side must be trimmed to the stored side's window",
  );
  // And the stored side must be Shopify only — never Shiprocket's fallback rows.
  assert.match(sync, /WHERE source = 'shopify' AND date BETWEEN \$\{startDate\}/);
});

// ───────────────────────────── the drop decision, in isolation

test(`[${ZONE}] a truncated fetch is caught`, async () => {
  const { suspiciousDrop } = await import("../lib/sync/commerce.ts");
  // One page of 250 lost out of 300 stored.
  assert.ok(suspiciousDrop(50, 300), "a 83% fall must be refused");
  assert.equal(Math.round(suspiciousDrop(50, 300)!.fraction * 100), 83);
  // Three of three hundred — the case the structural checks cannot see.
  assert.ok(suspiciousDrop(3, 300));
});

test(`[${ZONE}] small ranges never trip it`, async () => {
  const { suspiciousDrop } = await import("../lib/sync/commerce.ts");
  // Two orders against three is a 33% fall and means nothing.
  for (const [fetched, stored] of [[1, 5], [0, 3], [2, 19], [1, 19]] as const) {
    assert.equal(suspiciousDrop(fetched, stored), null, `${fetched} of ${stored}`);
  }
});

test(`[${ZONE}] a newly covered range is not a regression`, async () => {
  const { suspiciousDrop } = await import("../lib/sync/commerce.ts");
  // Nothing stored yet: a first backfill of any month must not be blocked.
  assert.equal(suspiciousDrop(0, 0), null);
  assert.equal(suspiciousDrop(500, 0), null);
});

test(`[${ZONE}] historically incomplete channel data is a rise, not a fall`, async () => {
  const { suspiciousDrop } = await import("../lib/sync/commerce.ts");
  // Dates written before the channel column hold only the orders that passed
  // the old ingest filter, so a fetch legitimately returns more. September was
  // exactly this: 250 stored, 261 fetched once Draft Orders came through.
  assert.equal(suspiciousDrop(261, 250), null);
  assert.equal(suspiciousDrop(1000, 100), null, "a large rise is still not a fall");
});

test(`[${ZONE}] cancellations and refunds cannot trigger it`, async () => {
  const { suspiciousDrop } = await import("../lib/sync/commerce.ts");
  // A cancelled order is still fetched and still counted in the stored total,
  // which sums orders and cancelled together — so a cancellation moves one
  // between columns and changes neither side of this comparison.
  const storedTotal = 100;          // e.g. 90 live + 10 cancelled
  assert.equal(suspiciousDrop(100, storedTotal), null, "10 more cancellations, same total");
  // A refund changes money, never counts.
  assert.equal(suspiciousDrop(100, 100), null);
});

test(`[${ZONE}] a channel being toggled cannot trigger it`, async () => {
  const { suspiciousDrop } = await import("../lib/sync/commerce.ts");
  // Every order is stored whatever its channel, so inclusion changes what is
  // read and never what is counted here. Both sides stay whole.
  assert.equal(suspiciousDrop(277, 277), null);
});

test(`[${ZONE}] the boundary is 20%, inclusive`, async () => {
  const { suspiciousDrop } = await import("../lib/sync/commerce.ts");
  assert.equal(suspiciousDrop(80, 100), null, "exactly 20% is allowed through");
  assert.ok(suspiciousDrop(79, 100), "just past it is refused");
});
