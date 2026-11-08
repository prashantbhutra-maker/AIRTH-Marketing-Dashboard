/**
 * The restore point, exercised by actually breaking a month and putting it back.
 *
 * "Redeploying the previous commit" does not undo a bad rebuild, because the
 * rows are data and the deploy is code. So the range is copied before it is
 * touched — and a backup nobody has ever restored is a hope, not a strategy.
 * This takes a snapshot, overwrites the month the way a bad rebuild would,
 * restores it, and compares every row.
 *
 * Real Postgres (PGlite) loaded with the project's own schema.sql, so the
 * tables, the jsonb round-trip and the numeric precision are production's.
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import type { SqlClient } from "@/lib/db/client";
import {
  takeSnapshot, readSnapshot, listSnapshots, restoreSnapshot, SNAPSHOT_TABLES,
} from "@/lib/sync/restore-point";

const ZONE = process.env.TZ ?? "(unset)";

type Instance = {
  exec(statement: string): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

let instance: Instance | null = null;
let unavailable = "";

function adapt(db: Instance): SqlClient {
  const tagged = async (strings: TemplateStringsArray, ...params: unknown[]) => {
    const text = strings.reduce(
      (acc, part, index) => acc + part + (index < params.length ? `$${index + 1}` : ""),
      "",
    );
    return (await db.query(text, params)).rows;
  };
  return Object.assign(tagged, {
    query: async (text: string, params?: unknown[]) => (await db.query(text, params ?? [])).rows,
    transaction: async (build: (txn: unknown) => Array<{ text: string; params: unknown[] }>) => {
      const txn = { query: (text: string, params?: unknown[]) => ({ text, params: params ?? [] }) };
      const queries = build(txn);
      await db.exec("BEGIN");
      try {
        for (const q of queries) await db.query(q.text, q.params);
        await db.exec("COMMIT");
      } catch (error) {
        await db.exec("ROLLBACK");
        throw error;
      }
      return [];
    },
  }) as unknown as SqlClient;
}

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const schema = (await readFile(new URL("../lib/db/schema.sql", import.meta.url), "utf8"))
      .split(/;\s*$/m).map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));
    const db = (await new PGlite()) as unknown as Instance;
    for (const statement of schema) await db.exec(statement);
    instance = db;
  } catch (error) {
    unavailable = error instanceof Error ? error.message : String(error);
  }
});

const skipIfUnavailable = (t: { skip(reason: string): void }) =>
  unavailable ? (t.skip(`PGlite unavailable: ${unavailable}`), true) : false;

/**
 * November 2023 as it would really be: four tables, two channel partitions,
 * GA4 sessions sharing two of the tables, and a Shiprocket row in the ledger.
 *
 * Shaped like production rather than minimally, because the surprising part of
 * a restore is what else is in the range.
 */
async function seedNovember(db: Instance): Promise<void> {
  await db.exec(`
    DELETE FROM commerce_daily; DELETE FROM order_geo_daily;
    DELETE FROM geo_daily; DELETE FROM traffic_daily;
    DELETE FROM rebuild_snapshots;

    INSERT INTO commerce_daily (date, source, channel, orders, revenue, cancelled, cancelled_revenue) VALUES
      ('2023-11-05', 'shopify',    '',             120, 480000.50, 3, 12000.00),
      ('2023-11-18', 'shopify',    'online store',  64, 255000.25, 1,  4000.00),
      ('2023-11-18', 'shiprocket', '',              12,  48000.00, 0,     0.00),
      ('2023-12-02', 'shopify',    'online store',  40, 160000.00, 0,     0.00);

    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
      ('2023-11-05', 'shopify', 'Delhi',     'New Delhi', '110001', '',             120, 480000.50),
      ('2023-11-18', 'shopify', 'Karnataka', 'Bengaluru', '560001', 'online store',  64, 255000.25),
      ('2023-12-02', 'shopify', 'Delhi',     'New Delhi', '110001', 'online store',  40, 160000.00);

    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue) VALUES
      ('2023-11-05', 'Delhi',     'New Delhi', '',             4100, 120, 480000.50),
      ('2023-11-18', 'Karnataka', 'Bengaluru', '',             3900,   0,      0.00),
      ('2023-11-18', 'Karnataka', 'Bengaluru', 'online store',    0,  64, 255000.25),
      ('2023-12-02', 'Delhi',     'New Delhi', 'online store',    0,  40, 160000.00);

    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue) VALUES
      ('2023-11-05', 'google',   'cpc',  'brand',    '/', '',              2200, 120, 480000.50),
      ('2023-11-18', 'facebook', 'paid', 'retarget', '/', 'online store',     0,  64, 255000.25),
      ('2023-11-18', 'facebook', 'paid', 'retarget', '/', '',              1800,   0,      0.00),
      ('2023-12-02', 'google',   'cpc',  'brand',    '/', 'online store',     0,  40, 160000.00);
  `);
}

