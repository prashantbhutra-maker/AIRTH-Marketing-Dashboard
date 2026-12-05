/**
 * Shiprocket's own job, against a real PostgreSQL and a Shiprocket that
 * behaves the way the live one does: a list, newest first, paged by offset,
 * that moves while it is being read — and every way it can answer badly.
 *
 * The rule under test is one rule: a complete fourteen days is published, or
 * every stored row stays exactly as it was, synced_at included.
 */
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { readFileSync } from "node:fs";
import * as bridge from "./helpers/neon-bridge";
import * as p from "./helpers/providers";

p.testEnvironment();
process.env.CRON_SECRET = "test-cron-secret";

import { syncShiprocket, SHIPROCKET_DAYS, SHIPROCKET_READ_BUDGET_MS } from "@/lib/sync/shiprocket";
import { syncCommerce } from "@/lib/sync/commerce";
import { WALK } from "@/lib/connectors/shiprocket";
import { acquireLease, releaseLease, SHARED_ROW_LEASE } from "@/lib/sync/coordination";
import { shiftDays, today } from "@/lib/metrics/range";

const ZONE = process.env.TZ ?? "(unset)";
const END = "2026-11-19";
const START = "2026-11-06";
type Db = { exec(s: string): Promise<unknown>; query(t: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
let db: Db;
let unavailable = "";
before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    db = (await new PGlite()) as unknown as Db;
    for (const statement of await bridge.schemaStatements()) await db.exec(statement);
    bridge.install(bridge.pgliteBackend(db as never));
  } catch (error) {
    unavailable = error instanceof Error ? error.message : String(error);
  }
});
const skip = (t: { skip(r: string): void }) => (unavailable ? (t.skip(`PGlite unavailable: ${unavailable}`), true) : false);

// ------------------------------------------------------- a moving order list
type Order = { id: number; date: string; status: string; total: number; place: [string, string, string] };
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PLACES: Array<[string, string, string]> = [["Delhi", "New Delhi", "110001"], ["Maharashtra", "Mumbai", "400002"], ["Karnataka", "Bengaluru", "560001"]];
const STATUS = ["DELIVERED", "NEW", "IN TRANSIT", "CANCELED", "RTO DELIVERED", "DELIVERED", "RTO INITIATED"];
let next = 0;
const make = (date: string, status?: string): Order => {
  next += 1;
  return { id: next, date, status: status ?? STATUS[next % STATUS.length], total: 1000 + (next % 50) * 10, place: PLACES[next % 3] };
};
/** Newest first: `perDay` orders on each of `days` days ending at `end`. */
function history(end: string, days: number, perDay: number): Order[] {
  const out: Order[] = [];
  for (let d = days - 1; d >= 0; d--) for (let i = 0; i < perDay; i++) out.push(make(shiftDays(end, -d)));
  return out.reverse();
}
const wire = (o: Order) => ({
  id: o.id, channel_order_id: String(o.id), status: o.status, total: o.total.toFixed(2),
  created_at: `${Number(o.date.slice(8))} ${MONTH[Number(o.date.slice(5, 7)) - 1]} ${o.date.slice(0, 4)}, 11:04 PM`,
  customer_state: o.place[0], customer_city: o.place[1], customer_pincode: o.place[2],
});

