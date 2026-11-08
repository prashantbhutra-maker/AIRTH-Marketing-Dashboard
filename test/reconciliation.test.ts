/**
 * The four reporting tables must agree, and these tests say what that means.
 *
 * In production they do not: measured 2026-11-08, city geography reports 1,883
 * more orders and ₹61,79,395.05 more than the ledger, pincode geography 103
 * more and ₹9,51,729.02, traffic 6 more and ₹12,854.00. That is historical
 * data and the rebuild is what repairs it. What these tests protect is the
 * thing that has to be true afterwards, and that nothing has yet asserted:
 * one order contributes once to each dimension, under one eligibility rule.
 *
 * ---------------------------------------------------------------------------
 * Why agreement is the right assertion, and what it is not
 *
 * The four tables do not share a grain:
 *
 *   commerce_daily    (date, source, channel)                  source = SYSTEM
 *   order_geo_daily   (date, source, state, city, pincode, ch)  source = SYSTEM
 *   geo_daily         (date, state, city, channel)              NO source column
 *   traffic_daily     (date, source, medium, campaign, lp, ch)  source = UTM
 *
 * Different grains, same orders. So each table's SUM(orders) must equal the
 * ledger's, and `traffic_daily.source` must never be filtered as though it
 * were a system partition — a mistake that would read as "almost no orders"
 * rather than as an error.
 *
 * No deduplication logic is tested or implied. The cross-partition
 * duplication hypothesis was refuted: no production month holds orders in
 * both the legacy and channelled partitions. These tests assert the invariant,
 * not a theory about why it is currently broken.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";
import { netOrderValue } from "../lib/metrics/revenue.ts";

const ZONE = process.env.TZ ?? "(unset)";

const schema = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8")
  .split(/;\s*$/m)
  .map((s) => s.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

type Db = {
  exec(s: string): Promise<unknown>;
  query(s: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

let db: Db | null = null;
let unavailable = "";

/**
 * One order, as the sync sees it.
 *
 * Every table is written from this same list below, each at its own grain, so
 * a disagreement can only come from a writer applying a different rule — which
 * is exactly the production fault.
 */
type Order = {
  name: string;
  date: string;
  channel: string;
  grossTotal: number;
  refunded?: number;
  cancelled?: boolean;
  state: string;
  city: string;
  pincode: string;
  utmSource: string;
  utmMedium: string;
};

const ORDERS: Order[] = [
  // Ordinary, approved, fully attributed.
  { name: "#1", date: "2026-11-01", channel: "fastrr checkout", grossTotal: 3900,
    state: "Delhi", city: "New Delhi", pincode: "110001", utmSource: "google", utmMedium: "cpc" },
  { name: "#2", date: "2026-11-01", channel: "online store", grossTotal: 2500,
    state: "Maharashtra", city: "Mumbai", pincode: "400001", utmSource: "(direct)", utmMedium: "(none)" },
  // A refund. The whole point: every dimension must deduct it once.
  { name: "#3", date: "2026-11-02", channel: "fastrr checkout", grossTotal: 7299.1, refunded: 1900,
    state: "Delhi", city: "New Delhi", pincode: "110002", utmSource: "google", utmMedium: "cpc" },
  // Fully refunded, so worth zero but still an order.
  { name: "#4", date: "2026-11-02", channel: "online store", grossTotal: 2300, refunded: 2300,
    state: "Karnataka", city: "Bengaluru", pincode: "560001", utmSource: "meta", utmMedium: "paid" },
  // Cancelled: excluded from orders and revenue everywhere, by the flag.
  { name: "#5", date: "2026-11-03", channel: "fastrr checkout", grossTotal: 5000, cancelled: true,
    state: "Delhi", city: "New Delhi", pincode: "110001", utmSource: "google", utmMedium: "cpc" },
  // An excluded channel. Stored, never counted.
  { name: "#6", date: "2026-11-03", channel: "airth admin dashboard", grossTotal: 56998.93,
    state: "Delhi", city: "New Delhi", pincode: "110001", utmSource: "", utmMedium: "" },
  // Missing geography entirely — Shopify had no shipping address. Must still
  // count toward every total, under a blank place rather than dropped.
  { name: "#7", date: "2026-11-04", channel: "draft orders", grossTotal: 61647,
    state: "", city: "", pincode: "", utmSource: "", utmMedium: "" },
  // Missing pincode only: city known, pincode not.
  { name: "#8", date: "2026-11-04", channel: "fastrr checkout", grossTotal: 1899,
    state: "Gujarat", city: "Surat", pincode: "", utmSource: "meta", utmMedium: "paid" },
  // Same date, same city, DIFFERENT pincode from #1. Without this the two
  // geography tables hold the same number of rows and the grain difference
  // they exist to express is never tested.
  { name: "#9", date: "2026-11-01", channel: "fastrr checkout", grossTotal: 1500,
    state: "Delhi", city: "New Delhi", pincode: "110003", utmSource: "google", utmMedium: "cpc" },
];

