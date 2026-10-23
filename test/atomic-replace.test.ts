/**
 * A failed write must leave the previous data intact.
 *
 * Before replaceRange(), a range was cleared by one HTTP request and refilled
 * by several more, each its own implicit transaction. A failure between them
 * destroyed the range with nothing to put back — and the guard that existed
 * protects against a failed *fetch*, not a failed *write*.
 *
 * These tests state that defect as an assertion. They run against PGlite,
 * which is Postgres 18 compiled to WebAssembly, so the transaction semantics
 * are the real ones rather than a stand-in.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";
import { replaceRange } from "../lib/db/upsert.ts";
import type { SqlClient } from "../lib/db/client.ts";

const ZONE = process.env.TZ ?? "(unset)";

const schema = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8")
  .split(/;\s*$/m)
  .map((statement) => statement.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

let db: { exec(s: string): Promise<unknown>; query(s: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> } | null = null;
let sql: SqlClient | null = null;
let unavailable = "";

/**
 * The slice of Neon's driver that replaceRange uses, backed by PGlite.
 *
 * `transaction()` is the part under test, so it is implemented the way Neon
 * documents it: every statement in one transaction, all committed or all
 * rolled back.
 */
function adapt(instance: NonNullable<typeof db>): SqlClient {
  // Callable as a tagged template, because the real client is. Implementing
  // only .query() and .transaction() made every tagged-template call throw,
  // which the caller's try/catch turned into a quiet `false` — the second time
  // a gap between this fake and the real driver hid the behaviour under test.
  const tagged = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    const text = strings.reduce(
      (acc, part, i) => acc + part + (i < params.length ? `$${i + 1}` : ""),
      "",
    );
    return (await instance.query(text, params)).rows;
  };
  const client = Object.assign(tagged, {
    // Neon's sql.query() with arrayMode:false, fullResults:false resolves to the
    // ROWS, not to a result object. Returning PGlite's { rows } here made a
    // count read as undefined and silently disabled the empty-replacement
    // guard — a fake that does not match the real client hides exactly the bug
    // it was built to catch.
    query: async (text: string, params?: unknown[]) =>
      (await instance.query(text, params ?? [])).rows,
    transaction: async (build: (txn: unknown) => Array<{ text: string; params: unknown[] }>) => {
      const txn = { query: (text: string, params?: unknown[]) => ({ text, params: params ?? [] }) };
      const queries = build(txn);
      await instance.exec("BEGIN");
      try {
        for (const q of queries) await instance.query(q.text, q.params);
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
    const instance = (await new PGlite()) as unknown as NonNullable<typeof db>;
    for (const statement of schema) await instance.exec(statement);
    db = instance;
    sql = adapt(instance);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      unavailable = "@electric-sql/pglite is not installed";
      return;
    }
    throw error;
  }
});

const COLUMNS = ["date", "source", "channel", "orders", "revenue"];
const row = (date: string, orders: number, revenue: number) =>
  [date, "shopify", "online store", orders, revenue] as Array<string | number>;

const checksum = async () => {
  const rows = (await db!.query(
    `SELECT date::text AS d, channel, orders, revenue::float AS r
     FROM commerce_daily WHERE source='shopify' ORDER BY date, channel`,
  )).rows;
  return JSON.stringify(rows);
};

const seed = async () => {
  await db!.exec(`DELETE FROM commerce_daily`);
  await db!.query(
    `INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2026-10-01','shopify','online store',10,100000),
      ('2026-10-02','shopify','online store',12,120000),
      ('2026-10-03','shopify','online store',14,140000)`,
  );
};

test(`[${ZONE}] a failed write leaves the previous data byte-identical`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  await seed();
  const before = await checksum();

  // A replacement whose second row violates NOT NULL on `orders`. Under the
  // old clear-then-insert pair this deleted all three days and then failed,
  // leaving the range empty.
  await assert.rejects(
    replaceRange(sql!, {
      table: "commerce_daily",
      columns: COLUMNS,
      conflict: ["date", "source", "channel"],
      rows: [row("2026-10-01", 99, 990000), [ "2026-10-02", "shopify", "online store", null, 1 ]],
      startDate: "2026-10-01",
      endDate: "2026-10-03",
      scope: { column: "source", value: "shopify" },
    }),
    "the write must reject rather than half-apply",
  );

  assert.equal(await checksum(), before, "the original three days must survive untouched");
});