let list: Order[];
let offline: number[];
/** Called before each page is served. Returns a response to send instead, or nothing. */
let onPage: (page: number, request: number, signal?: AbortSignal | null) => Promise<Response | void> | Response | void;
let pagesServed: number[];
let shopifyMode: () => p.TestOrder[] | "hang";
beforeEach(async () => {
  if (unavailable) return;
  bridge.clearHooks(); bridge.resetProviders();
  Object.assign(WALK, { pauseMs: 0, retryWaitMs: 5, pageRetries: 2 });
  next = 10_000; pagesServed = []; onPage = () => undefined;
  list = history(END, 20, 40); offline = [];
  // Nine online orders a day, as stored below, and whichever are offline.
  shopifyMode = () => [
    ...Array.from({ length: 126 }, (_, i) => ({ id: 1 + i, createdAt: `${shiftDays(START, i % 14)}T05:30:00Z`, channel: "Online Store", total: 5000 })),
    ...offline.map((id) => ({ id, createdAt: `${END}T05:30:00Z`, channel: "AIRTH Admin Dashboard", total: 99 })),
  ];
  p.shopify(() => shopifyMode());
  bridge.provide("apiv2.shiprocket.in", async (url, init) => {
    if (url.pathname.endsWith("/auth/login")) return Response.json({ token: "test-shiprocket-token" });
    assert.equal(init?.method ?? "GET", "GET", "Shiprocket is only ever read");
    assert.match(url.pathname, /\/orders$/);
    const page = Number(url.searchParams.get("page")), per = Number(url.searchParams.get("per_page"));
    pagesServed.push(page);
    const instead = await onPage(page, pagesServed.length, init?.signal);
    if (instead) return instead;
    return Response.json({
      data: list.slice((page - 1) * per, page * per).map(wire),
      meta: { pagination: { total: list.length, count: per, per_page: per, current_page: page, total_pages: Math.ceil(list.length / per) } },
    });
  });
  await db.exec(`
    DELETE FROM commerce_daily; DELETE FROM order_geo_daily; DELETE FROM geo_daily; DELETE FROM traffic_daily;
    DELETE FROM sync_runs; DELETE FROM sync_state; DELETE FROM connector_tokens;`);
});

