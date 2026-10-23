/**
 * The channel is stored and the filtering happens on read.
 *
 * None of this can be checked by the compiler. The rule lives half in SQL and
 * half in TypeScript, and the two halves agreeing is the whole correctness
 * argument: if a write forgets the channel column the row lands on the wrong
 * key, and if a read forgets the view it counts orders no screen should show.
 * Both failures produce a plausible number rather than an error, which is the
 * kind this project has already paid for several times over.
 *
 * So these tests read the source and assert the structure. The same approach
 * caught a `//` comment inside a GraphQL query that had silently broken the
 * Shopify fetch for three rounds of fixes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { allowedChannelNames, normaliseChannel } from "../lib/metrics/sales-channel.ts";

const ZONE = process.env.TZ ?? "Asia/Kolkata";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const schema = read("lib/db/schema.sql");

/** The four tables that carry orders, and so carry a channel. */
const ORDER_TABLES = ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily"];

test(`[${ZONE}] the seeded allowlist and the code's fallback are the same list`, () => {
  // The schema comment promises this, and a promise in a comment is worth
  // nothing on its own. If they drift, a database that has taken the migration
  // and one that has not would count different orders — and the second is what
  // every developer runs locally, so the disagreement would show up as "works
  // on production only".
  const seeded = [...schema.matchAll(/^\s*\('([^']+)',\s*'[^']*',\s*(true|false),/gm)]
    .filter((match) => match[2] === "true")
    .map((match) => normaliseChannel(match[1]));

  assert.ok(seeded.length >= 5, `expected the seed to be found, got ${seeded.length}`);
  assert.deepEqual(
    [...seeded].sort(),
    [...allowedChannelNames()].sort(),
    "lib/db/schema.sql and lib/metrics/sales-channel.ts disagree about which channels count",
  );
});

test(`[${ZONE}] every channel in the seed is already normalised`, () => {
  // The stored channel is compared to this table by equality, so a seeded row
  // that is not in normal form can never match anything. It would not error:
  // the channel would simply stop counting.
  for (const [, channel] of schema.matchAll(/^\s*\('([^']+)',\s*'[^']*',\s*(?:true|false),/gm)) {
    assert.equal(channel, normaliseChannel(channel), `${channel} is not in normal form`);
  }
});

test(`[${ZONE}] the channel is part of the key on every table that carries orders`, () => {
  for (const table of ORDER_TABLES) {
    // The last such statement, not the first: order_geo_daily's key was already
    // widened once to add the source, that statement is still in the file, and
    // the schema is applied top to bottom — so the final one is the one in
    // force. Asserting on the first would have passed while production had a
    // key the writes no longer matched.
    const pattern = new RegExp(
      `ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey\\s+PRIMARY KEY \\(([^)]+)\\)`,
      "g",
    );
    const matches = [...schema.matchAll(pattern)];
    assert.ok(matches.length, `${table} has no widened primary key`);
    const match = matches[matches.length - 1];
    assert.ok(
      match[1].split(",").map((part) => part.trim()).includes("channel"),
      `${table}'s key is (${match[1]}) — without the channel, one day cannot hold a row per channel`,
    );
    assert.match(
      schema,
      new RegExp(`ALTER TABLE ${table}\\s+ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT ''`),
      `${table} is missing the channel column`,
    );
  }
});

test(`[${ZONE}] each view counts an empty channel and defers to sales_channels`, () => {
  for (const table of ORDER_TABLES) {
    // Dropped before it is created, so a column added to the table later does
    // not fail the migration on a view column-order change.
    assert.match(
      schema,
      new RegExp(`DROP VIEW IF EXISTS ${table}_counted;`),
      `${table}_counted must be dropped before it is recreated`,
    );
    const pattern = new RegExp(
      `CREATE VIEW ${table}_counted AS\\s+SELECT (\\w)\\.\\*, \\(\\1\\.channel = '' OR s\\.channel IS NOT NULL\\) AS counted`,
    );
    assert.match(schema, pattern, `${table}_counted does not apply the agreed predicate`);
    // `AND s.included` on the join rather than a WHERE clause: a WHERE would
    // turn the LEFT JOIN back into an inner one and drop every excluded row,
    // so `counted` would never be false and the filter would do nothing.
    assert.match(
      schema,
      new RegExp(`FROM ${table} \\w+\\s+LEFT JOIN sales_channels s ON s\\.channel = \\w+\\.channel AND s\\.included;`),
      `${table}_counted must keep the inclusion test on the join`,
    );
  }
});

