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
import { readFileSync } from "node:fs";
import {
  APPROVED_CHANNELS,
  CANONICAL_CHANNELS,
  EXCLUDED_CHANNELS,
  allowedChannelNames,
  canonicalChannel,
  channelPolicy,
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

test(`[${ZONE}] sourceName's ambiguous "web" is not counted`, () => {
  // It used to be, as weak evidence for the storefront. It is not any more.
  //
  // `sourceName` reports "web" for a storefront order AND for everything
  // written through the Admin API, so admitting it attributes internal offline
  // sales to Online Store. The reason it was tolerated was a fear of deleting
  // revenue from orders that predate `channelInformation` — and a reconcile of
  // all 36 months of this store's history settled that: every order carries an
  // explicit channel, "(none reported)" appears nowhere, and this rescue has
  // never once fired. Closing it moves no rupee and shuts a fail-open path.
  assert.equal(classifyOrderChannel({ sourceName: "web" }).included, false);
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
  // All three approved channels. Draft Orders used to be absent here and from
  // the constants, counting only because a row existed in sales_channels — so
  // a lookup failure dropped it with no symptom.
  assert.deepEqual(includedChannels(), ["Online Store", "Fastrr Checkout", "Draft Orders"]);
});

test(`[${ZONE}] genuine Draft Orders are counted, and the Admin tool is not`, () => {
  // The distinction the whole policy turns on. Both originate in the Admin;
  // they are different Shopify publication channels and are told apart by
  // name, never inferred from where the order was created.
  assert.equal(classifyOrderChannel({ channelName: "Draft Orders" }).included, true);
  assert.equal(classifyOrderChannel({ channelName: "draft orders" }).included, true);
  assert.equal(classifyOrderChannel({ channelName: "airth admin dashboard" }).included, false);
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

test(`[${ZONE}] an order carrying only sourceName is visible but not counted`, () => {
  // Fail closed, and stay diagnosable. The order is not discarded and not
  // silently absorbed into Online Store: it is stored under the channel
  // "web", which no longer appears in the allowlist, so it is excluded and a
  // run of such orders is visible as a named channel rather than as a quiet
  // lift in storefront revenue.
  const verdict = classifyOrderChannel({ sourceName: "web" });
  assert.equal(verdict.included, false);
  assert.equal(verdict.viaSourceName, true, "and it is recorded as weak evidence");
  // The label used to read "Online Store (from sourceName)", which was good
  // prose and is now wrong: the label is normalised and matched against
  // sales_channels by equality, so decorating it would match no row.
  assert.equal(verdict.label, "web");
});

test(`[${ZONE}] every label a verdict can produce is a usable storage key`, () => {
  // The property that replaced the readable label. A label is normalised and
  // compared to sales_channels.channel, so any decoration added to it later
  // would break the match — and the order would vanish from revenue rather
  // than produce an error.
  const counted = [
    { channelName: "Online Store" },
    { channelName: "fastrr checkout" },
    { channelName: "Draft Orders" },
    { handle: "Online Store" },
    { appName: "fastrr checkout" },
  ];
  for (const fields of counted) {
    const verdict = classifyOrderChannel(fields);
    assert.equal(verdict.included, true, JSON.stringify(fields));
    assert.ok(
      allowedChannelNames().includes(normaliseChannel(verdict.label)),
      `${verdict.label} must normalise to something the allowlist contains`,
    );
  }

  // An excluded verdict's label has to be just as usable a key: it is what
  // gets stored, and the view matches it against sales_channels by equality.
  for (const fields of [{ sourceName: "web" }, { channelName: "airth admin dashboard" }, {}]) {
    const verdict = classifyOrderChannel(fields);
    assert.equal(verdict.included, false, JSON.stringify(fields));
    // It must still normalise to a non-empty key. A label that normalises to
    // "" would be stored as channel = '', which every _counted view treats as
    // a legacy row and counts UNCONDITIONALLY — so an excluded order with a
    // blank label would come back as revenue.
    assert.ok(
      normaliseChannel(verdict.label).length > 0,
      `${JSON.stringify(fields)} produced label ${JSON.stringify(verdict.label)}, which normalises to nothing`,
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

// ---------------------------------------------------------------------------
// A configuration failure is not a policy
//
// The defect these pin down cost 15 Draft Orders and ₹83,739.00 with no
// symptom: `sales_channels` is the central source of eligibility, the code
// held a fallback that did not include Draft Orders, and an empty result was
// indistinguishable from a failed lookup. Both produced confident totals.
// ---------------------------------------------------------------------------

test(`[${ZONE}] a failed lookup is reported, not absorbed`, () => {
  const policy = channelPolicy(null);
  assert.equal(policy.unavailable, true, "the caller must be able to see this happened");
  assert.equal(policy.source, "fallback");
  // And the fallback it falls back to must itself be complete, or the failure
  // silently becomes a wrong number instead of an unavailable one.
  assert.deepEqual(policy.driftFromFallback, [], "the fallback must cover all three approved channels");
  assert.equal(policy.empty, false);
});

test(`[${ZONE}] a deliberately empty policy is honoured as empty`, () => {
  // Not the same event as a failure, and it used to be treated as one: the old
  // `fromDatabase?.length` test sent both down the fallback path, so a table
  // emptied on purpose quietly counted the constants instead of nothing.
  const policy = channelPolicy([]);
  assert.equal(policy.unavailable, false, "the configuration was read successfully");
  assert.equal(policy.source, "database");
  assert.deepEqual(policy.allowed, [], "nothing counts");
  assert.equal(policy.empty, true, "and `empty` is the signal for it, distinct from a failure");
  assert.deepEqual(
    [...policy.driftFromFallback].sort(), [...APPROVED_CHANNELS].sort(),
    "drift notes that none of the seeded channels are covered",
  );
});

test(`[${ZONE}] a failure and an empty policy are distinguishable`, () => {
  // The whole point. If these two ever compare equal again, a configuration
  // outage is being served as a business decision.
  const failed = channelPolicy(null);
  const empty = channelPolicy([]);
  assert.notDeepEqual(failed, empty);
  assert.notEqual(failed.unavailable, empty.unavailable);
});

test(`[${ZONE}] a policy missing one approved channel says which`, () => {
  // Exactly the production state that dropped the Draft Orders: the table was
  // readable and simply did not have the row.
  const policy = channelPolicy(["online store", "fastrr checkout"]);
  assert.equal(policy.unavailable, false);
  assert.equal(policy.empty, false);
  assert.deepEqual(policy.driftFromFallback, ["Draft Orders"]);
});

test(`[${ZONE}] drift is advisory and never claims the policy is broken`, () => {
  // The constraint that keeps this check from outliving its usefulness. If
  // Draft Orders are deliberately dropped from the policy one day, that is a
  // decision — drift records it, and nothing about the policy reads as faulty.
  const deliberate = channelPolicy(["online store", "fastrr checkout"]);
  assert.deepEqual(deliberate.driftFromFallback, ["Draft Orders"], "noted");
  assert.equal(deliberate.unavailable, false, "but not a failure");
  assert.equal(deliberate.empty, false, "and not an empty policy");
  // Only `unavailable` and `empty` describe something wrong. Drift must not be
  // usable as a reason to withhold figures, so it is asserted here that the
  // policy still allows exactly what the table said.
  assert.deepEqual(deliberate.allowed, ["online store", "fastrr checkout"]);

  // And a policy that ADDS a channel the code never knew about is not drift
  // at all: the table is the source of truth.
  const added = channelPolicy(["online store", "fastrr checkout", "draft orders", "some new channel"]);
  assert.deepEqual(added.driftFromFallback, []);
  assert.ok(added.allowed.includes("some new channel"), "a future addition needs no code change");
});

test(`[${ZONE}] a complete policy reports nothing missing`, () => {
  const policy = channelPolicy(["online store", "fastrr checkout", "draft orders"]);
  assert.deepEqual(policy.driftFromFallback, []);
  assert.equal(policy.unavailable, false);
  assert.equal(policy.empty, false);
  for (const channel of ["online store", "fastrr checkout", "draft orders"]) {
    assert.ok(policy.allowed.includes(channel), channel);
  }
});

test(`[${ZONE}] an empty list no longer silently becomes the fallback`, () => {
  // The regression that would reintroduce the whole defect.
  assert.deepEqual(allowedChannelNames([]), [], "an empty policy allows nothing");
  assert.ok(allowedChannelNames(null).length > 0, "a failure still has something to work from");
  assert.deepEqual(includedChannels([]), [], "and the screen does not claim three channels");
});

test(`[${ZONE}] "web" is not in the allowlist by any path`, () => {
  // It was in the constants as a weak alias that the read path flattened into
  // a strong one, and seeded into sales_channels as included = true.
  assert.ok(!allowedChannelNames(null).includes("web"), "not via the fallback");
  assert.ok(!channelPolicy(null).allowed.includes("web"), "not via the policy");
});

// ---------------------------------------------------------------------------
// The legacy bypass must be unreachable by accident
//
// `channel = ''` marks a row written before the channel column existed, and
// every _counted view counts such rows UNCONDITIONALLY so that pre-channel
// history keeps reporting. That makes the empty string the single most
// dangerous value a channel label can take: anything that lands there is
// counted as revenue by the one branch meant to protect old data.
// ---------------------------------------------------------------------------

test(`[${ZONE}] a channel name that normalises to nothing cannot become channel = ''`, () => {
  // "---" survives trim() and a truthiness test, which is all the old code
  // required, and then normalises to "". It would have been stored as
  // channel = '' and counted.
  for (const name of ["---", "...", "   -   ", "***", "/"]) {
    const verdict = classifyOrderChannel({ channelName: name });
    assert.equal(verdict.included, false, name);
    assert.notEqual(
      normaliseChannel(verdict.label), "",
      `${JSON.stringify(name)} produced a label that normalises to the legacy marker`,
    );
  }
});

test(`[${ZONE}] an unusable channel name is told apart from no channel at all`, () => {
  // Different faults deserve different names: one means Shopify sent something
  // meaningless, the other that it sent nothing. Conflating them hides which.
  assert.equal(classifyOrderChannel({ channelName: "---" }).label, "(unnamed channel)");
  assert.equal(classifyOrderChannel({}).label, "(none reported)");
  assert.equal(classifyOrderChannel({ sourceName: "---" }).label, "(unnamed channel)");
});

test(`[${ZONE}] an unusable name does not shadow a usable one on the same order`, () => {
  // channelName is garbage but appName is real: the real one must win rather
  // than the order being written off as unnamed.
  const verdict = classifyOrderChannel({ channelName: "---", appName: "fastrr checkout" });
  assert.equal(verdict.included, true);
  assert.equal(verdict.label, "fastrr checkout");
});

test(`[${ZONE}] no verdict any input can produce normalises to the legacy marker`, () => {
  const inputs = [
    {}, { channelName: "" }, { channelName: "   " }, { channelName: "-" },
    { sourceName: "" }, { sourceName: "-" }, { handle: "~" }, { appName: "!!" },
    { channelName: "-", sourceName: "-", handle: "-", appName: "-" },
    { channelName: "Online Store" }, { channelName: "airth admin dashboard" },
  ];
  for (const fields of inputs) {
    const verdict = classifyOrderChannel(fields);
    assert.notEqual(
      normaliseChannel(verdict.label), "",
      `${JSON.stringify(fields)} -> ${JSON.stringify(verdict.label)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// The label is a caption, not an authorisation
//
// Seven Shopify channel values stand for three approved business channels.
// Before this, the only thing tying an enabled row to one of the three was the
// `label` column — which is editable from the dashboard, so anybody who
// renamed a row could admit a new channel to official revenue by typing.
// ---------------------------------------------------------------------------

test(`[${ZONE}] every Shopify identity maps to exactly one approved channel`, () => {
  const expected: Record<string, string> = {
    "fastrr checkout": "Fastrr Checkout",
    "fastrr": "Fastrr Checkout",
    "fastrr by shiprocket": "Fastrr Checkout",
    "shiprocket checkout": "Fastrr Checkout",
    "airth fastrr checkout": "Fastrr Checkout",
    "online store": "Online Store",
    "shopify online store": "Online Store",
    "draft orders": "Draft Orders",
  };
  for (const [value, canonical] of Object.entries(expected)) {
    assert.equal(canonicalChannel(value), canonical, value);
  }
  assert.equal(CANONICAL_CHANNELS.size, Object.keys(expected).length, "and nothing else is mapped");

  // Every target must be one of the three. A typo here would invent a fourth
  // approved channel without anybody deciding to.
  for (const canonical of CANONICAL_CHANNELS.values()) {
    assert.ok(
      (APPROVED_CHANNELS as readonly string[]).includes(canonical),
      `${canonical} is not an approved channel`,
    );
  }
});

test(`[${ZONE}] anything unmapped is excluded, including the ones excluded on purpose`, () => {
  for (const value of [
    "web", "airth admin dashboard", "shiprocket smart cart", "shiprocket smart address",
    "ordersplit pro", "shopify pos", "some new marketplace", "", "---", null, undefined,
  ]) {
    assert.equal(canonicalChannel(value), null, JSON.stringify(value));
  }
  // The deliberate exclusions carry a reason, so "decided against" survives as
  // something other than "nobody looked".
  for (const value of ["web", "airth admin dashboard", "shiprocket smart cart"]) {
    assert.ok(EXCLUDED_CHANNELS.get(value), `${value} must say why it is excluded`);
  }
  // And the two maps must never overlap.
  for (const value of EXCLUDED_CHANNELS.keys()) {
    assert.ok(!CANONICAL_CHANNELS.has(value), `${value} is both mapped and excluded`);
  }
});

test(`[${ZONE}] a renamed label cannot authorise a channel`, () => {
  // The attack this closes: a row labelled "Online Store" whose channel value
  // is something else entirely. The label is ignored; the mapping decides.
  assert.equal(canonicalChannel("evil marketplace"), null);
  const policy = channelPolicy(["online store", "evil marketplace"]);
  assert.deepEqual(policy.canonical, ["Online Store"], "only the mapped value yields a channel");
  assert.deepEqual(
    policy.admittedWithoutMapping, ["evil marketplace"],
    "and the unmapped one is reported, not quietly counted as Online Store",
  );
});

test(`[${ZONE}] the real policy admits nothing without a mapping`, () => {
  // The seven live values, as production holds them.
  const policy = channelPolicy([
    "fastrr checkout", "fastrr", "fastrr by shiprocket", "shiprocket checkout", "airth fastrr checkout",
    "online store", "shopify online store", "draft orders",
  ]);
  assert.deepEqual(policy.admittedWithoutMapping, [], "every admitted value is authorised");
  assert.deepEqual(
    [...policy.canonical].sort(), [...APPROVED_CHANNELS].sort(),
    "and together they are exactly the three approved channels",
  );
});

test(`[${ZONE}] the seed's canonical column matches the code's mapping`, async () => {
  // Two places state the mapping — the table a person edits and the map the
  // code reads — so they have to be compared, or a database that has taken the
  // migration and one that has not would authorise different channels.
  const schema = await readFile(new URL("../lib/db/schema.sql", import.meta.url), "utf8");
  const rows = [...schema.matchAll(
    /^\s*\('([^']+)',\s*'[^']*',\s*(true|false),\s*(NULL|'[^']*'),/gm,
  )];
  assert.ok(rows.length >= 11, `expected the seeded rows, found ${rows.length}`);

  for (const [, channel, included, canonical] of rows) {
    const seeded = canonical === "NULL" ? null : canonical.slice(1, -1);
    assert.equal(
      seeded, canonicalChannel(channel),
      `${channel}: the seed says ${seeded}, the code says ${canonicalChannel(channel)}`,
    );
    // And an included row must have a canonical, or it would admit orders with
    // no authorised home once the column becomes authoritative.
    if (included === "true") {
      assert.ok(seeded, `${channel} is enabled but has no canonical channel`);
    }
  }
});

test(`[${ZONE}] the database refuses a canonical value nobody approved`, async (t) => {
  // The constraint, not just the convention.
  let PGlite: typeof import("@electric-sql/pglite").PGlite;
  try {
    ({ PGlite } = await import("@electric-sql/pglite"));
  } catch {
    return t.skip("@electric-sql/pglite is not installed");
  }
  const schema = (await readFile(new URL("../lib/db/schema.sql", import.meta.url), "utf8"))
    .split(/;\s*$/m).map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));
  const db = await new PGlite();
  for (const statement of schema) await db.exec(statement);

  await assert.rejects(
    () => db.exec(`INSERT INTO sales_channels (channel, label, included, canonical)
                   VALUES ('rogue', 'Online Store', true, 'Marketplace')`),
    /sales_channels_canonical_approved|violates check constraint/i,
    "a canonical outside the approved three must be refused by the database",
  );
  // And the three approved names are accepted.
  for (const canonical of APPROVED_CHANNELS) {
    await db.exec(`INSERT INTO sales_channels (channel, label, included, canonical)
                   VALUES ('probe ${canonical}', 'x', true, '${canonical}')`);
  }
});

test(`[${ZONE}] the policy's signals are reported, not computed and discarded`, () => {
  /*
   * `channelPolicy` detects three things the sync's totals depend on, and for
   * a while it detected them for nobody: the sync called
   * `allowedChannelNames`, which returns the list and drops the signals. A
   * channel admitting revenue with no approved channel to belong to was found
   * on every single sync and reported precisely nowhere.
   *
   * The one that matters is `admittedWithoutMapping`. A channel lands there by
   * being enabled in sales_channels while CANONICAL_CHANNELS says nothing
   * about it — which is the hole that trusting the editable `label` would
   * leave wide open, because renaming a row's label to "Online Store" would
   * make it look authorised. The label is prose; the mapping is the authority.
   */
  const commerce = readFileSync(new URL("../lib/sync/commerce.ts", import.meta.url), "utf8");
  const classify = commerce.slice(commerce.indexOf("const policy = channelPolicy("));

  assert.match(classify, /const policy = channelPolicy\(/,
    "the sync must take the policy, not just its list");
  assert.match(classify, /policy\.admittedWithoutMapping\.length/,
    "and act on the unmapped-channel signal");
  assert.match(classify, /an editable label is not authorisation/,
    "with the reason on screen, where the person reading the warning is");
  assert.match(classify, /policy\.unavailable/, "a policy it could not read must be declared");
  assert.match(classify, /policy\.empty/, "and so must one that counts nothing");
  assert.match(classify, /A zero here is the configuration, not a measurement/,
    "because a confident ₹0 is worse than no number");

  // Each signal must reach `warnings`, which is what the Maintenance screen
  // and the cron response actually print. Computing it into a local variable
  // would be the same bug in a new place.
  const warned = classify.slice(0, classify.indexOf("const offlineOrders"));
  assert.equal((warned.match(/warnings\.push\(/g) ?? []).length, 3,
    "all three signals must be pushed as warnings");
});

// ---------------------------------------------------------------------------
// The Fastrr rename of November 2026.
//
// Around 14 November 2026 Shopify began returning the Fastrr checkout as
// "AIRTH Fastrr Checkout" — on new orders and, retroactively, on old ones. The
// value was not in the map, so every order through the storefront's checkout
// was stored and not counted: the dashboard showed 2 orders for a week in
// which Shopify held about 213. The business owner confirmed on 27 November
// 2026 that it is the same channel. These tests pin the alias and, just as
// much, pin that nothing else moved with it.
// ---------------------------------------------------------------------------

test(`[${ZONE}] the renamed Fastrr channel counts as Fastrr Checkout, and nothing else moved`, () => {
  // As Shopify returns it, and as the sync stores it.
  assert.equal(normaliseChannel("AIRTH Fastrr Checkout"), "airth fastrr checkout");
  assert.equal(canonicalChannel("AIRTH Fastrr Checkout"), "Fastrr Checkout");

  const renamed = classifyOrderChannel({
    channelName: "AIRTH Fastrr Checkout", handle: "airth-fastrr-checkout",
    appName: "AIRTH Fastrr Checkout", sourceName: "web",
  });
  assert.equal(renamed.included, true, "an order through the renamed checkout counts");
  assert.equal(renamed.label, "AIRTH Fastrr Checkout", "under the name Shopify gave it");
  assert.equal(renamed.viaSourceName, false, "on the strength of the channel, not sourceName");

  // History stored under the old spelling keeps counting; nothing is re-labelled.
  assert.equal(classifyOrderChannel({ channelName: "Fastrr Checkout" }).included, true);
  assert.equal(canonicalChannel("fastrr checkout"), "Fastrr Checkout");

  // The exclusions are exactly as they were.
  for (const name of ["web", "AIRTH Admin Dashboard", "Shiprocket Smart Cart", "Shiprocket Smart Address", "Shopify POS"]) {
    assert.equal(classifyOrderChannel({ channelName: name }).included, false, `${name} stays excluded`);
  }
  assert.equal(canonicalChannel("airth admin dashboard"), null, "the admin tool maps to no approved channel");

  // Production's rows plus the new one: nothing admitted without a mapping,
  // and still exactly the three approved channels.
  const policy = channelPolicy([
    "fastrr checkout", "fastrr", "fastrr by shiprocket", "shiprocket checkout", "airth fastrr checkout",
    "online store", "shopify online store", "draft orders",
  ]);
  assert.ok(policy.allowed.includes("airth fastrr checkout"));
  assert.deepEqual(policy.admittedWithoutMapping, []);
  assert.deepEqual([...policy.canonical].sort(), [...APPROVED_CHANNELS].sort());
  assert.equal(APPROVED_CHANNELS.length, 3, "the approved set did not grow");
});

test(`[${ZONE}] rows stored under the renamed channel count once, beside the old spelling`, async (t) => {
  let PGlite: typeof import("@electric-sql/pglite").PGlite;
  try {
    ({ PGlite } = await import("@electric-sql/pglite"));
  } catch {
    return t.skip("@electric-sql/pglite is not installed");
  }
  const schema = (await readFile(new URL("../lib/db/schema.sql", import.meta.url), "utf8"))
    .split(/;\s*$/m).map((x) => x.trim())
    .filter((x) => x.length > 0 && !x.split("\n").every((l) => l.trim().startsWith("--")));
  const db = await new PGlite();
  for (const statement of schema) await db.exec(statement);

  // 13 November was written before the rename, 15 November after — the two
  // days as production holds them, figures included.
  await db.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, cancelled, cancelled_revenue, returned, returned_revenue) VALUES
      ('2026-11-13', 'shopify', 'fastrr checkout',        89, 404345.55, 0, 0, 0, 0),
      ('2026-11-13', 'shopify', 'online store',            5,  14326.10, 0, 0, 0, 0),
      ('2026-11-13', 'shopify', 'airth admin dashboard',  16, 295853.00, 0, 0, 0, 0),
      ('2026-11-15', 'shopify', 'airth fastrr checkout',  69, 272944.95, 0, 0, 0, 0),
      ('2026-11-15', 'shopify', 'online store',            3,   7937.20, 0, 0, 0, 0),
      ('2026-11-15', 'shopify', 'airth admin dashboard',   2, 358153.29, 0, 0, 0, 0)
  `);
  const counted = await db.query<{ date: string; orders: number; revenue: number }>(`
    SELECT to_char(date, 'YYYY-MM-DD') AS date,
           COALESCE(SUM(orders)  FILTER (WHERE counted), 0)::int   AS orders,
           COALESCE(SUM(revenue) FILTER (WHERE counted), 0)::float AS revenue
    FROM commerce_daily_counted GROUP BY date ORDER BY date
  `);
  assert.deepEqual(counted.rows, [
    { date: "2026-11-13", orders: 94, revenue: 418671.65 },
    { date: "2026-11-15", orders: 72, revenue: 280882.15 },
  ], "both spellings count; the admin tool does not");

  // What the dashboard reads: the same figures, each row once.
  const rollup = await db.query<{ date: string; orders: number; revenue: number; revenue_source: string }>(`
    SELECT to_char(date, 'YYYY-MM-DD') AS date, orders::int AS orders, revenue::float AS revenue, revenue_source
    FROM daily_rollup ORDER BY date
  `);
  assert.deepEqual(rollup.rows, [
    { date: "2026-11-13", orders: 94, revenue: 418671.65, revenue_source: "shopify" },
    { date: "2026-11-15", orders: 72, revenue: 280882.15, revenue_source: "shopify" },
  ]);

  // Before the alias, 15 November read as 3 orders: the figure the dashboard
  // showed. Measured by disabling the row, so the test proves the alias is
  // what changed it.
  await db.exec(`UPDATE sales_channels SET included = false WHERE channel = 'airth fastrr checkout'`);
  const before = await db.query<{ orders: number }>(`SELECT orders::int AS orders FROM daily_rollup WHERE date = '2026-11-15'`);
  assert.equal(before.rows[0].orders, 3, "without the alias the day collapses to the storefront's three orders");
});
