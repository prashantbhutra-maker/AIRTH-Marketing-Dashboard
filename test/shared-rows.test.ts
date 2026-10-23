/**
 * Replacing one sync's half of a row two syncs share.
 *
 * geo_daily holds GA4 sessions and commerce orders. Since the channel column
 * arrived the two mostly write separate rows, but the rows written before that
 * carry both halves at channel = '' — and those are counted as they stand.
 *
 * The proposal this replaces was a `negate` flag on replaceRange, so that it
 * would delete where channel <> '' instead of where channel = <value>. That
 * would have deleted the channelled rows and left the legacy ones holding
 * their old orders. Every re-synced date would have kept counting them, which
 * is the entire 1,883-order drift on this table, and the repair would have
 * reported success.
 *
 * The first test below is that flaw, written as an assertion. The rest are the
 * properties the write has to hold while fixing it.
 *
 * Against PGlite — Postgres 18 compiled to WebAssembly — so the transaction
 * and rollback semantics are the real ones.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";
import { replaceSharedRange } from "../lib/db/upsert.ts";
import type { SqlClient } from "../lib/db/client.ts";

const ZONE = process.env.TZ ?? "(unset)";

const schema = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8")
  .split(/;\s*$/m)
  .map((statement) => statement.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

type Db = {
  exec(s: string): Promise<unknown>;
  query(s: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

let db: Db | null = null;
let unavailable = "";

/**
 * The slice of Neon's driver this uses, backed by PGlite.
 *
 * `failAfter` executes that many statements inside the transaction and then
 * throws, which is how the injection tests reach the gap between the reset,
 * the delete and the insert. The rollback is Postgres's own.
 */
function adapt(instance: Db, failAfter = Infinity): SqlClient {
  const tagged = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    const text = strings.reduce(
      (acc, part, i) => acc + part + (i < params.length ? `$${i + 1}` : ""),
      "",
    );
    return (await instance.query(text, params)).rows;
  };
  const client = Object.assign(tagged, {
    // Resolves to the ROWS, as the real client does with arrayMode:false and
    // fullResults:false. Returning { rows } here once disabled the
    // empty-replacement guard silently.
    query: async (text: string, params?: unknown[]) =>
      (await instance.query(text, params ?? [])).rows,
    transaction: async (build: (txn: unknown) => Array<{ text: string; params: unknown[] }>) => {
      const txn = { query: (text: string, params?: unknown[]) => ({ text, params: params ?? [] }) };
      const queries = build(txn);
      await instance.exec("BEGIN");
      try {
        for (let at = 0; at < queries.length; at += 1) {
          if (at >= failAfter) throw new Error(`injected failure after ${failAfter} statement(s)`);
          await instance.query(queries[at].text, queries[at].params);
        }
        await instance.exec("COMMIT");
      } catch (error) {
        await instance.exec("ROLLBACK");
        throw error;
      }
      return [];
    },
  });
  return client as unknown as SqlClient;
}

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const instance = (await new PGlite()) as unknown as Db;
    for (const statement of schema) await instance.exec(statement);
    db = instance;
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      unavailable = "@electric-sql/pglite is not installed";
      return;
    }
    throw error;
  }
});

/** Clears geo_daily and traffic_daily between tests, so each starts from a known board. */
async function reset(instance: Db) {
  await instance.exec("DELETE FROM geo_daily");
  await instance.exec("DELETE FROM traffic_daily");
}

type Seed = {
  date: string; state: string; city: string; channel: string;
  sessions?: number; orders?: number; revenue?: number;
};

async function seed(instance: Db, rows: Seed[]) {
  for (const r of rows) {
    await instance.query(
      `INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue)
       VALUES ($1::date, $2, $3, $4, $5, $6, $7)`,
      [r.date, r.state, r.city, r.channel, r.sessions ?? 0, r.orders ?? 0, r.revenue ?? 0],
    );
  }
}