/** Every row of the four tables, ordered, for comparison. */
async function everything(db: Instance): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    out[table] = (await db.query(`SELECT * FROM ${table} ORDER BY date, 2, 3, 4`)).rows
      // synced_at moves on every write and is not part of the figures.
      .map((row) => { const copy = { ...row }; delete copy.synced_at; return copy; });
  }
  return out;
}

test(`[${ZONE}] a restore point puts a wrecked month back exactly`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const db = instance!;
  const sql = adapt(db);
  await seedNovember(db);
  const was = await everything(db);

  const summary = await takeSnapshot({
    id: "pilot-nov-2023", from: "2023-11", to: "2023-11",
    note: "before the November 2023 pilot", client: sql,
  });
  assert.equal(summary.fromMonth, "2023-11");
  assert.deepEqual(summary.tables.map((entry) => entry.table).sort(), [...SNAPSHOT_TABLES].sort());

  /*
   * The expected count is MEASURED, not typed.
   *
   * The equivalent assertion in the real-Postgres harness was a literal, and
   * it was wrong by one: the snapshot had captured every row in range
   * correctly and the check failed anyway. A test that reports a defect in
   * working code costs more than no test, so this reads the counts from the
   * tables — which also makes it a stronger claim, that the snapshot captured
   * EXACTLY what is in range, per table, rather than matching a total.
   */
  const inRange: Record<string, number> = {};
  for (const table of SNAPSHOT_TABLES) {
    const counted = await db.query(
      `SELECT count(*)::int AS n FROM ${table} WHERE date BETWEEN '2023-11-01' AND '2023-11-30'`,
    );
    inRange[table] = Number(counted.rows[0].n) || 0;
  }
  const expected = Object.values(inRange).reduce((sum, n) => sum + n, 0);
  assert.ok(expected > 0, "the fixture must put something in range");
  assert.deepEqual(
    Object.fromEntries(summary.tables.map((entry) => [entry.table, entry.rows])),
    inRange,
    "the snapshot must hold exactly the rows in range, table by table",
  );
  assert.equal(summary.totalRows, expected);
  // And December, which every one of these tables also holds, must be out.
  const outside = (await db.query(
    `SELECT count(*)::int AS n FROM commerce_daily WHERE date = '2023-12-02'`,
  )).rows[0].n;
  assert.equal(Number(outside), 1, "the fixture must also hold a row outside the range");

  /*
   * A bad rebuild, as it would actually look: November replaced with a short
   * Shopify response. Not a deletion — a plausible, wrong set of figures,
   * which is the case redeploying old code cannot fix.
   */
  await db.exec(`
    DELETE FROM commerce_daily  WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
    DELETE FROM order_geo_daily WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
    DELETE FROM geo_daily       WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
    DELETE FROM traffic_daily   WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
    INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2023-11-05', 'shopify', 'online store', 7, 1234.56);
  `);
  const wrecked = await everything(db);
  assert.notDeepEqual(wrecked, was, "the test must actually have broken something");

  const result = await restoreSnapshot("pilot-nov-2023", sql);
  assert.equal(result.range.start, "2023-11-01");
  assert.equal(result.range.end, "2023-11-30");
  assert.equal(
    result.tables.reduce((sum, entry) => sum + entry.restored, 0), 11,
    "every stored row must go back",
  );

  const now = await everything(db);
  assert.deepEqual(now, was, "the restore must reproduce the range row for row");
});