test(`[${ZONE}] no read reaches a table that carries orders directly`, () => {
  // The point of the views. A query against the raw table counts every
  // channel, which is how the Overview and Order Geography came to disagree
  // by ₹10.25 lakh on a single day.
  for (const path of ["lib/sources/postgres.ts", "lib/insights/external-signals.ts"]) {
    const source = read(path);
    for (const table of ORDER_TABLES) {
      const direct = new RegExp(`(?:FROM|JOIN)\\s+${table}\\b(?!_counted)`, "g");
      const hits = [...source.matchAll(direct)];
      assert.equal(
        hits.length, 0,
        `${path} reads ${table} directly — use ${table}_counted so the channel filter applies`,
      );
    }
  }
});

test(`[${ZONE}] every write names the channel in both its columns and its key`, () => {
  // An upsert whose conflict target omits the channel would collapse all of a
  // day's channels onto one row and then overwrite it once per channel, so the
  // day would end up reporting whichever channel happened to be written last.
  const source = read("lib/sync/commerce.ts") + read("lib/sync/analytics.ts");
  const upserts = [...source.matchAll(
    /upsert\(sql, \{\s*table: "(\w+)",\s*columns: \[([\s\S]*?)\],\s*conflict: \[([\s\S]*?)\],/g,
  )];

  assert.ok(upserts.length >= 6, `expected to find the upserts, found ${upserts.length}`);
  for (const [, table, columns, conflict] of upserts) {
    if (!ORDER_TABLES.includes(table)) continue;
    assert.match(columns, /"channel"/, `${table} write omits the channel column`);
    assert.match(conflict, /"channel"/, `${table} write omits the channel from its conflict target`);
  }
});

test(`[${ZONE}] the rollup filters with FILTER, not with WHERE`, () => {
  // A WHERE clause would drop a day whose every order came from an excluded
  // channel, and the COALESCE chain would then fall through to Shiprocket's
  // figure — which counts offline sales, because Shiprocket cannot see a
  // channel. A pure showroom day would report the showroom's revenue as
  // online, which is the exact bug this whole change exists to prevent.
  const rollup = /CREATE VIEW daily_rollup AS[\s\S]*?;/.exec(schema);
  assert.ok(rollup, "daily_rollup is not defined");
  // Both aggregates, named individually. The view also reads commerce_daily
  // directly to build its list of dates, and that is correct: a day whose every
  // order came from an excluded channel should still appear, carrying zero,
  // rather than drop out of the series altogether.
  for (const source of ["shiprocket", "shopify"]) {
    assert.match(
      rollup[0],
      new RegExp(`FROM commerce_daily_counted WHERE source = '${source}' GROUP BY date`),
      `daily_rollup's ${source} total does not go through commerce_daily_counted`,
    );
  }
  const filters = [...rollup[0].matchAll(/FILTER \(WHERE counted\)/g)];
  assert.ok(
    filters.length >= 12,
    `expected every summed column of both sources to be filtered, found ${filters.length}`,
  );
});

test(`[${ZONE}] every range-reloading sync clears before it writes`, () => {
  // An upsert cannot express a deletion, so a table reloaded for a range must
  // be cleared first or a row that no longer qualifies survives with nothing to
  // overwrite it. The analytics sync had three upserts and no clears at all: a
  // city that dropped below GA4's reporting threshold kept the session count it
  // had the last time it was above it, permanently.
  const analytics = read("lib/sync/analytics.ts");
  for (const table of ["geo_daily", "traffic_daily"]) {
    assert.match(
      analytics,
      new RegExp(`clearSharedColumns\\(sql, "${table}", startDate, endDate, \\["sessions"\\]\\)`),
      `the analytics sync writes ${table} without retiring its own sessions first`,
    );
  }

  // And the clears must be guarded on the fetch, not on the row count. A range
  // that legitimately returns nothing would otherwise skip its clear and keep
  // whatever it held before — which is exactly the day the clear exists for.
  const commerce = read("lib/sync/commerce.ts");
  for (const clear of [...commerce.matchAll(/await clear(?:Range|CommerceRows)\(/g)]) {
    const before = commerce.slice(0, clear.index);
    const guard = before.slice(before.lastIndexOf("if ("));
    assert.ok(
      /status === "fulfilled"/.test(guard),
      "a commerce clear is not guarded on the fetch having succeeded",
    );
  }
});