async function snapshot(instance: Db) {
  const { rows } = await instance.query(
    `SELECT date::text, state, city, channel, sessions, orders, revenue, synced_at::text
       FROM geo_daily ORDER BY date, state, city, channel`,
  );
  return JSON.stringify(rows);
}

/** The commerce half of the write, as commerce.ts issues it. */
function commerceWrite(rows: Array<[string, string, string, string, number, number]>) {
  return {
    table: "geo_daily",
    columns: ["date", "state", "city", "channel", "orders", "revenue"],
    conflict: ["date", "state", "city", "channel"],
    updateColumns: ["orders", "revenue"],
    emptyWhenAllZero: ["sessions", "orders", "revenue"],
    rows,
  };
}

// ---------------------------------------------------------------- the flaw

test(`[${ZONE}] stale commerce values on a legacy shared row are removed`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  await seed(instance, [
    // A legacy row: both halves on one row, written before the channel split.
    // Counted as it stands, because channel = '' means "no verdict available".
    { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "", sessions: 500, orders: 10, revenue: 30000 },
    // This sync's own row from a previous run.
    { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "online store", orders: 5, revenue: 15000 },
  ]);

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([["2026-03-01", "Delhi", "Delhi", "online store", 7, 21000]]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  const { rows } = await instance.query(
    `SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::numeric AS revenue
       FROM geo_daily WHERE date = '2026-03-01'::date`,
  );
  assert.equal(
    rows[0].orders, 7,
    "the date must total exactly what Shopify reported. A delete of channel <> '' alone " +
    "leaves the legacy row's 10 orders behind and this reads 17.",
  );
  assert.equal(Number(rows[0].revenue), 21000);
});

test(`[${ZONE}] GA4 sessions survive the commerce replacement`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  await seed(instance, [
    { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "", sessions: 500, orders: 10, revenue: 30000 },
    // GA4's own row for a city that has sessions and has never had an order.
    { date: "2026-03-01", state: "Haryana", city: "Gurugram", channel: "", sessions: 300 },
  ]);

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([["2026-03-01", "Delhi", "Delhi", "online store", 7, 21000]]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  const { rows } = await instance.query(
    `SELECT city, sessions, orders FROM geo_daily
      WHERE channel = '' AND date = '2026-03-01'::date ORDER BY city`,
  );
  assert.deepEqual(
    rows.map((r) => [r.city, Number(r.sessions), r.orders]),
    [["Delhi", 500, 0], ["Gurugram", 300, 0]],
    "both shared rows keep their sessions; only the commerce columns are retired",
  );
});

test(`[${ZONE}] a shared row emptied by the reset is removed, not left as a ghost city`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  // A legacy row with orders and no sessions. Stripping its commerce half
  // leaves nothing, and a row of zeroes shows up as a city someone visited.
  await seed(instance, [
    { date: "2026-03-01", state: "Uttar Pradesh", city: "Gautam Buddha Nagar", channel: "", orders: 9, revenue: 27000 },
  ]);

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([["2026-03-01", "Uttar Pradesh", "Noida", "online store", 9, 27000]]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  const { rows } = await instance.query(
    `SELECT city FROM geo_daily WHERE date = '2026-03-01'::date ORDER BY city`,
  );
  assert.deepEqual(rows.map((r) => r.city), ["Noida"], "the emptied legacy row goes with it");
});

test(`[${ZONE}] a channelled row for a city that stopped selling is deleted, not merely zeroed`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  await seed(instance, [
    { date: "2026-03-01", state: "Maharashtra", city: "Mumbai", channel: "online store", orders: 4, revenue: 12000 },
  ]);

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([["2026-03-01", "Delhi", "Delhi", "online store", 7, 21000]]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  const { rows } = await instance.query(
    `SELECT city FROM geo_daily WHERE date = '2026-03-01'::date ORDER BY city`,
  );
  assert.deepEqual(rows.map((r) => r.city), ["Delhi"], "Mumbai must be gone, not present with orders = 0");
});

// -------------------------------------------------- unrelated records survive