test(`[${ZONE}] a valid replacement does change the data`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The inverse, so the test above cannot be satisfied by a function that
  // never writes anything.
  await seed();
  const before = await checksum();

  const written = await replaceRange(sql!, {
    table: "commerce_daily",
    columns: COLUMNS,
    conflict: ["date", "source", "channel"],
    rows: [row("2026-10-01", 99, 990000), row("2026-10-02", 88, 880000)],
    startDate: "2026-10-01",
    endDate: "2026-10-03",
    scope: { column: "source", value: "shopify" },
  });

  assert.equal(written, 2);
  assert.notEqual(await checksum(), before);
  const rows = (await db!.query(
    `SELECT date::text AS d, orders FROM commerce_daily WHERE source='shopify' ORDER BY date`,
  )).rows;
  // Day 3 had no incoming row, so it must be gone — an upsert alone could
  // never have removed it, which is why the delete covers the whole range.
  assert.deepEqual(rows, [{ d: "2026-10-01", orders: 99 }, { d: "2026-10-02", orders: 88 }]);
});

test(`[${ZONE}] the scope keeps other sources out of it`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  await seed();
  await db!.query(
    `INSERT INTO commerce_daily (date, source, channel, orders, revenue)
     VALUES ('2026-10-02','shiprocket','',7,70000)`,
  );

  await replaceRange(sql!, {
    table: "commerce_daily", columns: COLUMNS, conflict: ["date", "source", "channel"],
    rows: [row("2026-10-01", 1, 1000)],
    startDate: "2026-10-01", endDate: "2026-10-03",
    scope: { column: "source", value: "shopify" },
  });

  const shiprocket = (await db!.query(
    `SELECT orders FROM commerce_daily WHERE source='shiprocket'`,
  )).rows;
  assert.deepEqual(shiprocket, [{ orders: 7 }], "Shiprocket's row must be untouched");
});

test(`[${ZONE}] an empty result will not wipe a populated range`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The case a transaction cannot help with. Shopify can answer with HTTP 200,
  // no GraphQL errors, and nothing in `nodes` — a dropped array, or a missing
  // `pageInfo` that ends pagination on the first page. The delete then commits
  // perfectly atomically and the history is gone.
  //
  // Before this guard the old clearRange + upsert pair did exactly that, and
  // so did replaceRange: both were gated on the fetch succeeding, not on it
  // returning anything.
  await seed();
  const before = await checksum();

  await assert.rejects(
    replaceRange(sql!, {
      table: "commerce_daily", columns: COLUMNS, conflict: ["date", "source", "channel"],
      rows: [],
      startDate: "2026-10-01", endDate: "2026-10-03",
      scope: { column: "source", value: "shopify" },
    }),
    /Refusing to replace 3 existing commerce_daily row/,
  );
  assert.equal(await checksum(), before, "the populated days must survive");
});

test(`[${ZONE}] an empty result over an empty range is not an error`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The false positive to avoid: a genuinely quiet period, or a backfill of
  // dates before the store existed. Nothing is held, so nothing is at risk and
  // the guard must not fire.
  await db!.exec(`DELETE FROM commerce_daily`);
  const written = await replaceRange(sql!, {
    table: "commerce_daily", columns: COLUMNS, conflict: ["date", "source", "channel"],
    rows: [],
    startDate: "2024-01-01", endDate: "2024-01-31",
    scope: { column: "source", value: "shopify" },
  });
  assert.equal(written, 0);
});

test(`[${ZONE}] a deliberate empty replacement is still possible`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The escape hatch, so the guard is a default and not a wall. Maintenance
  // needs this to clear a range that really should be empty.
  await seed();
  await replaceRange(sql!, {
    table: "commerce_daily", columns: COLUMNS, conflict: ["date", "source", "channel"],
    rows: [],
    startDate: "2026-10-01", endDate: "2026-10-03",
    scope: { column: "source", value: "shopify" },
    allowEmptyReplacement: true,
  });
  const left = (await db!.query(`SELECT count(*)::int AS n FROM commerce_daily WHERE source='shopify'`)).rows;
  assert.deepEqual(left, [{ n: 0 }]);
});

test(`[${ZONE}] partitions cover the range with no gap and no overlap`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The arithmetic this change could get wrong. A gap between partitions means
  // a date is never cleared; an overlap means a date is cleared twice, the
  // second time after it was already rewritten — which is the original bug
  // wearing a different hat.
  //
  // Forced across many partitions by writing a wide range one row per day.
  await db!.exec(`DELETE FROM commerce_daily`);
  const days: Array<[string, number]> = [];
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10);
    days.push([d, i + 1]);
  }
  await replaceRange(sql!, {
    table: "commerce_daily", columns: COLUMNS, conflict: ["date", "source", "channel"],
    rows: days.map(([d, n]) => row(d, n, n * 1000)),
    startDate: "2026-09-01", endDate: "2026-10-10",
    scope: { column: "source", value: "shopify" },
  });

  const stored = (await db!.query(
    `SELECT date::text AS d, orders FROM commerce_daily WHERE source='shopify' ORDER BY date`,
  )).rows;
  assert.equal(stored.length, 40, "every day must survive its own partition");
  assert.deepEqual(stored[0], { d: "2026-09-01", orders: 1 });
  assert.deepEqual(stored[39], { d: "2026-10-10", orders: 40 });
});