// ------------------------------------------------------------------ the store
const OLD = "2026-11-18 06:00:00+00";
const ALL = ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily"];
/** Rows as earlier syncs left them: both sources, and days outside the window. */
async function stored(perDay = 30) {
  await db.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, returned, returned_revenue, synced_at)
      SELECT d::date, 'shiprocket', '', ${perDay}, 50000, 1, 1500, '${OLD}' FROM generate_series('2026-10-25'::date, '${END}', '1 day') d;
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, synced_at)
      SELECT d::date, 'shopify', 'online store', 9, 45000, '${OLD}' FROM generate_series('2026-10-25'::date, '${END}', '1 day') d;
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue, synced_at)
      SELECT d::date, s, 'Delhi', 'New Delhi', '110001', CASE s WHEN 'shopify' THEN 'online store' ELSE '' END, 9, 45000, '${OLD}'
      FROM generate_series('2026-10-25'::date, '${END}', '1 day') d, (VALUES ('shopify'),('shiprocket')) v(s);
    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue, synced_at) VALUES ('${END}','Delhi','New Delhi','online store',0,9,45000,'${OLD}');
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue, synced_at) VALUES ('${END}','facebook','paid','diwali','','online store',0,9,45000,'${OLD}');`);
}
async function rows(where = "true") {
  const out: Record<string, string[]> = {};
  for (const t of ALL) {
    const has = t === "commerce_daily" || t === "order_geo_daily" ? where : "true";
    out[t] = (await db.query(`SELECT to_jsonb(x)::text AS r FROM ${t} x WHERE ${has} ORDER BY 1`)).rows.map((r) => String(r.r));
  }
  return out;
}
/** What the window should hold, worked out from the list and nothing else. */
function expected(orders: Order[], start = START, end = END) {
  const days = new Map<string, number[]>();
  for (const o of orders) {
    if (o.date < start || o.date > end || offline.includes(o.id)) continue;
    const d = days.get(o.date) ?? [0, 0, 0, 0, 0, 0];
    const lost = /^(CANCEL|RTO)/.test(o.status), back = /^RTO/.test(o.status);
    d[lost ? 2 : 0] += 1; d[lost ? 3 : 1] += o.total;
    if (back) { d[4] += 1; d[5] += o.total; }
    days.set(o.date, d);
  }
  return [...days.entries()].sort().map(([d, v]) => [d, ...v]);
}
async function ledger(start = START, end = END) {
  return (await db.query(`SELECT to_char(date,'YYYY-MM-DD') d, orders, revenue, cancelled, cancelled_revenue, returned, returned_revenue
    FROM commerce_daily WHERE source='shiprocket' AND date BETWEEN '${start}' AND '${end}' ORDER BY 1`)).rows
    .map((r) => [r.d, ...["orders", "revenue", "cancelled", "cancelled_revenue", "returned", "returned_revenue"].map((k) => Number(r[k]))]);
}
async function geographyAgrees() {
  const sum = async (t: string) => (await db.query(`SELECT to_char(date,'YYYY-MM-DD') d, sum(orders)::int o, sum(cancelled)::int c, sum(returned)::int r, sum(revenue)::float v
    FROM ${t} WHERE source='shiprocket' AND date BETWEEN '${START}' AND '${END}' GROUP BY 1 ORDER BY 1`)).rows;
  assert.deepEqual(await sum("order_geo_daily"), await sum("commerce_daily"), "the map and the ledger hold the same orders");
}
const run = (options = {}) => syncShiprocket({ endDate: END, readBudgetMs: 20_000, busyWaitMs: 5, ...options });
async function leavesEverything(message: RegExp, options = {}) {
  await stored();
  const before = await rows();
  await assert.rejects(run(options), message);
  assert.deepEqual(await rows(), before, "every stored row is as it was, synced_at included");
  assert.equal(bridge.batches.length, 0, "no write was even attempted");
}

// ============================================================ a complete read

test(`[${ZONE}] a Diwali-sized fortnight is read whole and published; nothing but Shiprocket's fourteen days changes`, async (t) => {
  if (skip(t)) return;
  list = history(END, 20, 110);            // 1,540 in the window; the live peak was 1,380
  offline = list.filter((o) => o.date >= START).filter((_, i) => i % 5 === 0).map((o) => o.id);
  await stored();
  const others = "NOT (source = 'shiprocket' AND date BETWEEN '2026-11-06' AND '2026-11-19')";
  const before = await rows(others);
  let heldWhileReading = false;
  onPage = async () => {
    const r = await db.query(`SELECT 1 FROM sync_state WHERE job = '${SHARED_ROW_LEASE}' AND held_until > now()`);
    if (r.rows.length) heldWhileReading = true;
  };
  const result = await run();
  assert.equal(result.ordersRead, 1540);
  assert.deepEqual(result.range, { startDate: START, endDate: END });
  assert.equal(SHIPROCKET_DAYS, 14);
  assert.deepEqual(pagesServed, Array.from({ length: 16 }, (_, i) => i + 1), "sixteen pages, once each");
  assert.deepEqual(await ledger(), expected(list), "orders, revenue, cancellations and returns, offline orders removed");
  await geographyAgrees();
  assert.deepEqual(await rows(others), before, "Shopify's rows, the city and traffic tables and older days are untouched");
  assert.equal(heldWhileReading, false, "the lease the other syncs need is never held while pages are being read");
});

test(`[${ZONE}] an order that becomes an RTO on its thirteenth day is counted on the day it was placed`, async (t) => {
  if (skip(t)) return;
  list = history(END, 20, 40).map((o) => ({ ...o, status: "DELIVERED" }));
  await run();
  const back = () => ledger().then((l) => l.map((d) => Number(d[5])));
  assert.deepEqual(await back(), Array(14).fill(0));
  list.find((o) => o.date === START)!.status = "RTO DELIVERED";
  await run();
  assert.deepEqual(await back(), [1, ...Array(13).fill(0)]);
  assert.deepEqual(await ledger(), expected(list));
});

// ============================================== the list moves while it is read

for (const arrivals of [1, 99, 130]) {
  test(`[${ZONE}] ${arrivals} new order(s) arriving between every page: none lost, none counted twice`, async (t) => {
    if (skip(t)) return;
    const atStart = [...list];
    onPage = (page, request) => { if (request > 1 && request <= 4) list = [...Array.from({ length: arrivals }, () => make(END)), ...list]; };
    await run();
    assert.deepEqual(await ledger(START, "2026-11-18"), expected(atStart, START, "2026-11-18"));
    const [today_] = await ledger(END, END);
    assert.ok(Number(today_[1]) + Number(today_[3]) >= 40, "today holds at least what it had when the read began");
  });
}