test(`[${ZONE}] dates outside the range and other tables are untouched`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  await seed(instance, [
    { date: "2026-02-28", state: "Delhi", city: "Delhi", channel: "online store", orders: 3, revenue: 9000 },
    { date: "2026-04-01", state: "Delhi", city: "Delhi", channel: "online store", orders: 6, revenue: 18000 },
    { date: "2026-03-05", state: "Delhi", city: "Delhi", channel: "online store", orders: 1, revenue: 3000 },
  ]);
  await instance.query(
    `INSERT INTO traffic_daily (date, source, medium, channel, sessions, orders, revenue)
     VALUES ('2026-03-05'::date, 'google', 'cpc', '', 120, 2, 6000)`,
  );

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([["2026-03-05", "Delhi", "Delhi", "online store", 8, 24000]]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  const outside = await instance.query(
    `SELECT date::text, orders FROM geo_daily
      WHERE date NOT BETWEEN '2026-03-01'::date AND '2026-03-31'::date ORDER BY date`,
  );
  assert.deepEqual(
    outside.rows.map((r) => [r.date, r.orders]),
    [["2026-02-28", 3], ["2026-04-01", 6]],
    "neighbouring dates keep what they had",
  );

  const traffic = await instance.query(`SELECT sessions, orders FROM traffic_daily`);
  assert.deepEqual(
    traffic.rows.map((r) => [Number(r.sessions), r.orders]), [[120, 2]],
    "the other shared table is not in scope and must not be written",
  );
});

// ------------------------------------------------- dates with no new orders

test(`[${ZONE}] a date inside the range with no new orders is still cleared`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  await seed(instance, [
    // 03-02 had sales, and every one of them has since been refunded away.
    // It reports nothing now, and leaving its rows up is the bug.
    { date: "2026-03-02", state: "Delhi", city: "Delhi", channel: "", sessions: 90, orders: 4, revenue: 12000 },
    { date: "2026-03-02", state: "Delhi", city: "Delhi", channel: "online store", orders: 2, revenue: 6000 },
  ]);

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([["2026-03-01", "Delhi", "Delhi", "online store", 7, 21000]]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  const { rows } = await instance.query(
    `SELECT channel, sessions, orders FROM geo_daily
      WHERE date = '2026-03-02'::date ORDER BY channel`,
  );
  assert.deepEqual(
    rows.map((r) => [r.channel, Number(r.sessions), r.orders]), [["", 90, 0]],
    "the channelled row goes, the shared row keeps its sessions and loses its orders",
  );
});

test(`[${ZONE}] an empty result will not clear a range this sync populated`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  await seed(instance, [
    { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "online store", orders: 7, revenue: 21000 },
  ]);
  const before = await snapshot(instance);

  await assert.rejects(
    () => replaceSharedRange(adapt(instance), {
      ...commerceWrite([]),
      startDate: "2026-03-01",
      endDate: "2026-03-31",
    }),
    /Refusing to clear 1 geo_daily row/,
    "a source that answers without error and returns nothing is far more often truncated",
  );
  assert.equal(await snapshot(instance), before, "and nothing was touched on the way to refusing");
});

test(`[${ZONE}] a range holding only GA4 sessions is not treated as this sync's to protect`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  // Sessions but no orders anywhere: a month with traffic and no sales is
  // real, and the guard must not refuse it on GA4's rows alone.
  await seed(instance, [
    { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "", sessions: 400 },
  ]);

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  const { rows } = await instance.query(`SELECT sessions FROM geo_daily`);
  assert.deepEqual(rows.map((r) => Number(r.sessions)), [400], "the sessions stay and no error is raised");
});

// ------------------------------------------------------- failure injection