test(`[${ZONE}] a restore touches only the range it covers`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // December is in the same tables and must come out of a November restore
  // untouched, or a one-month restore would be a liability.
  const db = instance!;
  const sql = adapt(db);
  await seedNovember(db);
  const december = async () => (await db.query(
    `SELECT orders, revenue::text FROM commerce_daily WHERE date = '2023-12-02'`,
  )).rows;
  const before_ = await december();

  await takeSnapshot({ id: "nov-only", from: "2023-11", to: "2023-11", client: sql });
  await db.exec(`UPDATE commerce_daily SET orders = 1 WHERE date BETWEEN '2023-11-01' AND '2023-11-30'`);
  await db.exec(`UPDATE commerce_daily SET orders = 999 WHERE date = '2023-12-02'`);

  await restoreSnapshot("nov-only", sql);
  const after = await december();
  assert.equal(Number((after[0] as { orders: number }).orders), 999,
    "December must keep the change made after the snapshot — a November restore is not a time machine");
  assert.notDeepEqual(after, before_);
  // And November is back.
  const november = (await db.query(
    `SELECT SUM(orders)::int AS n FROM commerce_daily WHERE date BETWEEN '2023-11-01' AND '2023-11-30'`,
  )).rows[0].n;
  assert.equal(Number(november), 196, "120 + 64 + 12, as seeded");
});

test(`[${ZONE}] a restore puts back GA4 sessions too, which is the surprising part`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The consequence worth knowing before using this.
   *
   * geo_daily and traffic_daily are shared with the GA4 sync. A restore
   * replaces the whole range, so sessions written since the snapshot go back
   * to what they were. That is what "put it back as it was" means, and the
   * endpoint says so before it will act — but it must be true in the code and
   * not only in the message.
   */
  const db = instance!;
  const sql = adapt(db);
  await seedNovember(db);
  await takeSnapshot({ id: "with-sessions", from: "2023-11", to: "2023-11", client: sql });

  await db.exec(`UPDATE geo_daily SET sessions = 99999 WHERE date = '2023-11-05'`);
  await restoreSnapshot("with-sessions", sql);

  const sessions = (await db.query(
    `SELECT sessions FROM geo_daily WHERE date = '2023-11-05' AND channel = ''`,
  )).rows[0].sessions;
  assert.equal(Number(sessions), 4100, "the restore reverts the shared columns as well");
});

test(`[${ZONE}] taking a restore point changes no figure`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // It copies rows. If it ever wrote one, it would be the least welcome
  // possible place for a bug.
  const db = instance!;
  const sql = adapt(db);
  await seedNovember(db);
  const was = await everything(db);
  await takeSnapshot({ id: "read-only-check", from: "2023-11", to: "2023-12", client: sql });
  assert.deepEqual(await everything(db), was);
});

test(`[${ZONE}] a restore point can be refreshed, and reports itself`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const db = instance!;
  const sql = adapt(db);
  await seedNovember(db);
  await takeSnapshot({ id: "twice", from: "2023-11", to: "2023-11", client: sql });

  // The month changes, and the restore point is taken again. Re-taking must
  // overwrite rather than fail, so a half-finished attempt can be completed.
  await db.exec(`UPDATE commerce_daily SET orders = 5 WHERE date = '2023-11-05'`);
  const second = await takeSnapshot({ id: "twice", from: "2023-11", to: "2023-11", client: sql });
  assert.equal(second.totalRows, 11);
  assert.equal(second.restoredAt, null, "re-taking must clear a previous restore mark");

  await db.exec(`DELETE FROM commerce_daily WHERE date BETWEEN '2023-11-01' AND '2023-11-30'`);
  await restoreSnapshot("twice", sql);
  const orders = (await db.query(
    `SELECT orders FROM commerce_daily WHERE date = '2023-11-05' AND source = 'shopify'`,
  )).rows[0].orders;
  assert.equal(Number(orders), 5, "the newer restore point must be the one that is restored");

  const summary = await readSnapshot("twice", sql);
  assert.ok(summary?.restoredAt, "a restore must be recorded on the restore point");
  const all = await listSnapshots(sql);
  assert.ok(all.some((entry) => entry.id === "twice"), "and it must be listed");
});