const APPROVED = new Set(["fastrr checkout", "online store", "draft orders"]);
const counts = (o: Order) => APPROVED.has(o.channel) && !o.cancelled;
const money = (o: Order) => netOrderValue({ grossTotal: o.grossTotal, refunded: o.refunded });

/** Writes all four tables from one order list, each at its own grain. */
async function seed(instance: Db, orders: Order[]) {
  const sql = (s: string) => instance.exec(s);
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const live = orders.filter((o) => !o.cancelled);

  const group = <K extends string>(key: (o: Order) => K) => {
    const out = new Map<K, { orders: number; revenue: number }>();
    for (const o of live) {
      const k = key(o);
      const e = out.get(k) ?? { orders: 0, revenue: 0 };
      e.orders += 1;
      e.revenue += money(o);
      out.set(k, e);
    }
    return out;
  };

  // commerce_daily: (date, source, channel)
  for (const [k, v] of group((o) => `${o.date}|${o.channel}` as const)) {
    const [date, channel] = k.split("|");
    await sql(`INSERT INTO commerce_daily (date, source, channel, orders, revenue)
               VALUES (${q(date)}, 'shopify', ${q(channel)}, ${v.orders}, ${v.revenue})`);
  }
  // order_geo_daily: (date, source, state, city, pincode, channel)
  for (const [k, v] of group((o) => `${o.date}|${o.state}|${o.city}|${o.pincode}|${o.channel}` as const)) {
    const [date, state, city, pincode, channel] = k.split("|");
    await sql(`INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue)
               VALUES (${q(date)}, 'shopify', ${q(state)}, ${q(city)}, ${q(pincode)}, ${q(channel)},
                       ${v.orders}, ${v.revenue})`);
  }
  // geo_daily: (date, state, city, channel) — no source column
  for (const [k, v] of group((o) => `${o.date}|${o.state}|${o.city}|${o.channel}` as const)) {
    const [date, state, city, channel] = k.split("|");
    await sql(`INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue)
               VALUES (${q(date)}, ${q(state)}, ${q(city)}, ${q(channel)}, 0, ${v.orders}, ${v.revenue})`);
  }
  // traffic_daily: (date, source, medium, campaign, landing_page, channel)
  for (const [k, v] of group((o) => `${o.date}|${o.utmSource}|${o.utmMedium}|${o.channel}` as const)) {
    const [date, src, medium, channel] = k.split("|");
    await sql(`INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel,
                                          sessions, orders, revenue)
               VALUES (${q(date)}, ${q(src)}, ${q(medium)}, '', '/', ${q(channel)}, 0,
                       ${v.orders}, ${v.revenue})`);
  }
}