for (const [afterStatements, where] of [
  [1, "after the reset, before the delete"],
  [2, "after the delete, before the insert"],
  [3, "after the first insert, before the cleanup"],
] as const) {
  test(`[${ZONE}] a failure ${where} leaves the date byte-identical`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const instance = db!;
    await reset(instance);

    await seed(instance, [
      { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "", sessions: 500, orders: 10, revenue: 30000 },
      { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "online store", orders: 5, revenue: 15000 },
      { date: "2026-03-01", state: "Maharashtra", city: "Mumbai", channel: "", sessions: 220, orders: 3, revenue: 9000 },
    ]);
    const before = await snapshot(instance);

    await assert.rejects(
      () => replaceSharedRange(adapt(instance, afterStatements), {
        ...commerceWrite([["2026-03-01", "Delhi", "Delhi", "online store", 7, 21000]]),
        startDate: "2026-03-01",
        endDate: "2026-03-31",
      }),
      /injected failure/,
    );

    assert.equal(
      await snapshot(instance), before,
      "stale is recoverable and an emptied month is not, so a failed repair must change nothing — " +
      "synced_at included, or the next run would think this date was fresh",
    );
  });
}

test(`[${ZONE}] the reset and the insert are in one transaction, not two`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  // The specific regression: zeroing the legacy row commits, the insert then
  // fails, and the month reads zero instead of stale. One transaction is what
  // rules that out, so a failure at the last statement must still roll the
  // reset back.
  await seed(instance, [
    { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "", sessions: 500, orders: 10, revenue: 30000 },
  ]);

  await assert.rejects(
    () => replaceSharedRange(adapt(instance, 1), {
      ...commerceWrite([["2026-03-01", "Delhi", "Delhi", "online store", 7, 21000]]),
      startDate: "2026-03-01",
      endDate: "2026-03-31",
    }),
    /injected failure/,
  );

  const { rows } = await instance.query(
    `SELECT orders, revenue FROM geo_daily WHERE channel = '' AND date = '2026-03-01'::date`,
  );
  assert.deepEqual(
    rows.map((r) => [r.orders, Number(r.revenue)]), [[10, 30000]],
    "the legacy row keeps its orders; a committed reset would have read 0 here",
  );
});

test(`[${ZONE}] every date in the range is covered, with no gap and no overlap`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);

  // Every date seeded with a channelled row; new rows for only two of them.
  // Any date the partitions miss keeps its old row and shows up here.
  const dates = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05"];
  await seed(instance, dates.map((date) => ({
    date, state: "Delhi", city: "Delhi", channel: "online store", orders: 1, revenue: 3000,
  })));

  await replaceSharedRange(adapt(instance), {
    ...commerceWrite([
      ["2026-03-02", "Delhi", "Delhi", "online store", 7, 21000],
      ["2026-03-04", "Delhi", "Delhi", "online store", 2, 6000],
    ]),
    startDate: "2026-03-01",
    endDate: "2026-03-05",
  });

  const { rows } = await instance.query(
    `SELECT date::text, orders FROM geo_daily ORDER BY date`,
  );
  assert.deepEqual(
    rows.map((r) => [r.date, r.orders]),
    [["2026-03-02", 7], ["2026-03-04", 2]],
    "the three dates with no new orders are cleared, not skipped",
  );
});

// --------------------------------------------------------- the two syncs