test(`[${ZONE}] an unreadable row count refuses the write rather than assuming empty`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Fail closed. The guard once disabled itself because a client resolved to
  // { rows } instead of the rows — the count read as undefined and the
  // deletion went through. Any shape it cannot read must now stop the write.
  const blind = {
    query: async () => ({ unexpected: true }),
    transaction: async () => { throw new Error("must never reach the transaction"); },
  } as unknown as SqlClient;

  await assert.rejects(
    replaceRange(blind, {
      table: "commerce_daily", columns: COLUMNS, conflict: ["date", "source", "channel"],
      rows: [],
      startDate: "2026-10-01", endDate: "2026-10-03",
      scope: { column: "source", value: "shopify" },
    }),
    /Could not read the current row count/,
  );
});

test(`[${ZONE}] the Shopify sync never opts out of the guard`, () => {
  // allowEmptyReplacement exists for a deliberate clear from Maintenance. If it
  // ever appears on the commerce path it would silently restore the behaviour
  // this was added to stop, so the absence is asserted rather than assumed.
  const sync = readFileSync(new URL("../lib/sync/commerce.ts", import.meta.url), "utf8");
  assert.ok(
    !/allowEmptyReplacement/.test(sync),
    "lib/sync/commerce.ts must not opt out of the empty-replacement guard",
  );
});

// ───────────────────────────────────────────────────────────── T-04: the lease

const lease = async () => await import("../lib/sync/coordination.ts");

test(`[${ZONE}] ten simultaneous attempts produce exactly one holder`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Ten serverless instances arriving together, which is the shape that got
  // the Shiprocket account blocked in the first place.
  const { acquireLease, releaseLease } = await lease();
  await db!.exec(`DELETE FROM sync_state WHERE job = 'L1'`);

  const held = (await Promise.all(
    Array.from({ length: 10 }, () => acquireLease("L1", 5, sql)),
  )).filter(Boolean);
  assert.equal(held.length, 1, "exactly one caller may win");

  assert.equal(await acquireLease("L1", 5, sql), null, "still held");
  await releaseLease(held[0]!, sql);
  const next = await acquireLease("L1", 5, sql);
  assert.ok(next, "freed, so the next caller wins");
  await releaseLease(next, sql);
});

test(`[${ZONE}] an expired lease can be taken by someone else`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // A function killed mid-sync never reaches its release, so the lease has to
  // lapse on its own or that job is blocked until somebody notices.
  const { acquireLease } = await lease();
  await db!.exec(`DELETE FROM sync_state WHERE job = 'L2'`);
  assert.ok(await acquireLease("L2", 5, sql));
  assert.equal(await acquireLease("L2", 5, sql), null, "held");
  await db!.exec(`UPDATE sync_state SET held_until = now() - interval '1 minute' WHERE job = 'L2'`);
  assert.ok(await acquireLease("L2", 5, sql), "an expired lease must be takeable");
});

test(`[${ZONE}] a previous owner cannot release the new owner's lease`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The bug this token exists for, stated as a test.
  //
  // A's lease lapses while A is still working. B takes it. A then finishes and
  // calls release. Without a token that clears B's lease and C starts beside
  // B — two writers, from a lock that looked held the whole time.
  const { acquireLease, releaseLease } = await lease();
  await db!.exec(`DELETE FROM sync_state WHERE job = 'L3'`);

  const a = await acquireLease("L3", 5, sql);
  assert.ok(a);
  await db!.exec(`UPDATE sync_state SET held_until = now() - interval '1 minute' WHERE job = 'L3'`);
  const b = await acquireLease("L3", 5, sql);
  assert.ok(b, "B takes the expired lease");

  await releaseLease(a, sql);                       // A, finishing late
  assert.equal(await acquireLease("L3", 5, sql), null,
    "B must still hold it — A's release must be a no-op");

  await releaseLease(b, sql);                       // the real owner
  const c = await acquireLease("L3", 5, sql);
  assert.ok(c, "once B lets go, the next caller wins");
  await releaseLease(c, sql);
});