/** Each dimension, read the way the audit reads it. Grain differences respected. */
async function dimensions(instance: Db) {
  const one = async (sql: string) => {
    const { rows } = await instance.query(sql);
    return {
      orders: Number(rows[0]?.orders ?? 0),
      revenue: Math.round(Number(rows[0]?.revenue ?? 0) * 100) / 100,
    };
  };
  return {
    ledger: await one(`SELECT COALESCE(SUM(orders),0)::int AS orders,
                              COALESCE(SUM(revenue),0)::float AS revenue
                       FROM commerce_daily_counted WHERE source='shopify' AND counted`),
    pincode: await one(`SELECT COALESCE(SUM(orders),0)::int AS orders,
                               COALESCE(SUM(revenue),0)::float AS revenue
                        FROM order_geo_daily_counted WHERE source='shopify' AND counted`),
    // No source filter: geo_daily has no such column.
    city: await one(`SELECT COALESCE(SUM(orders),0)::int AS orders,
                            COALESCE(SUM(revenue),0)::float AS revenue
                     FROM geo_daily_counted WHERE counted`),
    // No source filter: it is the UTM source, not a system partition.
    traffic: await one(`SELECT COALESCE(SUM(orders),0)::int AS orders,
                               COALESCE(SUM(revenue),0)::float AS revenue
                        FROM traffic_daily_counted WHERE counted`),
  };
}

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const instance = (await new PGlite()) as unknown as Db;
    for (const statement of schema) await instance.exec(statement);
    // The policy, set explicitly rather than inherited from the seed, so these
    // tests do not change meaning when the seed does.
    await instance.exec(`
      DELETE FROM sales_channels;
      INSERT INTO sales_channels (channel, label, included, note) VALUES
        ('fastrr checkout', 'fastrr checkout', true,  ''),
        ('online store',    'Online Store',    true,  ''),
        ('draft orders',    'Draft Orders',    true,  ''),
        ('web',             'Online Store',    false, ''),
        ('airth admin dashboard', 'Admin',     false, '');
    `);
    await seed(instance, ORDERS);
    db = instance;
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
      unavailable = "@electric-sql/pglite is not installed";
      return;
    }
    throw error;
  }
});

// ===========================================================================
// The invariant
// ===========================================================================

test(`[${ZONE}] all four dimensions report the same orders and revenue`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const d = await dimensions(db!);

  // What the fixture says the answer is, computed independently of SQL.
  const expected = {
    orders: ORDERS.filter(counts).length,
    revenue: Math.round(ORDERS.filter(counts).reduce((s, o) => s + money(o), 0) * 100) / 100,
  };
  assert.equal(expected.orders, 7, "fixture sanity: seven countable orders");

  for (const [name, actual] of Object.entries(d)) {
    assert.equal(actual.orders, expected.orders, `${name}: orders`);
    assert.ok(
      Math.abs(actual.revenue - expected.revenue) < 0.01,
      `${name}: revenue ${actual.revenue} against ${expected.revenue}`,
    );
  }
});

test(`[${ZONE}] the test can actually detect a dimension drifting`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Without this the test above could be vacuous. Reproduce the production
  // shape — city geography holding one order more than the ledger — and
  // require the comparison to notice.
  await db!.exec(`INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue)
                  VALUES ('2026-11-05', 'Delhi', 'Dwarka', 'fastrr checkout', 0, 1, 1234.00)`);
  try {
    const d = await dimensions(db!);
    assert.equal(d.city.orders, d.ledger.orders + 1, "the extra order must show up");
    assert.notEqual(d.city.revenue, d.ledger.revenue);
  } finally {
    await db!.exec(`DELETE FROM geo_daily WHERE city = 'Dwarka'`);
  }
  const d = await dimensions(db!);
  assert.equal(d.city.orders, d.ledger.orders, "and agreement returns once removed");
});

// ===========================================================================
// Eligibility
// ===========================================================================

test(`[${ZONE}] an excluded channel is stored everywhere and counted nowhere`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const [table, extra] of [
    ["commerce_daily", "AND source='shopify'"],
    ["order_geo_daily", "AND source='shopify'"],
    ["geo_daily", ""],
    ["traffic_daily", ""],
  ] as const) {
    const { rows } = await db!.query(
      `SELECT COALESCE(SUM(orders),0)::int AS n FROM ${table}
        WHERE channel = 'airth admin dashboard' ${extra}`,
    );
    assert.equal(Number(rows[0].n), 1, `${table} must store the excluded order`);
  }
  // And none of it reaches a counted total. Compared against the exact
  // expected figure: an inequality against the excluded order's own value
  // proved nothing, because the countable total is legitimately larger.
  const d = await dimensions(db!);
  const expected = Math.round(ORDERS.filter(counts).reduce((s, o) => s + money(o), 0) * 100) / 100;
  const excluded = ORDERS.find((o) => o.channel === "airth admin dashboard")!;
  for (const [name, actual] of Object.entries(d)) {
    assert.ok(
      Math.abs(actual.revenue - expected) < 0.01,
      `${name}: ${actual.revenue} against ${expected}; the admin order is worth ${excluded.grossTotal}`,
    );
  }
});

