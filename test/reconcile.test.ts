/**
 * The reconciliation must never write.
 *
 * Its whole value is that it can be pointed at production and the worst it can
 * do is take time. That is a property of the code, not an intention, so it is
 * asserted against the source: a future edit that reaches for syncCommerce
 * because it is convenient would turn a diagnostic into a backfill.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test(`[${ZONE}] the reconciliation contains no write of any kind`, () => {
  const source = read("lib/insights/reconcile.ts");

  for (const forbidden of [
    "upsert(", "replaceRange(", "clearRange(", "clearSharedColumns(", "dropEmptyRows(",
    "syncCommerce(", "acquireLease(", "INSERT ", "UPDATE ", "DELETE ",
  ]) {
    assert.ok(
      !source.includes(forbidden),
      `reconcile.ts must not contain ${forbidden.trim()} — it is read-only by construction`,
    );
  }

  // It must reach the connector directly. Going through the sync would clear
  // and rewrite the very range it is supposed to be observing.
  assert.match(source, /shopify\.fetchOrders\(/);
  assert.ok(!source.includes('from "@/lib/sync/'), "it must not import the sync layer at all");
});

test(`[${ZONE}] the endpoint is GET-only and bounded`, () => {
  const route = read("app/api/admin/reconcile/route.ts");
  assert.match(route, /export async function GET/);
  assert.ok(!/export async function POST/.test(route), "a POST would imply it fixes what it finds");
  assert.match(route, /requireSession/);
  assert.match(route, /MAX_WINDOW_DAYS/, "an unbounded window would be stopped mid-fetch");
});

test(`[${ZONE}] Shopify's count is only conclusive at exact precision`, () => {
  const source = read("lib/insights/reconcile.ts");
  // Shopify caps counts and does not guarantee exactness on a filtered query,
  // so anything else has to be a hint. Treating it as a verdict would turn a
  // documented approximation into a false discrepancy.
  assert.match(source, /conclusive: counted\.precision === "EXACT"/);
  assert.match(source, /not exact — treat it as corroboration rather than a verdict/);
});

test(`[${ZONE}] the count and the fetch run over the same window`, () => {
  // A count over a different span would look authoritative and disagree for a
  // reason that is not a fault.
  const connector = read("lib/connectors/shopify.ts");
  const uses = [...connector.matchAll(/ordersSearch\(startDate, endDate\)/g)];
  assert.equal(uses.length, 2, "both fetchOrders and fetchOrderCount must use the shared window");
});

test(`[${ZONE}] no customer information is read or returned`, () => {
  const source = read("lib/insights/reconcile.ts");
  // Checked against the code, not the prose: the comments discuss these words
  // precisely because the file avoids them, and a naive scan would flag the
  // explanation rather than a use.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

  // Order names like "#17592" are references, not people. Anything that could
  // identify a customer must not appear.
  for (const field of ["email", "phone", "firstName", "lastName", "address1", "customer."]) {
    assert.ok(!code.includes(field), `reconcile.ts must not touch ${field}`);
  }
  assert.match(source, /A reference, not a person/);
});

test(`[${ZONE}] Shiprocket fallback dates are reported, not counted as discrepancies`, () => {
  const source = read("lib/insights/reconcile.ts");
  // A date the dashboard shows from Shiprocket will differ from Shopify for a
  // reason that is not a fault, and reading it as one would bury the real gaps.
  assert.match(source, /revenue_source = 'shiprocket'/);
  assert.match(source, /a source difference, not a Shopify discrepancy/);
});

test(`[${ZONE}] discrepancies are candidates, never confirmed`, () => {
  const source = read("lib/insights/reconcile.ts");
  // The store holds daily totals per channel and no order references, so when
  // a date is one order short there is no way to say which order is missing.
  // Naming them would invent a precision the data cannot carry.
  assert.ok(!source.includes("unaccountedOrders"), "nothing may claim an order is unaccounted for");
  assert.match(source, /possibleDiscrepancies/);
  assert.match(source, /Candidates, never confirmed/);
  assert.match(source, /candidates: inRange/, "candidates must be every order on the date, not a guess");
});

test(`[${ZONE}] the screen comparison costs no Shopify call`, () => {
  const source = read("lib/insights/reconcile.ts");
  const start = source.indexOf("export async function compareScreens");
  const end = source.indexOf("export async function reconcile");
  const body = start < end ? source.slice(start, end) : source.slice(start);
  // T-21 must stay cheap enough to run continuously. A fetch in here would
  // make an invariant into an audit.
  assert.ok(!body.includes("shopify."), "compareScreens must not call the connector");
  assert.match(body, /commerce_daily_counted[\s\S]*order_geo_daily_counted/);
  // A date in one table and not the other is the loudest disagreement there
  // is; an inner join would silently drop it.
  assert.match(body, /FULL JOIN/);
});

test(`[${ZONE}] the coverage survey costs no Shopify call and has no range limit`, () => {
  const source = read("lib/insights/reconcile.ts");
  const start = source.indexOf("export async function channelCoverage");
  const end = source.indexOf("export type ScreenAgreement");
  const body = start < end ? source.slice(start, end) : source.slice(start);

  // Its whole purpose is to find the months worth fetching before spending a
  // fetch on any of them. A Shopify call in here would defeat that.
  assert.ok(!body.includes("shopify."), "channelCoverage must not call the connector");
  assert.match(body, /FROM commerce_daily/);

  // A date is legacy only when *every* row it has carries an empty channel.
  // BOOL_OR would call a half-migrated date legacy and send it for correction
  // when the allowlist already reaches most of it.
  assert.match(body, /BOOL_AND\(channel = ''\)/);

  // The route must not apply the 32-day cap to it: the survey spans all of
  // history by design, and capping it would defeat the purpose.
  const route = read("app/api/admin/reconcile/route.ts");
  const coverageAt = route.indexOf('coverage") === "1"');
  // Against the check, not the declaration: the constant is defined at the top
  // of the file, so matching its first occurrence compares the survey to a
  // line that has nothing to do with enforcement.
  const capAt = route.indexOf("if (span > MAX_WINDOW_DAYS)");
  assert.ok(coverageAt > 0 && capAt > 0);
  assert.ok(coverageAt < capAt, "the survey must return before the range check");
});

test(`[${ZONE}] Order Geography takes its totals from the ledger, not its own rows`, () => {
  const route = read("app/api/metrics/order-geography/route.ts");
  // One business quantity, calculated in one place. The screen still computes
  // what its own rows add up to, because the difference is the finding — but
  // the headline is the ledger's.
  assert.match(route, /const totals = ledger\s*\?\s*\{ \.\.\.distributed, orders: ledger\.orders, revenue: ledger\.revenue \}/);

  // `distributed` must still be this screen's own rows, not the ledger's
  // figure under another name — the gap between them is the finding. Asserted
  // as the property rather than as the expression: the sum moved into SQL
  // under T-14 and the old assertion pinned `rows.reduce`, which failed on a
  // change that preserved exactly what it was protecting.
  assert.match(route, /const distributed = rollup\?\.distributed/,
    "the distributed total comes from the place rows");
  assert.ok(
    !/const distributed = [^\n]*ledger/.test(route),
    "and never from the ledger, or the gap could not be seen",
  );
  assert.match(route, /orderGap: distributed\.orders - ledger\.orders/,
    "the gap is still measured between the two");
  assert.match(route, /integrity/);
});

test(`[${ZONE}] the difference is never scaled away`, () => {
  const route = read("app/api/metrics/order-geography/route.ts");
  const screen = read("app/components/sections/order-geography.tsx");
  // Scaling cities to fit a corrected total would invent a per-city figure
  // nobody measured, and it would look more trustworthy than the honest one.
  // Word-bounded: an unanchored /ratio/ matches "maxDuration", which is how a
  // check meant to catch redistribution ends up failing on a timeout setting.
  for (const source of [route, screen]) {
    assert.ok(
      !/\bratio\b|\bscaleFactor\b|\bprorate\b|\bredistribute\b|\* *scale\b/i.test(source),
      "no proportional redistribution",
    );
  }
  // Asserted on the words the reader sees, not on a comment: a comment can be
  // true while the screen says nothing, and it is the screen that protects
  // someone about to rank cities on these numbers.
  assert.match(screen, /have not been scaled to fit the correct total/);
  // And the screen must say what is wrong with the breakdown, not merely which
  // screen to believe — the reader is looking at cities here.
  assert.match(screen, /breakdown below is not reliable/);
  assert.match(screen, /city rankings, shares and per-city revenue are all affected/);
});
