/**
 * The historical rebuild has to verify, not just write.
 *
 * Maintenance already walked a range month by month, wrote each one through an
 * idempotent replace, and reported rows and warnings. What it never did was
 * ask whether the month it had just written was right — so a rebuild could
 * report "36 months, 94,000 rows" and leave a month short without anybody
 * knowing until an audit weeks later.
 *
 * There is no React test renderer in this project, so the behaviour is
 * asserted against the source the way the polling tests are. Stated plainly
 * because it is weaker than driving the component would be: it proves the call
 * is made and the comparison is written correctly, not that a browser runs it.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const ui = read("app/components/sections/maintenance.tsx");
const route = read("app/api/admin/backfill/route.ts");

// ===========================================================================
// What was already there, pinned so the rebuild can rely on it
// ===========================================================================

test(`[${ZONE}] the rebuild runs month by month, in the cloud`, () => {
  // One bounded window per request, because a Vercel function is stopped at 60
  // seconds and the whole history is about ten minutes of fetching.
  assert.match(ui, /function months\(from: string, to: string\)/, "the range is split into months");
  assert.match(ui, /for \(const window of windows\)/, "and walked one at a time");
  assert.match(ui, /fetch\("\/api\/admin\/backfill"/, "each month goes to the server");
  assert.match(route, /const MAX_WINDOW_DAYS = 32/, "which refuses a wider window");
});

test(`[${ZONE}] it is resumable and repeating a month is safe`, () => {
  assert.match(ui, /stop\.current = true/, "it can be stopped mid-run");
  assert.match(ui, /re-running is safe/, "and says so");
  // Idempotence is the write layer's property, not the UI's: every historical
  // write replaces its range inside one transaction.
  const commerce = read("lib/sync/commerce.ts");
  assert.match(commerce, /replaceRange\(/, "commerce and pincode geography replace their range");
  assert.match(commerce, /replaceSharedRange\(/, "city and traffic replace only their own columns");
});

test(`[${ZONE}] a concurrent sync is reported, not silently counted as zero rows`, () => {
  assert.match(route, /status: 409/, "the lease conflict has its own status");
  assert.match(route, /Nothing was lost/, "and says the month can be re-run");
  const commerce = read("lib/sync/commerce.ts");
  assert.match(commerce, /acquireLease\(COMMERCE_LEASE/, "one writer at a time");
});

test(`[${ZONE}] every run is recorded where the scheduled syncs are`, () => {
  assert.match(route, /recordSync\(`backfill:\$\{connector\}`/, "so a backfill is visible, not invisible work");
});

// ===========================================================================
// The gap this closes
// ===========================================================================

test(`[${ZONE}] each month is reconciled against Shopify after it is written`, () => {
  assert.match(
    ui, /fetch\(\s*`\/api\/admin\/reconcile\?start=\$\{window\.start\}&end=\$\{window\.end\}`/,
    "the same month must be re-read from Shopify",
  );
  // Against Shopify, not against another of our own tables. Two of our tables
  // agreeing says nothing if both were written from the same wrong rule.
  assert.match(ui, /r\.fetched\?\.countedOrders/, "Shopify's own counted orders");
  assert.match(ui, /r\.stored\?\.revenue/, "against what was just stored");
});

test(`[${ZONE}] verification only applies to the connector that writes orders`, () => {
  // GA4 sessions and ad spend have nothing to reconcile against a Shopify
  // order count, and asking would spend a Shopify crawl to learn nothing.
  assert.match(ui, /verify && connector === "commerce"/, "commerce only");
  const guarded = [...ui.matchAll(/connector === "commerce"/g)];
  assert.ok(guarded.length >= 2, "the run step and the summary must both be guarded");
});

test(`[${ZONE}] a month that does not reconcile is named, loudly`, () => {
  assert.match(ui, /DOES NOT RECONCILE/, "a failing month must be unmissable");
  // Both sides and the gap, so the operator can act rather than re-measure.
  assert.match(ui, /orderGap >= 0 \? "\+" : ""/, "the order gap is signed");
  assert.match(ui, /revenueGap >= 0 \? "\+" : ""/, "and so is the revenue gap");
});

test(`[${ZONE}] the run ends by saying whether the rebuild actually reconciled`, () => {
  // The last line on screen. A rebuild that wrote every month and verified
  // none of them is not a finished rebuild, and "Finished. 94,000 rows" would
  // read as though it were.
  const summary = ui.slice(ui.indexOf("Said last, so it is the line left on screen"));
  assert.match(summary, /All \$\{verified\} month\(s\) reconcile with Shopify/);
  assert.match(summary, /DO NOT reconcile with Shopify/);
  assert.match(summary, /re-running them is safe/);
});

test(`[${ZONE}] the comparison tolerates rounding but not a real gap`, () => {
  // Both sides are numeric(14,2) summed and cast through float, which can
  // leave a hair that is not a disagreement. A rupee, not a percentage.
  assert.match(ui, /orderGap === 0 && Math\.abs\(revenueGap\) <= 1/, "a rupee of slack, no more");
  assert.ok(!/Math\.abs\(revenueGap\) <= (1[0-9]|[2-9][0-9])/.test(ui), "and not a wider one");
});

test(`[${ZONE}] verification can be turned off, and defaults on`, () => {
  // It roughly doubles the Shopify work: the backfill crawls the month and the
  // check crawls it again. Right for a one-time rebuild, wasteful for an
  // ordinary refresh — so it is a choice, defaulting to the careful one.
  assert.match(ui, /useState\(true\)/, "it must default to on");
  assert.match(ui, /setVerify\(event\.target\.checked\)/, "and be switchable");
  assert.match(ui, /roughly doubles the Shopify work/, "with the cost stated on screen");
});

test(`[${ZONE}] the reconcile step is reachable, not dead code`, () => {
  /*
   * The limit of a source-text test, made explicit.
   *
   * Every other assertion here proves the code is PRESENT and correctly
   * written. None of them proves it RUNS: replacing the guard with `if
   * (false)` left all those strings intact — the same guard still appears in
   * the summary block — and the whole file passed. That is worth knowing about
   * rather than papering over, so this asserts the one thing a text scan can
   * check: the branch is guarded by the toggle's state, and the file contains
   * no always-false guard.
   *
   * Driving the component would settle it properly. There is no React test
   * renderer in this project and adding one for this is its own cost.
   */
  const guard = /if \(verify && connector === "commerce"\) \{\s*\n\s*try \{/;
  assert.match(ui, guard, "the reconcile block must be guarded by the toggle, not a constant");

  for (const dead of [/if \(false\)/, /if \(0\)/, /if \(true === false\)/]) {
    assert.ok(!dead.test(ui), `an always-false guard would disable the step silently: ${dead}`);
  }

  // And the fetch must sit inside that guard rather than after it.
  const guardAt = ui.search(guard);
  const fetchAt = ui.indexOf("/api/admin/reconcile?start=");
  const loopEnd = ui.indexOf("setDone((value) => value + 1)");
  assert.ok(guardAt > 0 && fetchAt > guardAt && fetchAt < loopEnd,
    "the reconcile call must be inside the guarded block, within the month loop");
});

test(`[${ZONE}] a failed check is told apart from a failed month`, () => {
  // "not verified" means the write may have been fine and the check did not
  // run. Reporting that as a reconciliation failure would send somebody
  // re-fetching a month that was already correct.
  assert.match(ui, /not verified: \$\{r\.error \?\? check\.status\}/, "a refused check says so");
  assert.match(ui, /not verified: could not reach the server/, "and so does an unreachable one");
  const notVerified = (ui.match(/not verified/g) ?? []).length;
  assert.ok(notVerified >= 2, "both failure paths must be distinguishable from a real gap");
});