test(`[${ZONE}] an unknown channel is excluded by default, not admitted`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Eligibility is a presence test against sales_channels, so a channel nobody
  // has decided about counts for nothing. That is the safe direction: the
  // alternative once counted a ₹10.2 lakh offline order.
  const before_ = await dimensions(db!);
  await db!.exec(`INSERT INTO commerce_daily (date, source, channel, orders, revenue)
                  VALUES ('2026-11-06', 'shopify', 'some new marketplace', 3, 9999.00)`);
  try {
    const after = await dimensions(db!);
    assert.deepEqual(after.ledger, before_.ledger, "an unknown channel changes no total");
    const { rows } = await db!.query(
      `SELECT counted FROM commerce_daily_counted WHERE channel = 'some new marketplace'`,
    );
    assert.equal(rows[0].counted, false, "and is explicitly not counted");
  } finally {
    await db!.exec(`DELETE FROM commerce_daily WHERE channel = 'some new marketplace'`);
  }
});

test(`[${ZONE}] a channel becomes eligible by one central change, not a code edit`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The requirement that future changes need one configuration update. Flip a
  // row and every dimension moves together on the next read.
  await db!.exec(`INSERT INTO commerce_daily (date, source, channel, orders, revenue)
                  VALUES ('2026-11-06', 'shopify', 'future channel', 2, 5000.00)`);
  try {
    const before_ = await dimensions(db!);
    await db!.exec(`INSERT INTO sales_channels (channel, label, included, note)
                    VALUES ('future channel', 'Future', true, '')`);
    const after = await dimensions(db!);
    assert.equal(after.ledger.orders, before_.ledger.orders + 2, "one row, and it counts");
    assert.equal(after.ledger.revenue, before_.ledger.revenue + 5000);
  } finally {
    await db!.exec(`DELETE FROM sales_channels WHERE channel = 'future channel'`);
    await db!.exec(`DELETE FROM commerce_daily WHERE channel = 'future channel'`);
  }
});

test(`[${ZONE}] legacy blank-channel rows keep counting`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Most history predates the channel column. Removing this path before the
  // rebuild would make legitimate historical revenue disappear.
  await db!.exec(`INSERT INTO commerce_daily (date, source, channel, orders, revenue)
                  VALUES ('2024-05-01', 'shopify', '', 40, 120000.00)`);
  try {
    const { rows } = await db!.query(
      `SELECT counted FROM commerce_daily_counted WHERE date = '2024-05-01'`,
    );
    assert.equal(rows[0].counted, true, "a legacy row must still count");
    const d = await dimensions(db!);
    assert.equal(d.ledger.orders, ORDERS.filter(counts).length + 40);
  } finally {
    await db!.exec(`DELETE FROM commerce_daily WHERE date = '2024-05-01'`);
  }
});

// ===========================================================================
// Grain
// ===========================================================================

test(`[${ZONE}] traffic_daily is never filtered on its UTM source`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The trap. `source` here is "google" or "(direct)". Filtering it as a
  // system partition reports almost nothing and looks like a quiet month.
  const { rows } = await db!.query(
    `SELECT COALESCE(SUM(orders),0)::int AS n FROM traffic_daily_counted
      WHERE counted AND source = 'shopify'`,
  );
  assert.equal(Number(rows[0].n), 0, "no order's UTM source is literally 'shopify'");
  const d = await dimensions(db!);
  assert.equal(d.traffic.orders, ORDERS.filter(counts).length, "unfiltered, it reconciles");
});

