/**
 * Which sales channels count as online revenue.
 *
 * An allowlist, so the expensive failure has flipped direction. A denylist
 * lets an unknown channel through and inflates revenue — which happened, with
 * a ₹10.2 lakh offline order. An allowlist drops anything it cannot identify,
 * so a field Shopify stops populating would silently delete real revenue
 * instead, and a month of sales would read as a quiet month.
 *
 * Both directions are tested, and the second more carefully than the first.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedChannelNames,
  classifyOrderChannel,
  includedChannels,
  normaliseChannel,
} from "../lib/metrics/sales-channel.ts";
import { readFile } from "node:fs/promises";

const ZONE = process.env.TZ ?? "(unset)";

test(`[${ZONE}] the two online channels are counted`, () => {
  assert.equal(classifyOrderChannel({ channelName: "Online Store" }).included, true);
  assert.equal(classifyOrderChannel({ channelName: "fastrr checkout" }).included, true);
});

test(`[${ZONE}] every other channel in this store is excluded`, () => {
  // Taken from the store's own channel list, verbatim.
  for (const channel of [
    "Shopify POS (Warehouse - Budhela)",
    "Google & YouTube",
    "Inbox",
    "Facebook & Instagram",
    "Shopify Product data to Google Document",
    "Headless",
    "Other",
    "AIRTH ADMIN DASHBOARD",
  ]) {
    assert.equal(classifyOrderChannel({ channelName: channel }).included, false, channel);
  }
});

test(`[${ZONE}] sourceName's legacy spelling for the storefront is counted`, () => {
  // "web" is what sourceName carries for a storefront order, and is the most
  // reliably populated of the three fields on older orders.
  assert.equal(classifyOrderChannel({ sourceName: "web" }).included, true);
  assert.equal(classifyOrderChannel({ channelName: "online_store" }).included, true);
});

test(`[${ZONE}] matching is exact, not substring`, () => {
  // A substring rule on "web" would count a channel called "Webhooks", and on
  // "online store" would count "Online Store Preview". Both would quietly
  // re-admit revenue somebody decided to exclude.
  assert.equal(classifyOrderChannel({ channelName: "Webhooks" }).included, false);
  assert.equal(classifyOrderChannel({ channelName: "web store sync" }).included, false);
  assert.equal(classifyOrderChannel({ channelName: "fastrr checkout backup" }).included, false);
});

test(`[${ZONE}] casing and punctuation do not matter`, () => {
  for (const value of ["ONLINE STORE", "online-store", "Online  Store", "Fastrr Checkout", "FASTRR_CHECKOUT"]) {
    assert.equal(classifyOrderChannel({ channelName: value }).included, true, value);
  }
});

test(`[${ZONE}] any one of the three fields is enough`, () => {
  // Shopify reports the origin in channelName, app.name and sourceName, and
  // they disagree about which is populated.
  assert.equal(classifyOrderChannel({ appName: "fastrr checkout" }).included, true);
  assert.equal(classifyOrderChannel({ handle: "Online Store" }).included, true);
});

test(`[${ZONE}] an unrecognised channel is reported by name, not just dropped`, () => {
  // The whole safety net. If a field stops being populated, revenue falls and
  // the sync warning has to say which channel name it did not recognise —
  // otherwise it reads as a quiet month.
  const verdict = classifyOrderChannel({ channelName: "Shopify POS (Warehouse - Budhela)" });
  assert.equal(verdict.included, false);
  assert.equal(verdict.label, "Shopify POS (Warehouse - Budhela)", "the label must survive for the warning");
});

test(`[${ZONE}] an order with no channel at all is identifiable`, () => {
  // Excluded, because an allowlist must be — but labelled distinctly, so a
  // missing field can be told apart from a genuinely offline channel.
  const verdict = classifyOrderChannel({});
  assert.equal(verdict.included, false);
  assert.equal(verdict.label, "(none reported)");
  assert.equal(classifyOrderChannel({ channelName: null, sourceName: "" }).label, "(none reported)");
});

test(`[${ZONE}] the first populated field is the one reported`, () => {
  // So the warning names something a person can match against Shopify's own
  // channel list, rather than a legacy source value.
  assert.equal(classifyOrderChannel({ channelName: "Shopify POS", sourceName: "pos" }).label, "Shopify POS");
});

test(`[${ZONE}] the counted channels are reportable, not hidden`, () => {
  const names = includedChannels();
  assert.deepEqual(names, ["Online Store", "fastrr checkout"]);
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

test(`[${ZONE}] an explicit channel is never overridden by sourceName`, () => {
  // The bug this exists to prevent. An order created through the Admin API
  // carries sourceName "web" whatever channel it belongs to, so treating that
  // as equal evidence counted five offline orders worth ₹1.75 lakh as Online
  // Store on a day Shopify itself recorded none there.
  const verdict = classifyOrderChannel({
    channelName: "AIRTH ADMIN DASHBOARD",
    sourceName: "web",
  });
  assert.equal(verdict.included, false, "the explicit channel decides");
  assert.equal(verdict.label, "AIRTH ADMIN DASHBOARD");
});

test(`[${ZONE}] sourceName still rescues an order with no channel at all`, () => {
  // Older orders may predate channelInformation. Discarding them would delete
  // real revenue, so weak evidence is better than none — but only then.
  const verdict = classifyOrderChannel({ sourceName: "web" });
  assert.equal(verdict.included, true);
  assert.equal(verdict.viaSourceName, true, "and it is recorded as a fallback");
  // The label used to read "Online Store (from sourceName)", which was good
  // prose and is now wrong: the label is normalised and matched against
  // sales_channels by equality, so decorating it would match no row and the
  // order would silently stop counting on the next page load.
  assert.equal(verdict.label, "web");
});

test(`[${ZONE}] every label a verdict can produce is a usable storage key`, () => {
  // The property that replaced the readable label. A label is normalised and
  // compared to sales_channels.channel, so any decoration added to it later
  // would break the match — and the order would vanish from revenue rather
  // than produce an error.
  const cases = [
    { channelName: "Online Store" },
    { channelName: "fastrr checkout" },
    { handle: "Online Store" },
    { appName: "fastrr checkout" },
    { sourceName: "web" },
  ];
  for (const fields of cases) {
    const verdict = classifyOrderChannel(fields);
    assert.equal(verdict.included, true, JSON.stringify(fields));
    assert.ok(
      allowedChannelNames().includes(normaliseChannel(verdict.label)),
      `${verdict.label} must normalise to something the allowlist contains`,
    );
  }
});

test(`[${ZONE}] an unmatched explicit channel is not rescued by sourceName`, () => {
  const verdict = classifyOrderChannel({ channelName: "Headless", sourceName: "web" });
  assert.equal(verdict.included, false);
  assert.equal(verdict.label, "Headless");
});

test(`[${ZONE}] the Shopify query is valid GraphQL, not TypeScript`, async () => {
  // The query lives in a template literal, so neither the compiler nor the
  // linter reads it. A "//" comment inside it is a syntax error Shopify
  // rejects outright — and when it did, the connector returned nothing at all,
  // the sync silently fell back to the other source, and three attempts to fix
  // a revenue figure were made against a path that was never running.
  const source = await readFile(
    new URL("../lib/connectors/shopify.ts", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("const ORDERS_QUERY = `");
  const end = source.indexOf("}`;", start);
  assert.ok(start >= 0 && end > start, "the query should be findable");
  const query = source.slice(start, end);

  assert.ok(!query.includes("//"), "GraphQL comments are #, not //");
  assert.ok(!query.includes("/*"), "GraphQL has no block comments");

  // Braces must balance, which catches a half-finished field selection.
  let depth = 0;
  for (const char of query) {
    if (char === "{") depth++;
    if (char === "}") depth--;
    assert.ok(depth >= 0, "a closing brace arrived before its opening one");
  }

  // The fields the channel allowlist depends on. Losing one of these would
  // not break the query — it would quietly return undefined and every order
  // would fall through to the weakest evidence available.
  for (const field of ["sourceName", "app { name }", "channelInformation", "totalPriceSet"]) {
    assert.ok(query.includes(field), `the query must still request ${field}`);
  }
});