for (const gone of [1, 40, 99]) {
  test(`[${ZONE}] ${gone} order(s) leaving the list mid-read cannot hide the ones that move up`, async (t) => {
    if (skip(t)) return;
    onPage = (_page, request) => { if (request === 3) list = list.slice(gone); };
    const result = await run();
    const left = new Set(list.map((o) => o.id));
    assert.equal(result.ordersRead, list.filter((o) => o.date >= START).length + gone, "every remaining order was read");
    assert.deepEqual(await ledger(START, "2026-11-16"), expected(list.filter((o) => left.has(o.id)), START, "2026-11-16"));
    assert.deepEqual(pagesServed.slice(0, 5), [1, 2, 3, 2, 3], "the page before was read again");
  });
}

// ================================================ answers that are not complete

const page = (n: number, orders: Order[]) => Response.json({ data: orders.map(wire), meta: { pagination: { total: list.length, current_page: n } } });
const bad: Array<[string, RegExp, () => Response]> = [
  ["a page cut short", /stopped after 2 page\(s\), back to 2026-11-15, .*page 3 held only 37 of 100/, () => page(3, list.slice(200, 237))],
  ["an empty page", /page 3 held only 0 of 100/, () => page(3, [])],
  ["a page without an order list", /page 3 came back without an order list/, () => Response.json({ message: "Something went wrong" })],
  ["an earlier page served again", /page 3 repeated orders already read/, () => page(3, list.slice(0, 100))],
  ["a page of records in a changed format", /page 3 has 100 orders with no readable id or date/, () => Response.json({ data: list.slice(200, 300).map((o) => ({ id: o.id, created_at: null })) })],
  ["a body that is not JSON", /page 3 failed: .*not valid JSON/, () => new Response("{\"data\":[{\"id\":1", { status: 200 })],
  ["an error on every try", /page 3 failed: .*HTTP 404/, () => new Response("nope", { status: 404 })],
];
for (const [what, message, answer] of bad) {
  test(`[${ZONE}] ${what}: nothing is published, and the failure says how far it got`, async (t) => {
    if (skip(t)) return;
    onPage = (n) => (n === 3 ? answer() : undefined);
    await leavesEverything(message);
  });
}

test(`[${ZONE}] a list that ends before the window does is not taken as a quiet fortnight`, async (t) => {
  if (skip(t)) return;
  const whole = list.length;
  onPage = (n) => n >= 4 ? Response.json({ data: n === 4 ? list.slice(300, 340).map(wire) : [], meta: { pagination: { total: whole } } }) : undefined;
  await leavesEverything(/page 4 held only 40 of 100/);
});

test(`[${ZONE}] a well-formed answer far below what is stored is refused`, async (t) => {
  if (skip(t)) return;
  list = history(END, 40, 10);             // 140 in the window, against 420 stored
  await leavesEverything(/returned 140 orders .* against 420 already stored/);
});

test(`[${ZONE}] one order out of place does not end the read early`, async (t) => {
  if (skip(t)) return;
  list.splice(99, 0, make("2026-10-01"));  // last on page one
  await run();
  assert.deepEqual(await ledger(), expected(list));
});

// ===================================================== throttling and slowness

test(`[${ZONE}] a throttled spell is waited out and the read continues from the same page`, async (t) => {
  if (skip(t)) return;
  let refusals = 5;                        // outlasts a request's own three attempts
  onPage = (n) => (n === 4 && refusals-- > 0 ? new Response("slow down", { status: 403, headers: { "retry-after": "0" } }) : undefined);
  await run();
  assert.deepEqual([...new Set(pagesServed)], [1, 2, 3, 4, 5, 6], "never back to page one");
  assert.deepEqual(await ledger(), expected(list));
});