test(`[${ZONE}] an empty range is a legitimate restore point`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * A month with no rows is exactly the case the pilot starts from — history
   * the pipeline never collected. Its restore point holds nothing, and
   * restoring it must EMPTY the range rather than do nothing, or an "undo"
   * would silently leave the bad data in place.
   */
  const db = instance!;
  const sql = adapt(db);
  await seedNovember(db);
  const summary = await takeSnapshot({ id: "empty-month", from: "2024-03", to: "2024-03", client: sql });
  assert.equal(summary.totalRows, 0);

  await db.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue)
    VALUES ('2024-03-09', 'shopify', 'online store', 31, 99000.00);
  `);
  await restoreSnapshot("empty-month", sql);
  const left = (await db.query(
    `SELECT count(*)::int AS n FROM commerce_daily WHERE date BETWEEN '2024-03-01' AND '2024-03-31'`,
  )).rows[0].n;
  assert.equal(Number(left), 0, "restoring an empty range must clear it, not skip it");
});

test(`[${ZONE}] restoring something that does not exist is refused, not guessed`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const sql = adapt(instance!);
  await assert.rejects(() => restoreSnapshot("no-such-restore-point", sql), /no restore point/i);
  assert.equal(await readSnapshot("no-such-restore-point", sql), null);
});

test(`[${ZONE}] only the four reporting tables can ever be named`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * A restore interpolates the table name into a DELETE, because a table name
   * cannot be a bound parameter. The list is a constant for that reason, and
   * the database refuses anything else as well — so a row written by hand
   * cannot turn a restore into a way to empty any table.
   */
  assert.deepEqual([...SNAPSHOT_TABLES],
    ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily"]);
  await assert.rejects(
    () => instance!.exec(`INSERT INTO rebuild_snapshots (id, from_month, to_month, table_name)
                          VALUES ('x', '2023-11', '2023-11', 'sales_channels')`),
    /violates check constraint/i,
    "the database must refuse a table this was never meant to touch",
  );
});

test(`[${ZONE}] a restore across a schema change fails loudly rather than approximately`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The limitation, asserted so it is a known shape rather than a surprise.
   *
   * A stored row is JSON captured at snapshot time. A column added to the
   * table afterwards is simply absent from it, and jsonb_populate_recordset
   * does not apply column defaults — so it comes back NULL. For a NOT NULL
   * column that aborts the transaction, which is the right way round: a
   * restore that cannot reproduce the rows should stop rather than write
   * something approximate.
   *
   * What it means in practice: a restore point is for undoing a rebuild soon
   * after, not for archiving a range across a schema change.
   */
  const db = instance!;
  const sql = adapt(db);
  await seedNovember(db);
  await takeSnapshot({ id: "across-a-change", from: "2023-11", to: "2023-11", client: sql });

  await db.exec(`ALTER TABLE commerce_daily ADD COLUMN probe_column integer NOT NULL DEFAULT 0`);
  try {
    await assert.rejects(
      () => restoreSnapshot("across-a-change", sql),
      /null value|not-null/i,
      "a restore that cannot reproduce a row must fail, not guess",
    );
    // And the range is untouched, because the delete and insert share a
    // transaction.
    const left = (await db.query(
      `SELECT SUM(orders)::int AS n FROM commerce_daily WHERE date BETWEEN '2023-11-01' AND '2023-11-30'`,
    )).rows[0].n;
    assert.equal(Number(left), 196, "the failed restore must leave the month exactly as it was");
  } finally {
    await db.exec(`ALTER TABLE commerce_daily DROP COLUMN IF EXISTS probe_column`);
  }
});