test(`[${ZONE}] a database failure is an error, not a skip`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The two conditions must stay distinguishable. A blocked run is reported as
  // skipped and leaves freshness alone; a database outage has to surface as a
  // failure, or an unreachable database reads as a tidy "nothing to do".
  const { acquireLease } = await lease();
  const broken = Object.assign(
    async () => { throw new Error("connection refused"); },
    { query: async () => { throw new Error("connection refused"); } },
  ) as unknown as SqlClient;

  await assert.rejects(() => acquireLease("L4", 5, broken), /connection refused/);
});

test(`[${ZONE}] releasing never throws, because it runs in a finally`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Throwing here would replace whatever real error sent us into the finally.
  // The lease expires anyway, so the cost of a failed release is a wait.
  const { releaseLease } = await lease();
  const broken = Object.assign(
    async () => { throw new Error("connection refused"); },
    { query: async () => { throw new Error("connection refused"); } },
  ) as unknown as SqlClient;

  await releaseLease({ job: "L5", token: "x" }, broken);   // must not throw
});

test(`[${ZONE}] the lease is freed when the work throws`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // syncCommerce releases in a finally. Modelled here because the real one
  // needs Shopify credentials; the property under test is the finally, not
  // the sync.
  const { acquireLease, releaseLease } = await lease();
  await db!.exec(`DELETE FROM sync_state WHERE job = 'L6'`);

  const held = await acquireLease("L6", 5, sql);
  assert.ok(held);
  await assert.rejects(async () => {
    try { throw new Error("sync blew up"); } finally { await releaseLease(held, sql); }
  }, /sync blew up/);

  const after = await acquireLease("L6", 5, sql);
  assert.ok(after, "a failed run must not leave the lease held");
  await releaseLease(after, sql);
});

test(`[${ZONE}] a skipped run can be retried immediately once the holder lets go`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // A skip is not a failure, so nothing backs off. The moment the holder
  // finishes, the next attempt succeeds.
  const { acquireLease, releaseLease } = await lease();
  await db!.exec(`DELETE FROM sync_state WHERE job = 'L7'`);
  const first = await acquireLease("L7", 5, sql);
  assert.ok(first);
  assert.equal(await acquireLease("L7", 5, sql), null, "skipped");
  assert.equal(await acquireLease("L7", 5, sql), null, "still skipped, no backoff applied");
  await releaseLease(first, sql);
  const retry = await acquireLease("L7", 5, sql);
  assert.ok(retry, "retried immediately after release");
  await releaseLease(retry, sql);
});

test(`[${ZONE}] the lease columns apply to a populated database`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The migration runs against a sync_state that already holds rows from
  // every job this system has ever run.
  await db!.exec(`
    INSERT INTO sync_state (job, last_attempt_at, last_success_at, consecutive_failures)
    VALUES ('legacy-job', now() - interval '2 hours', now() - interval '2 hours', 3)
    ON CONFLICT (job) DO NOTHING`);
  for (const statement of schema) await db!.exec(statement);

  const row = (await db!.query(
    `SELECT consecutive_failures, held_until, held_by FROM sync_state WHERE job = 'legacy-job'`,
  )).rows[0];
  assert.equal(row.consecutive_failures, 3, "existing state must survive the migration");
  assert.equal(row.held_until, null, "and start unheld");
  assert.equal(row.held_by, null);
});

test(`[${ZONE}] the test client matches the real Neon client's surface`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Twice now a gap between this double and the real driver hid the behaviour
  // under test — first a { rows } wrapper, then a client that was not callable
  // as a tagged template. Both failed open. So the shapes are compared
  // directly, against a real client built from a dummy URL (constructing one
  // opens no connection).
  const { neon } = await import("@neondatabase/serverless");
  const real = neon("postgresql://u:p@example.neon.tech/db");

  assert.equal(typeof real, "function", "the real client is callable");
  assert.equal(typeof sql, "function", "so the double must be too");
  for (const member of ["query", "transaction"] as const) {
    assert.equal(typeof (real as unknown as Record<string, unknown>)[member], "function", `real.${member}`);
    assert.equal(typeof (sql as unknown as Record<string, unknown>)[member], "function", `double.${member}`);
  }
});