test(`[${ZONE}] out of time: the request is abandoned, the rows stay, and the message says where it stopped`, async (t) => {
  if (skip(t)) return;
  onPage = (n, _r, signal) => (n === 4 ? p.hang(signal) : undefined);
  await leavesEverything(/stopped after 3 page\(s\), back to 2026-11-12, .*did not finish within the time allowed.*unchanged/, { readBudgetMs: 400 });
  assert.equal(p.hangingRequests(), 0);
});

test(`[${ZONE}] a refused sign-in is tried once, not retried`, async (t) => {
  if (skip(t)) return;
  (globalThis as { __airthShiprocketToken?: unknown }).__airthShiprocketToken = undefined;
  let logins = 0;
  bridge.provide("apiv2.shiprocket.in", () => { logins += 1; return new Response("{}", { status: 403 }); });
  await assert.rejects(run());
  assert.equal(logins, 1);
  await db.exec("DELETE FROM connector_auth_failures");
});

// ==================================================================== publishing

test(`[${ZONE}] a write that fails leaves whole days, and the next run finishes the job`, async (t) => {
  if (skip(t)) return;
  await stored();
  const before = await rows();
  bridge.failAt(/INSERT INTO order_geo_daily/);
  await assert.rejects(run());
  const after = await rows();
  assert.deepEqual(after.order_geo_daily, before.order_geo_daily, "the map kept its complete previous days");
  assert.deepEqual(await ledger(), expected(list), "the ledger holds complete new ones");
  await run();
  await geographyAgrees();
});

test(`[${ZONE}] a lost reply is reported, never written again`, async (t) => {
  if (skip(t)) return;
  await stored();
  bridge.loseReply("after", /INSERT INTO commerce_daily/);
  await assert.rejects(run());
  assert.equal(bridge.batches.filter((b) => b.some((q) => /INSERT INTO commerce_daily/.test(q))).length, 1);
});

test(`[${ZONE}] Shopify down: filtered days are kept, days Shopify has nothing for are filled, and the run is a failure`, async (t) => {
  if (skip(t)) return;
  await stored();
  await db.exec(`DELETE FROM commerce_daily WHERE date = '${END}' AND source = 'shopify'`);
  const kept = `NOT (source = 'shiprocket' AND date = '${END}')`;
  const before = await rows(kept);
  bridge.provide("airth-test.myshopify.com", () => new Response("down", { status: 400 }));
  await assert.rejects(run(), /read in full \(560 orders\) but Shopify/);
  assert.deepEqual(await rows(kept), before);
  assert.deepEqual(await ledger(END, END), expected(list, END, END), "the stand-in for a day with no Shopify figures");
});

test(`[${ZONE}] two firings at once: the second does nothing and asks Shiprocket for nothing`, async (t) => {
  if (skip(t)) return;
  let second: Awaited<ReturnType<typeof run>> | undefined;
  onPage = async (_n, request) => { if (request === 2) second = await run(); };
  await run();
  assert.equal(second?.skipped, true);
  assert.deepEqual(pagesServed, [1, 2, 3, 4, 5, 6]);
});

test(`[${ZONE}] another sync writing: waits its turn, and if it never comes changes nothing`, async (t) => {
  if (skip(t)) return;
  const held = await acquireLease(SHARED_ROW_LEASE, 5);
  await leavesEverything(/read in full .* another sync was writing/);
  await releaseLease(held!);
  await run();
  assert.deepEqual(await ledger(), expected(list));
});

// ================================================================= independence

test(`[${ZONE}] no other sync calls Shiprocket or touches its rows`, async (t) => {
  if (skip(t)) return;
  await stored();
  const mine = "source = 'shiprocket'";
  const before = await rows(mine);
  onPage = (_n, _r, signal) => p.hang(signal);
  shopifyMode = () => Array.from({ length: 120 }, (_, i) => ({ id: 500 + i, createdAt: `2026-11-${String(6 + (i % 14)).padStart(2, "0")}T05:30:00Z`, channel: "Online Store", total: 100 }));
  const outcome = await syncCommerce(START, END);
  assert.equal(outcome.officialFailed, false);
  assert.ok(outcome.rowsWritten > 0);
  assert.ok(!bridge.calls.some((c) => /shiprocket/.test(c)));
  const after = await rows(mine);
  assert.deepEqual([after.commerce_daily, after.order_geo_daily], [before.commerce_daily, before.order_geo_daily]);
});