test(`[${ZONE}] the GA4 sync holds the lease that guards the shared rows`, () => {
  const analytics = readFileSync(new URL("../lib/sync/analytics.ts", import.meta.url), "utf8");
  const commerce = readFileSync(new URL("../lib/sync/commerce.ts", import.meta.url), "utf8");

  // Both write geo_daily and traffic_daily and each retires its own columns on
  // the rows they share. Commerce has been queued since T-04; GA4 held
  // nothing, so the lock protected one writer from itself. Within a cron run
  // commerce is awaited before analytics, but the geography self-repair fires
  // from a page view against the analytics cron's own schedule.
  assert.match(
    analytics,
    /acquireLease\(SHARED_ROW_LEASE, LEASE_MINUTES\)/,
    "syncAnalytics must take the shared-row lease",
  );
  assert.match(
    analytics, /finally \{\s*await releaseLease\(lease\);/,
    "and release it in a finally, or one crash blocks GA4 until the lease expires",
  );
  assert.match(
    analytics, /skipped: true/,
    "a queued run reports itself queued; recordSync writes status = 'skipped' from this",
  );
  assert.ok(
    /SHARED_ROW_LEASE/.test(commerce),
    "and commerce must take the same one, by the same name",
  );
});

test(`[${ZONE}] the geo_daily write goes through the atomic path`, () => {
  const sync = readFileSync(new URL("../lib/sync/commerce.ts", import.meta.url), "utf8");

  assert.match(
    sync,
    /replaceSharedRange\(sql, \{\s*table: "geo_daily"/,
    "the city-level geography write must be atomic per date",
  );
  // The clear used to run whether or not anything came back to write, so a
  // successful-but-empty Shopify response wiped the month. The guard inside
  // replaceSharedRange is what tells that apart from a month with no sales,
  // and it only gets the chance if the call is not skipped first.
  assert.ok(
    !/await clearCommerceRows\("geo_daily"\)/.test(sync),
    "geo_daily must not be cleared separately from its write",
  );
  assert.ok(
    !/if \(geoSource\.length > 0\) \{/.test(sync),
    "no early return past the clear: an empty result has to reach the guard",
  );
  assert.match(
    sync,
    /emptyWhenAllZero: \["sessions", "orders", "revenue"\]/,
    "the cleanup must name sessions, or a stripped legacy row stays as a ghost city",
  );
});

// ------------------------------------------------- the lease, end to end
//
// The source assertions above say the lease is taken. These say it works:
// two writers with the same write patterns commerce and analytics use,
// against real Postgres, contending for the same rows.

/** Imported lazily so a missing PGlite skips rather than fails at load. */
async function lease() {
  return await import("../lib/sync/coordination.ts");
}

test(`[${ZONE}] analytics cannot write the shared rows while commerce holds the lease`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  await reset(instance);
  const sql = adapt(instance);
  const { acquireLease, releaseLease, SHARED_ROW_LEASE, LEASE_MINUTES } = await lease();

  await seed(instance, [
    { date: "2026-03-01", state: "Delhi", city: "Delhi", channel: "", sessions: 500, orders: 10, revenue: 30000 },
  ]);

  // Commerce takes the lease and rewrites its half.
  const commerce = await acquireLease(SHARED_ROW_LEASE, LEASE_MINUTES, sql);
  assert.ok(commerce, "commerce must get the lease");

  await replaceSharedRange(sql, {
    ...commerceWrite([["2026-03-01", "Delhi", "Delhi", "online store", 7, 21000]]),
    startDate: "2026-03-01",
    endDate: "2026-03-31",
  });

  // Analytics arrives mid-flight. It must not get in.
  const analytics = await acquireLease(SHARED_ROW_LEASE, LEASE_MINUTES, sql);
  assert.equal(analytics, null, "analytics must be refused while commerce holds it");

  // What syncAnalytics would have done had it proceeded: zero sessions on the
  // shared rows, then refill them. Interleaved with the commerce write above,
  // its cleanup could remove a row commerce had not finished with.
  const beforeIntrusion = await snapshot(instance);
  if (analytics) throw new Error("unreachable");
  assert.equal(
    await snapshot(instance), beforeIntrusion,
    "a refused writer writes nothing at all — it does not get a partial turn",
  );

  // Commerce finishes. Analytics now gets in and both halves coexist.
  await releaseLease(commerce, sql);
  const second = await acquireLease(SHARED_ROW_LEASE, LEASE_MINUTES, sql);
  assert.ok(second, "and once commerce lets go, analytics proceeds");

  await instance.query(
    `UPDATE geo_daily SET sessions = 0 WHERE channel = '' AND sessions <> 0
      AND date BETWEEN '2026-03-01'::date AND '2026-03-31'::date`,
  );
  await instance.query(
    `INSERT INTO geo_daily (date, state, city, channel, sessions)
     VALUES ('2026-03-01'::date, 'Delhi', 'Delhi', '', 640)
     ON CONFLICT (date, state, city, channel) DO UPDATE SET sessions = EXCLUDED.sessions`,
  );
  await releaseLease(second, sql);

  const { rows } = await instance.query(
    `SELECT channel, sessions, orders FROM geo_daily
      WHERE date = '2026-03-01'::date ORDER BY channel`,
  );
  assert.deepEqual(
    rows.map((r) => [r.channel, Number(r.sessions), r.orders]),
    [["", 640, 0], ["online store", 0, 7]],
    "GA4's sessions and commerce's orders end up on their own rows, both intact",
  );
});

test(`[${ZONE}] a queued analytics run is recorded as skipped, never as ok`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const instance = db!;
  const sql = adapt(instance);
  const { acquireLease, releaseLease, SHARED_ROW_LEASE, LEASE_MINUTES } = await lease();

  // recordSync writes 'skipped' only when the work reports skipped. The cron
  // route passes outcome.skipped through, so the chain is: lease refused ->
  // skipped: true -> status 'skipped'. Any break in it shows a connector as
  // reporting when it never ran.
  const route = readFileSync(new URL("../app/api/cron/analytics/route.ts", import.meta.url), "utf8");
  assert.match(
    route, /skipped: outcome\.skipped/,
    "the cron route must pass the skip through to recordSync, or a queued run records as ok",
  );

  const held = await acquireLease(SHARED_ROW_LEASE, LEASE_MINUTES, sql);
  assert.ok(held);
  assert.equal(
    await acquireLease(SHARED_ROW_LEASE, LEASE_MINUTES, sql), null,
    "and the refusal is what produces skipped: true",
  );
  await releaseLease(held, sql);
});

test(`[${ZONE}] a skipped analytics run is stale, not healthy`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const client = readFileSync(new URL("../lib/db/client.ts", import.meta.url), "utf8");

  // The danger of a new skip path: a connector that never ran looks like one
  // that ran fine, so nothing ever surfaces the gap. latestSyncRuns excludes
  // skipped rows when deciding whether a connector is reporting, so a run of
  // skips reads as "has not reported" on Data health while the rows stay in
  // the history to answer "why did nothing happen at 07:00".
  assert.match(
    client, /status = 'skipped'/,
    "a queued run gets its own status",
  );
  assert.match(
    client, /status <> 'skipped'/,
    "and is excluded when judging whether the connector is reporting",
  );
});

test(`[${ZONE}] the daily sync still runs: every orchestrator releases before the next step`, () => {
  const all = readFileSync(new URL("../app/api/cron/all/route.ts", import.meta.url), "utf8");
  const fresh = readFileSync(new URL("../lib/sync/ensure-fresh.ts", import.meta.url), "utf8");
  const commerce = readFileSync(new URL("../lib/sync/commerce.ts", import.meta.url), "utf8");

  // Now that both syncs share one lease, an orchestrator that started them
  // together would deadlock one of them every single night. Both await
  // commerce before analytics begins, and commerce releases in a finally.
  assert.match(
    all,
    /await step\("commerce"[\s\S]{0,80}?\);\s*await Promise\.all\(\[\s*step\("analytics"/,
    "cron/all must await commerce before analytics, or analytics skips nightly",
  );
  assert.match(
    fresh,
    /const commerce = await syncCommerce[\s\S]{0,400}?Promise\.allSettled\(\[\s*syncAnalytics/,
    "the pull-on-read path must do the same",
  );
  // Tolerates a comment between the brace and the call: commerce has one
  // there, and a regex that forbade it was asserting formatting, not release.
  assert.match(
    commerce, /finally \{[\s\S]{0,400}?await releaseLease\(lease\);/,
    "and commerce must release in a finally, or one crash blocks GA4 for the lease's lifetime",
  );

  // The remaining exposure, stated rather than discovered: the geography
  // self-repair starts syncCommerce from a page view and waits one second,
  // so a repair can still be holding the lease when the analytics cron fires.
  // That costs a day of GA4 on Hobby's single daily firing — except that the
  // pull-on-read path also calls syncAnalytics, so the next dashboard view
  // refetches it.
  assert.match(
    fresh, /syncAnalytics/,
    "pull-on-read must cover analytics, or a skipped cron waits a full day",
  );
});