test(`[${ZONE}] Shiprocket rows never enter a Shopify total`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Only two tables can tell the systems apart. If the filter were dropped,
  // Shiprocket's figures would be added to Shopify's.
  await db!.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue)
      VALUES ('2026-11-01', 'shiprocket', '', 99, 999999.00);
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue)
      VALUES ('2026-11-01', 'shiprocket', 'Delhi', 'New Delhi', '110001', '', 99, 999999.00);
  `);
  try {
    const d = await dimensions(db!);
    assert.equal(d.ledger.orders, ORDERS.filter(counts).length, "ledger excludes Shiprocket");
    assert.equal(d.pincode.orders, ORDERS.filter(counts).length, "pincode geography likewise");
  } finally {
    await db!.exec(`DELETE FROM commerce_daily WHERE source = 'shiprocket'`);
    await db!.exec(`DELETE FROM order_geo_daily WHERE source = 'shiprocket'`);
  }
});

test(`[${ZONE}] city and pincode geography are measured separately`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Two different tables at two different grains. The fixture has two orders
  // in New Delhi on different pincodes, so pincode geography holds more rows
  // than city geography while both total the same orders.
  const pincodeRows = await db!.query(`SELECT COUNT(*)::int AS n FROM order_geo_daily`);
  const cityRows = await db!.query(`SELECT COUNT(*)::int AS n FROM geo_daily`);
  assert.ok(
    Number(pincodeRows.rows[0].n) > Number(cityRows.rows[0].n),
    "pincode grain must be finer than city grain",
  );
  const d = await dimensions(db!);
  assert.equal(d.city.orders, d.pincode.orders, "yet both count every order once");
});

test(`[${ZONE}] an order with no geography still counts`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Shopify sometimes reports no shipping address. Dropping those orders would
  // make geography disagree with the ledger by exactly the unmapped ones.
  const blank = ORDERS.find((o) => o.state === "" && counts(o))!;
  const { rows } = await db!.query(
    `SELECT COALESCE(SUM(orders),0)::int AS n, COALESCE(SUM(revenue),0)::float AS rev
       FROM geo_daily_counted WHERE counted AND state = '' AND city = ''`,
  );
  assert.equal(Number(rows[0].n), 1, "the unmapped order is present under a blank place");
  assert.ok(Math.abs(Number(rows[0].rev) - blank.grossTotal) < 0.01);

  const pin = await db!.query(
    `SELECT COALESCE(SUM(orders),0)::int AS n FROM order_geo_daily_counted
      WHERE counted AND source='shopify' AND pincode = ''`,
  );
  assert.equal(Number(pin.rows[0].n), 2, "both the no-address and no-pincode orders");
});

// ===========================================================================
// Movement after the fact
// ===========================================================================

test(`[${ZONE}] a cancellation is excluded from every dimension`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const cancelled = ORDERS.find((o) => o.cancelled)!;
  const d = await dimensions(db!);
  for (const [name, actual] of Object.entries(d)) {
    assert.ok(
      actual.revenue < ORDERS.filter(counts).reduce((s, o) => s + money(o), 0) + cancelled.grossTotal,
      `${name} must not contain the cancelled order`,
    );
  }
  // And it is excluded by the flag, never by the valuation: a cancelled order
  // still has a gross value, which is what the cancelled-revenue column holds.
  assert.equal(
    netOrderValue({ grossTotal: cancelled.grossTotal, refunded: cancelled.refunded }),
    5000,
    "the formula alone does not zero a cancellation",
  );
});

test(`[${ZONE}] a refund reduces every dimension by the same amount`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The defect that started this: the ledger was net and geography gross, so
  // the two disagreed by exactly the month's refunds.
  const refunded = ORDERS.filter((o) => (o.refunded ?? 0) > 0 && counts(o));
  const total = refunded.reduce((s, o) => s + (o.refunded ?? 0), 0);
  assert.equal(total, 4200, "fixture sanity: ₹4,200 refunded across two orders");

  const gross = ORDERS.filter(counts).reduce((s, o) => s + o.grossTotal, 0);
  const d = await dimensions(db!);
  for (const [name, actual] of Object.entries(d)) {
    assert.ok(
      Math.abs(actual.revenue - (gross - total)) < 0.01,
      `${name}: expected gross ${gross} less refunds ${total}, got ${actual.revenue}`,
    );
  }
});

test(`[${ZONE}] a late update replaces a date rather than adding to it`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // A refund landing weeks later re-syncs the order's original date. If the
  // write appended instead of replacing, the day would double.
  const d0 = await dimensions(db!);
  await db!.exec(`
    DELETE FROM commerce_daily WHERE source='shopify' AND date='2026-11-02';
    INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2026-11-02', 'shopify', 'fastrr checkout', 1, 2399.10),
      ('2026-11-02', 'shopify', 'online store',    1, 0.00);
  `);
  const d1 = await dimensions(db!);
  assert.equal(d1.ledger.orders, d0.ledger.orders, "the order count is unchanged by a refund");
  assert.ok(
    d1.ledger.revenue < d0.ledger.revenue,
    "and the revenue falls, rather than the day being counted twice",
  );
  assert.ok(
    Math.abs(d1.ledger.revenue - (d0.ledger.revenue - 3000)) < 0.01,
    `expected a ₹3,000 reduction, saw ${(d0.ledger.revenue - d1.ledger.revenue).toFixed(2)}`,
  );
});
