/**
 * Keeping offline orders out of online revenue.
 *
 * An internal admin tool writes offline sales into Shopify. One of them was
 * ₹10.2 lakh against a typical basket near ₹3,000, so the failure here is not
 * a rounding error — a single missed order becomes the best day in the
 * company's history, and the spike detector will say so.
 *
 * The opposite failure matters just as much: over-matching would silently
 * delete real online revenue, and nothing on the screen would show a gap.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { isOfflineChannel, excludedChannels } from "../lib/metrics/sales-channel.ts";

const ZONE = process.env.TZ ?? "(unset)";

test(`[${ZONE}] the admin dashboard channel is excluded`, () => {
  assert.equal(isOfflineChannel("AIRTH ADMIN DASHBOARD"), true);
});

test(`[${ZONE}] casing and spacing do not matter`, () => {
  // Shopify returns this label from three different fields and they do not
  // agree on case or punctuation.
  for (const value of [
    "airth admin dashboard",
    "Airth Admin Dashboard",
    "AIRTH  ADMIN  DASHBOARD",
    "airth-admin-dashboard",
    "AIRTH_ADMIN_DASHBOARD",
  ]) {
    assert.equal(isOfflineChannel(value), true, value);
  }
});

test(`[${ZONE}] a rename that keeps the name is still caught`, () => {
  // Substring matching, so a version suffix does not quietly re-admit a
  // channel somebody already decided to exclude.
  assert.equal(isOfflineChannel("AIRTH ADMIN DASHBOARD (v2)"), true);
  assert.equal(isOfflineChannel("Orders from AIRTH Admin Dashboard"), true);
});

test(`[${ZONE}] any one of several fields is enough`, () => {
  // Callers pass whatever their API gives them and leave the rest undefined.
  assert.equal(isOfflineChannel(undefined, "AIRTH ADMIN DASHBOARD", null), true);
  assert.equal(isOfflineChannel(null, undefined, "", "AIRTH ADMIN DASHBOARD"), true);
});

test(`[${ZONE}] real online channels are kept`, () => {
  // The expensive failure in the other direction: excluding these would delete
  // real revenue and leave no visible gap.
  for (const value of [
    "web", "Online Store", "shopify_draft_order", "pos", "Instagram",
    "Facebook", "Google", "checkout_one", "Shop app", "", null, undefined,
  ]) {
    assert.equal(isOfflineChannel(value), false, String(value));
  }
});

test(`[${ZONE}] an order with no channel information is kept`, () => {
  // Absence is not evidence of an offline sale, and dropping unlabelled orders
  // would quietly remove every order from a source that does not set the field.
  assert.equal(isOfflineChannel(), false);
  assert.equal(isOfflineChannel(null, null, null), false);
});

test(`[${ZONE}] a partial word does not match`, () => {
  // "admin" alone must not exclude, or a channel called "Admin Preview" would
  // take real orders with it.
  assert.equal(isOfflineChannel("admin"), false);
  assert.equal(isOfflineChannel("dashboard"), false);
  assert.equal(isOfflineChannel("AIRTH"), false);
});

test(`[${ZONE}] the excluded list is reportable, not hidden`, () => {
  // The health screen states which channels are excluded rather than leaving
  // a revenue difference for somebody to discover and distrust.
  const names = excludedChannels();
  assert.ok(names.length >= 1);
  assert.ok(names.some((name) => name.includes("airth admin dashboard")));
});

test(`[${ZONE}] order ids match across the two systems' formats`, () => {
  // Shopify shows "#17592"; Shiprocket stores "17592", the full name, or its
  // own numeric id depending on when the integration was set up. The digits
  // are the only thing both agree on, and an order number is unique within a
  // store so comparing them cannot match across orders.
  const excluded = new Set(["#17592", "17592"]);
  const matches = (id: string) => {
    if (excluded.has(id)) return true;
    const digits = id.replace(/\D/g, "");
    return digits.length > 0 && excluded.has(digits);
  };
  assert.equal(matches("#17592"), true, "Shopify's own form");
  assert.equal(matches("17592"), true, "bare digits");
  assert.equal(matches("AIRTH-17592"), true, "a prefixed variant");
  assert.equal(matches("17593"), false, "the next order must not be caught");
  assert.equal(matches(""), false, "a blank id excludes nothing");
});
