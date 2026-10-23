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
  const client = {
    query: (text: string, params?: unknown[]) => instance.query(text, params ?? []),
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
  };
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

test(`[${ZONE}] an empty result still clears the range`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The distinction that cost a commit: a day whose every order stopped
  // qualifying produces no rows, and its old row must still go.
  await seed();
  await replaceRange(sql!, {
    table: "commerce_daily", columns: COLUMNS, conflict: ["date", "source", "channel"],
    rows: [],
    startDate: "2026-10-01", endDate: "2026-10-03",
    scope: { column: "source", value: "shopify" },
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