test(`[${ZONE}] a skipped run is recorded as no run at all`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The check the audit asked for: a skip must never reach any screen as a
  // completed refresh. recordSync opens a 'running' row before the work and
  // marked it 'ok' on return regardless — so a queued sync would have shown on
  // Data health as a connector that reported successfully.
  const source = readFileSync(new URL("../lib/db/client.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /if \(skipped\) \{[\s\S]*?SET status = 'skipped'/,
    "recordSync must mark its row skipped rather than ok",
  );
  // Kept for history, but not mistaken for the connector's state: without the
  // exclusion a healthy connector reads as down for as long as a backfill runs.
  assert.match(
    source,
    /WHERE status <> 'skipped'[\s\S]*?ORDER BY connector, started_at DESC/,
    "latestSyncRuns must ignore skipped runs when deciding connector state",
  );

  // And every caller must pass the flag through, or the deletion never fires.
  for (const [file, needle] of [
    ["../app/api/cron/all/route.ts", /skipped: true/],
    ["../app/api/cron/commerce/route.ts", /skipped: busy/],
  ] as const) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(text, needle, `${file} must tell recordSync about a skip`);
  }

  // The repair path records into sync_state rather than sync_runs, and must
  // not mark a skipped repair successful.
  const repair = readFileSync(new URL("../lib/sync/repair-geography.ts", import.meta.url), "utf8");
  assert.match(
    repair,
    /outcome\.skipped \? undefined : releaseSync\(job, true\)/,
    "a skipped repair must not be released as a success",
  );
});

test(`[${ZONE}] every route that can hold the lease is bounded well below it`, () => {
  // The lease is five minutes and there is no write fencing, so the guarantee
  // rests on the platform killing a holder first. If any of these ever loses
  // its maxDuration, or gains one above the lease, that guarantee is gone.
  const LEASE_MINUTES = 5;
  for (const file of [
    "../app/api/cron/all/route.ts",
    "../app/api/cron/commerce/route.ts",
    "../app/api/admin/backfill/route.ts",
    "../app/api/metrics/daily/route.ts",
    "../app/api/metrics/order-geography/route.ts",
  ]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    const found = /export const maxDuration = (\d+)/.exec(text);
    assert.ok(found, `${file} must declare maxDuration — the default would be unbounded by this check`);
    const seconds = Number(found[1]);
    assert.ok(
      seconds * 3 <= LEASE_MINUTES * 60,
      `${file} runs up to ${seconds}s against a ${LEASE_MINUTES}min lease — too little margin`,
    );
  }
});

test(`[${ZONE}] a skipped repair is not stuck, only briefly throttled`, () => {
  // Checked rather than assumed, because a repair that cannot retry leaves the
  // drift warning on screen with nothing coming to clear it.
  const repair = readFileSync(new URL("../lib/sync/repair-geography.ts", import.meta.url), "utf8");

  // The in-process guard must clear on every path, including a skip, or this
  // instance refuses to try again until it is recycled.
  assert.match(
    repair,
    /\.finally\(\(\) => \{\s*store\.__airthRepairInflight = undefined;/,
    "the in-flight guard must clear in a finally",
  );

  // And the database claim must be time-limited, so the next attempt comes on
  // its own rather than waiting for someone to notice.
  const interval = /const MIN_INTERVAL_MINUTES = (\d+)/.exec(repair);
  assert.ok(interval, "the retry interval must be declared");
  assert.ok(
    Number(interval[1]) <= 10,
    `a skipped repair retries after ${interval[1]} minutes — too long to call self-healing`,
  );

  // A skip must not be released as a success: that would reset the failure
  // count and record a repair that never happened.
  assert.match(repair, /outcome\.skipped \? undefined : releaseSync\(job, true\)/);
});

test(`[${ZONE}] the geography write is as atomic as the ledger's`, () => {
  // Stage B re-syncs twenty-two months. Before this, the geography half was
  // clearRange() then upsert() — two requests, the delete committed before the
  // write began — so a failure between them left the range empty rather than
  // merely stale. That is a worse outcome than the drift being repaired.
  const sync = readFileSync(new URL("../lib/sync/commerce.ts", import.meta.url), "utf8");

  assert.ok(
    !/clearRange\(sql, "order_geo_daily"/.test(sync),
    "order_geo_daily must not be cleared separately from its write",
  );
  assert.match(
    sync,
    /return replaceRange\(sql, \{\s*table: "order_geo_daily"/,
    "the geography write must go through replaceRange",
  );
  // Scoped to the source being written, so a Shopify repair cannot delete
  // Shiprocket's rows for the same dates.
  assert.match(sync, /scope: \{ column: "source", value: source \}/);

  // And the early return on an empty result had to go with it: a range that
  // legitimately has no orders still needs its old rows cleared, and the
  // empty-replacement guard is what tells that apart from a short fetch.
  const fn = sync.slice(sync.indexOf("const writeOrderGeography"), sync.indexOf("// ------------------------------------------------------- traffic orders"));
  assert.ok(!/if \(orders\.length === 0\) return 0;/.test(fn), "no early return past the clear");
});
