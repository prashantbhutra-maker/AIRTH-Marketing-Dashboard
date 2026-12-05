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
  // Every helper that writes one of these tables, not just upsert(): geo_daily
  // moved to replaceSharedRange and order_geo_daily to replaceRange, and the
  // invariant is about the write, not about which helper performs it. Matching
  // only upsert() meant this assertion stopped seeing a table the moment that
  // table was made atomic.
  // And GA4's half of the shared tables, which since 28 Nov 2026 is built as
  // statements for one transaction (ga4HalfStatements) rather than sent by a helper.
  const upserts = [
    ...source.matchAll(
      /(?:upsert|replaceRange|replaceSharedRange)\(sql, \{\s*table: "(\w+)",[^[\]]*?columns: \[([\s\S]*?)\],\s*conflict: \[([\s\S]*?)\],/g,
    ),
    ...source.matchAll(
      /ga4HalfStatements\("(\w+)", startDate, endDate, \{\s*columns: \[([\s\S]*?)\],\s*conflict: \[([\s\S]*?)\],/g,
    ),
    ...source.matchAll(
      /insertStatements\(\{\s*table: "(\w+)",\s*columns: \[([\s\S]*?)\],\s*conflict: \[([\s\S]*?)\],/g,
    ),
  ];

  assert.ok(upserts.length >= 6, `expected to find the upserts, found ${upserts.length}`);
  for (const [, table, columns, conflict] of upserts) {
    if (!ORDER_TABLES.includes(table)) continue;
    assert.match(columns, /"channel"/, `${table} write omits the channel column`);
    assert.match(conflict, /"channel"/, `${table} write omits the channel from its conflict target`);
  }
});

test(`[${ZONE}] the rollup filters with FILTER, not with WHERE`, () => {
  const rollup = /CREATE VIEW daily_rollup AS[\s\S]*?;\n/.exec(schema);
  assert.ok(rollup, "daily_rollup is not defined");
  const view = rollup[0];

  // The commerce aggregate must come from the channel-aware view. Its only
  // legitimate use of the raw table is the list of dates, which is correct:
  // a day whose every order was excluded should still appear, carrying zero.
  const spine = /SELECT date FROM commerce_daily\n/.test(view);
  assert.ok(spine, "the date spine should still read commerce_daily directly");
  const direct = [...view.matchAll(/FROM commerce_daily\b(?!_counted)/g)];
  assert.equal(
    direct.length, 1,
    "the only read of commerce_daily in this view should be the date spine",
  );
  assert.match(view, /FROM commerce_daily_counted/, "the totals must use the counted view");

  // Every summed figure is channel-filtered. One that is not would count
  // showroom sales into a figure the rest of the dashboard excludes.
  const sums = [...view.matchAll(/SUM\((\w+)\)\s+FILTER \(WHERE ([^)]+)\)/g)];
  assert.ok(sums.length >= 20, `expected the view's sums to be found, got ${sums.length}`);
  for (const [, column, condition] of sums) {
    if (/platform = /.test(condition)) continue;   // ad spend has no channel
    assert.match(
      condition, /\bcounted\b/,
      `SUM(${column}) FILTER (WHERE ${condition}) is not filtered on the channel`,
    );
  }

  // Provenance is "did this source report at all", counted without the channel
  // filter. Were it tied to a non-zero total, a day whose every order came
  // from an excluded channel would fall through to Shiprocket — which counts
  // offline sales, because Shiprocket cannot see a channel. A pure showroom
  // day would report the showroom's takings as online revenue.
  for (const source of ["shiprocket", "shopify"]) {
    assert.match(
      view,
      new RegExp(`COUNT\\(\\*\\) FILTER \\(WHERE source = '${source}'\\)\\s*> 0 AS has_${source}`),
      `daily_rollup does not test whether ${source} reported at all`,
    );
  }
  assert.match(
    view,
    /CASE WHEN c\.has_shopify\s+THEN 'shopify'\s+WHEN c\.has_shiprocket THEN 'shiprocket'/,
    "revenue_source must be decided by which source reported, not by which total is larger",
  );
});

test(`[${ZONE}] the rollup reads each table once`, () => {
  // It used to scan platform_daily twice, once per platform, for figures that
  // sit side by side on the same row — and commerce_daily_counted twice, once
  // per source. Materialising the view would have hidden that and frozen the
  // channel filter with it; making the joins cheap leaves it live.
  const rollup = /CREATE VIEW daily_rollup AS[\s\S]*?;\n/.exec(schema);
  assert.ok(rollup);
  const joins = [...rollup[0].matchAll(/FROM (\w+)\n?\s+(?:WHERE|GROUP BY)/g)].map((m) => m[1]);
  const counts = new Map<string, number>();
  for (const table of joins) counts.set(table, (counts.get(table) ?? 0) + 1);
  for (const [table, times] of counts) {
    assert.equal(times, 1, `${table} is read ${times} times in one view`);
  }
});

test(`[${ZONE}] the channel editor stores a normalised channel`, () => {
  // The silent failure of the whole feature. The stored orders carry the
  // normalised channel and the allowlist is matched against it by equality, so
  // a row saved as "Fastrr Checkout" would match nothing — the switch would
  // appear to be on and nothing would start counting. No error, no clue.
  const route = read("app/api/admin/sales-channels/route.ts");
  assert.match(
    route,
    /const channel = normaliseChannel\(body\.channel\)/,
    "the editor must normalise the channel before storing it",
  );
  assert.match(
    route,
    /INSERT INTO sales_channels[\s\S]*?VALUES \(\$\{channel\}/,
    "the normalised value must be the one written",
  );

  // And the listing has to be able to see a channel that does not count,
  // which is only possible because excluded orders are stored rather than
  // dropped at ingest.
  assert.match(
    route,
    /FROM commerce_daily\b[\s\S]*?channel <> ''/,
    "the listing must find channels from the stored orders, including excluded ones",
  );
});

test(`[${ZONE}] the new screen is reachable`, () => {
  // Two finished screens once shipped with no way to reach them: the title map
  // and the data map are Record<Section, …> and so were checked, while the nav
  // was a plain array that silently kept its old entries. The sidebar now has
  // a compile-time guard, and this covers the rest of the wiring.
  assert.match(read("lib/dashboard/types.ts"), /"salesChannels"/, "Section is missing the screen");
  assert.match(read("app/components/sidebar.tsx"), /\["salesChannels",/, "the nav is missing it");
  assert.match(read("app/dashboard-client.tsx"), /section === "salesChannels"/, "nothing renders it");
});

test(`[${ZONE}] the placement probe reads a region and never a credential`, async () => {
  // It parses a connection string, which is the one place in this codebase
  // where a mistake would put a password on a screen. The region label is the
  // only thing it may ever return.
  const { databaseRegion } = await import("../lib/db/placement.ts");

  assert.equal(
    databaseRegion("postgresql://user:hunter2@ep-cool-name-a1b2c3d4.us-east-2.aws.neon.tech/db?sslmode=require"),
    "us-east-2",
  );
  assert.equal(
    databaseRegion("postgresql://u:p@ep-x-pooler.ap-southeast-1.aws.neon.tech/db"),
    "ap-southeast-1",
  );
  // A host with no region label must give nothing rather than guess a word
  // out of the hostname.
  assert.equal(databaseRegion("postgresql://u:p@localhost:5432/db"), null);
  assert.equal(databaseRegion("not a url"), null);
  assert.equal(databaseRegion(null), null);

  // The thing that must never happen.
  for (const secret of ["hunter2", "user", "sslmode"]) {
    assert.ok(
      !String(databaseRegion("postgresql://user:hunter2@ep-x.us-east-2.aws.neon.tech/db?sslmode=require"))
        .includes(secret),
      `the region must not carry ${secret}`,
    );
  }
});