test(`[${ZONE}] Shopify down on a page-view refresh: the cities are kept and the refresh is recorded as failed, not fresh`, async (t) => {
  if (skip(t)) return;
  await stored();
  const before = await rows();
  bridge.provide("airth-test.myshopify.com", () => new Response("down", { status: 400 }));
  p.ga4(() => []); p.meta(() => []);
  const { runRefresh } = await import("@/lib/sync/ensure-fresh");
  await assert.rejects(runRefresh(), /Shopify could not be read/);
  const after = await rows();
  assert.deepEqual([after.geo_daily, after.commerce_daily], [before.geo_daily, before.commerce_daily]);
  const fresh = readFileSync(new URL("../lib/sync/ensure-fresh.ts", import.meta.url), "utf8");
  assert.match(fresh, /\.catch\(async \(error\) => \{[\s\S]{0,120}releaseSync\(FRESHNESS_JOB, false, error\)/,
    "a refresh that throws is recorded as failed, which is what raises the dashboard's 'Data is N hours old' notice");
});

// ==================================================================== the route

test(`[${ZONE}] the route: refuses strangers; records ok, failed and skipped as three different things`, async (t) => {
  if (skip(t)) return;
  const { GET, maxDuration } = await import("@/app/api/cron/shiprocket/route");
  const { NextRequest } = await import("next/server");
  const call = (secret = "test-cron-secret") =>
    GET(new NextRequest("http://localhost/api/cron/shiprocket", { headers: { authorization: `Bearer ${secret}` } }));
  list = history(today(), 20, 20);

  assert.equal((await call("wrong")).status, 401);
  assert.equal(pagesServed.length, 0);

  assert.equal((await call()).status, 200);
  onPage = (n) => (n === 2 ? page(2, []) : undefined);
  assert.equal((await call()).status, 500);
  const lease = await acquireLease("shiprocket-sync", 6);
  const busy = await (await call()).json();
  assert.deepEqual([busy.ok, busy.skipped], [false, true]);
  await releaseLease(lease!);

  const runs = (await db.query(`SELECT connector, status, rows_written n, error FROM sync_runs ORDER BY id`)).rows;
  assert.deepEqual(runs.map((r) => [r.connector, r.status, r.n]), [["shiprocket", "ok", 280], ["shiprocket", "failed", 0], ["shiprocket", "skipped", 0]]);
  assert.match(String(runs[1].error), /stopped after 1 page\(s\), back to \d{4}-\d\d-\d\d, before reaching/);

  assert.equal(maxDuration, 300);
  assert.ok(SHIPROCKET_READ_BUDGET_MS + 30_000 + 15_000 <= maxDuration * 1000 - 20_000, "a retry wait, Shopify and the writes still fit");
});

test(`[${ZONE}] every schedule is one firing a day, as the Hobby plan requires, and Shiprocket's are clear of the others' hours`, () => {
  const { crons } = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: Array<{ path: string; schedule: string }> };
  for (const c of crons) assert.match(c.schedule, /^\d{1,2} \d{1,2} \* \* \*$/, `${c.path} ${c.schedule}`);
  const hours = (path: string) => crons.filter((c) => c.path === path).map((c) => Number(c.schedule.split(" ")[1]));
  const mine = hours("/api/cron/shiprocket");
  assert.equal(mine.length, 2);
  // A firing can come up to an hour late.
  for (const other of crons.filter((c) => c.path !== "/api/cron/shiprocket").map((c) => Number(c.schedule.split(" ")[1]))) {
    for (const h of mine) assert.ok(h !== other, `hour ${h}`);
  }
});
