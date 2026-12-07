/**
 * The reliability package of 28 Nov 2026, proven against a real PostgreSQL.
 *
 * The production driver (@neondatabase/serverless) runs unmodified; its HTTP
 * requests are executed by PostgreSQL (PGlite) loaded with lib/db/schema.sql.
 * The platforms are stubs that only answer reads, and any other host fails the
 * test. Every claim below is measured in the tables, byte for byte with
 * synced_at, never inferred from a return value.
 *
 * Concurrency — two sessions at once — is in repair-concurrency.test.ts, which
 * needs a real server; this file is one session and proves semantics.
 */
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { readFile } from "node:fs/promises";
import * as bridge from "./helpers/neon-bridge";
import * as p from "./helpers/providers";

p.testEnvironment();

import { runGuardedRepair, runCommerceBackfill, BACKFILL_COMMERCE_FETCH_BUDGET_MS } from "@/lib/sync/backfill-run";
import { repairScopes, type RepairKind } from "@/lib/sync/repair-guard";
import { syncAds } from "@/lib/sync/ads";
import { syncAnalytics } from "@/lib/sync/analytics";
import { MAX_TRANSACTION_VALUES } from "@/lib/db/upsert";

const ZONE = process.env.TZ ?? "(unset)";
const TODAY = "2026-11-28";
type Db = { exec(s: string): Promise<unknown>; query(t: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
let db: Db;
let unavailable = "";
let A = "", C = "";

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    db = (await new PGlite()) as unknown as Db;
    for (const statement of await bridge.schemaStatements()) await db.exec(statement);
    bridge.install(bridge.pgliteBackend(db as never));
    [A, C] = await Promise.all(["A-backup.sql", "C-rollback.sql"].map((f) => readFile(new URL(`../ops/repair/${f}`, import.meta.url), "utf8")));
  } catch (error) {
    unavailable = error instanceof Error ? error.message : String(error);
  }
});
const skip = (t: { skip(r: string): void }) => (unavailable ? (t.skip(`PGlite unavailable: ${unavailable}`), true) : false);

// ------------------------------------------------------------------ fixtures
const OLD = "2026-11-17 06:00:00+00";
async function seed() {
  await db.exec(`
    DROP TABLE IF EXISTS ops_repair_backup;
    DELETE FROM commerce_daily; DELETE FROM order_geo_daily; DELETE FROM geo_daily; DELETE FROM traffic_daily;
    DELETE FROM sessions_daily; DELETE FROM platform_daily; DELETE FROM campaign_daily; DELETE FROM sync_runs;
    DELETE FROM sync_state; DELETE FROM connector_tokens;
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, synced_at) VALUES
      ('2026-11-12','shopify','fastrr checkout',3,9000,'${OLD}'), ('2026-11-13','shopify','fastrr checkout',1,3000,'${OLD}'),
      ('2026-11-13','shiprocket','',2,7000,'${OLD}'), ('2026-11-14','shiprocket','',2,7680,'${OLD}'),
      ('2026-11-15','shopify','airth fastrr checkout',4,12000,'${OLD}');
    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue, synced_at) VALUES
      ('2026-11-13','shopify','Delhi','New Delhi','110001','fastrr checkout',1,3000,'${OLD}'),
      ('2026-11-13','shiprocket','Delhi','New Delhi','110001','',2,7000,'${OLD}');
    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue, synced_at) VALUES
      ('2026-11-12','Delhi','New Delhi','',6000,0,0,'${OLD}'),
      ('2026-11-13','Delhi','New Delhi','',561,0,0,'${OLD}'),
      ('2026-11-13','Delhi','New Delhi','fastrr checkout',0,1,3000,'${OLD}'),
      ('2026-11-15','Delhi','New Delhi','',6500,0,0,'${OLD}');
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue, synced_at) VALUES
      ('2026-11-13','facebook','paid','diwali','/','',561,0,0,'${OLD}'),
      ('2026-11-13','facebook','paid','diwali','/','fastrr checkout',0,1,3000,'${OLD}');
    INSERT INTO sessions_daily (date, sessions, synced_at) VALUES ('2026-11-12',6162,'${OLD}'),('2026-11-13',561,'${OLD}'),('2026-11-15',6514,'${OLD}');
    INSERT INTO platform_daily (date, platform, account_id, spend, impressions, clicks, synced_at) VALUES
      ('2026-11-12','meta','111',30000,400000,3000,'${OLD}'), ('2026-11-13','meta','111',35000,300000,3000,'${OLD}'),
      ('2026-11-13','google','g1',10,100,1,'${OLD}'), ('2026-11-15','meta','111',30000,420000,2800,'${OLD}');
    INSERT INTO campaign_daily (date, platform, account_id, campaign_id, spend, synced_at) VALUES
      ('2026-11-13','meta','111','c1',35000,'${OLD}'), ('2026-11-15','meta','111','c1',30000,'${OLD}');
  `);
}
const TABLES = ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily", "sessions_daily", "platform_daily", "campaign_daily"];
async function everything(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of TABLES) out[t] = (await db.query(`SELECT to_jsonb(x)::text AS r FROM ${t} x ORDER BY 1`)).rows.map((r) => String(r.r));
  return out;
}
/** The operator's A-backup.sql, verbatim but for its two EDIT-ME lines. */
async function backup(id: string, kind: RepairKind, start: string, end: string) {
  const scopes = Object.fromEntries(repairScopes(kind, start, end).map((s) => [s.table, s.where]));
  await db.exec(A.replace("v_repair text := 'EDIT-ME';", `v_repair text := '${id}';`)
    .replace("scopes jsonb := '{}'::jsonb;", `scopes jsonb := '${JSON.stringify(scopes).replace(/'/g, "''")}'::jsonb;`));
}
const rollback = (id: string) => db.exec(C.replace("v_repair text := 'EDIT-ME';", `v_repair text := '${id}';`));
const sealed = async (id: string) =>
  (await db.query(`SELECT table_name, sealed_by IS NOT NULL AS sealed, after_fp <> before_fp AS changed FROM ops_repair_backup WHERE repair_id = $1 ORDER BY 1`, [id])).rows;

const META: p.MetaDay[] = [
  { date: "2026-11-13", account: "111", spend: 42683.46, impressions: 461718, clicks: 4266, ads: [{ id: "a1", spend: 30000 }, { id: "a2", spend: 12683.46 }] },
  { date: "2026-11-13", account: "222", spend: 9880.32, impressions: 30133, clicks: 962 },
  { date: "2026-11-14", account: "111", spend: 41303.34, impressions: 448578, clicks: 3897 },
  { date: "2026-11-14", account: "222", spend: 11064.16, impressions: 33884, clicks: 1111 },
];
const ORDERS: p.TestOrder[] = [
  { id: 1301, createdAt: "2026-11-13T05:30:00Z", channel: "airth fastrr checkout", total: 4000, utm: { source: "facebook", medium: "paid", campaign: "diwali" } },
  { id: 1302, createdAt: "2026-11-13T06:30:00Z", channel: "Online Store", total: 1500 },
  { id: 1401, createdAt: "2026-11-14T05:30:00Z", channel: "airth fastrr checkout", total: 3840, utm: { source: "facebook", medium: "paid", campaign: "diwali" } },
  { id: 1402, createdAt: "2026-11-14T06:30:00Z", channel: "AIRTH Admin Dashboard", total: 50000, utm: { source: "facebook", medium: "paid", campaign: "diwali" } },
];
const GA4: p.Ga4Day[] = [
  { date: "2026-11-13", sessions: 6380, places: [["Delhi", "New Delhi", 4000], ["Maharashtra", "Mumbai", 2380]] },
  { date: "2026-11-14", sessions: 6200, places: [["Delhi", "New Delhi", 3900], ["Karnataka", "Bengaluru", 2300]] },
];

let metaDays: () => p.MetaDay[] | Error;
let metaBehaviour: () => p.MetaBehaviour;
let orders: () => p.TestOrder[] | "hang";
let ga4Days: () => p.Ga4Day[];
let ga4Behaviour: () => p.Ga4Behaviour;
let shiprocketMode: () => "hang" | "ok";
beforeEach(() => {
  bridge.clearHooks();
  bridge.resetProviders();
  metaDays = () => META; metaBehaviour = () => ({}); orders = () => ORDERS; ga4Days = () => GA4; ga4Behaviour = () => ({}); shiprocketMode = () => "hang";
  p.shopify(() => orders()); p.meta(() => metaDays(), () => metaBehaviour()); p.ga4(() => ga4Days(), () => ga4Behaviour()); p.shiprocket(() => shiprocketMode());
});
const repair = (kind: RepairKind, id: string, start = "2026-11-13", end = "2026-11-14", token?: string) =>
  runGuardedRepair(kind, start, end, id, { today: TODAY, token, fetchBudgetMs: 1_500 });

// ===================================================================== Meta

test(`[${ZONE}] Meta repair: 13–14 Nov replaced in ONE transaction, attribution recomputed, nothing else touched, backup sealed`, async (t) => {
  if (skip(t)) return;
  await seed();
  const before = await everything();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const report = await repair("ads", "meta-13-14");
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.equal(report.body.outcome, "committed");

  const rows = (await db.query(`SELECT to_char(date,'YYYY-MM-DD') d, account_id, spend::float s, impressions::int i, clicks::int c, verified_orders::int o, round(verified_revenue::numeric, 2)::float r
                                  FROM platform_daily WHERE platform='meta' AND date BETWEEN '2026-11-13' AND '2026-11-14' ORDER BY 1,2`)).rows;
  assert.deepEqual(rows.map((r) => [r.d, r.account_id, r.s, r.i, r.c]), [
    ["2026-11-13", "111", 42683.46, 461718, 4266], ["2026-11-13", "222", 9880.32, 30133, 962],
    ["2026-11-14", "111", 41303.34, 448578, 3897], ["2026-11-14", "222", 11064.16, 33884, 1111],
  ]);
  // Attribution under the approved channels: the Fastrr order counts, the admin-tool order never does.
  const verified13 = rows.filter((r) => r.d === "2026-11-13").reduce((s, r) => s + Number(r.r), 0);
  const verified14 = rows.filter((r) => r.d === "2026-11-14").reduce((s, r) => s + Number(r.r), 0);
  assert.ok(Math.abs(verified13 - 4000) < 0.05 && Math.abs(verified14 - 3840) < 0.05, `${verified13} / ${verified14}`);

  const metaTx = bridge.batches.filter((b) => b.some((q) => /INSERT INTO platform_daily/.test(q)));
  assert.equal(metaTx.length, 1, "one transaction");
  assert.ok(metaTx[0].some((q) => /INSERT INTO campaign_daily/.test(q)), "both tables in it");
  assert.match(metaTx[0][0], /lock_timeout/); assert.match(metaTx[0][1], /^LOCK TABLE platform_daily, campaign_daily IN SHARE ROW EXCLUSIVE MODE$/);
  assert.match(metaTx[0][2], /^DO \$guard\$/); assert.match(metaTx[0].at(-1)!, /^DO \$seal\$/);

  const after = await everything();
  const outside = (rows: string[]) => rows.filter((r) => !(/"platform": "meta"/.test(r) && /"date": "2026-11-1[34]"/.test(r)));
  assert.deepEqual(outside(after.platform_daily), outside(before.platform_daily), "Google and 12/15 Nov unchanged");
  assert.deepEqual(outside(after.campaign_daily), outside(before.campaign_daily));
  for (const table of ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily", "sessions_daily"]) assert.deepEqual(after[table], before[table], table);
  assert.deepEqual(await sealed("meta-13-14"), [
    { table_name: "campaign_daily", sealed: true, changed: true }, { table_name: "platform_daily", sealed: true, changed: true },
  ]);
  assert.ok(!bridge.calls.some((c) => /shiprocket/.test(c)), "a Meta repair never calls Shiprocket");
});

for (const [label, arrange, problem] of [
  // A day missing from the daily answer that Meta's own range total still counts is lost, not quiet.
  ["a date is missing from the daily answer but in Meta's total", () => { metaBehaviour = () => ({ dailyOmits: ["2026-11-14"] }); },
    /account 111: the daily rows add up to 42683\.46 \/ 461718 impressions \/ 4266 clicks, but Meta's total for 2026-11-13\.\.2026-11-14 is 83986\.80 \/ 910296 \/ 8163/],
  ["the ads do not add up to the account", () => { metaDays = () => META.map((d) => d.account === "222" && d.date === "2026-11-13" ? { ...d, ads: [{ id: "x", spend: 9000 }] } : d); }, /account 222 spent 9880\.32 but its ads add up to 9000\.00/],
  ["the ads' impressions do not add up to the account's", () => { metaDays = () => META.map((d) => d.account === "222" && d.date === "2026-11-14" ? { ...d, ads: [{ id: "x", spend: d.spend, impressions: 33883, clicks: 1111 }] } : d); },
    /2026-11-14: account 222 had 33884 impressions \/ 1111 clicks but its ads add up to 33883 \/ 1111/],
  ["Meta answers with an error", () => { metaDays = () => new Error("(#17) User request limit reached"); }, /Meta could not be read/],
  ["Meta answers without a data list", () => { metaBehaviour = () => ({ noDataList: true }); }, /Meta could not be read — Meta answered act_\d+ .* without a data list/],
  ["Meta's pages never end", () => { metaBehaviour = () => ({ endlessPages: true }); }, /Meta could not be read — Meta had more than 100 pages .* the answer is incomplete/],
  ["Meta reports no delivery at all for the range", () => { metaDays = () => []; }, /Meta reported no delivery at all for 2026-11-13\.\.2026-11-14; an entirely empty answer is not accepted as zero/],
  ["Shopify attribution cannot be read", () => { p.shopify(() => { throw new Error("upstream down"); }); }, /Shopify attribution could not be read/],
] as const) {
  test(`[${ZONE}] Meta repair refused when ${label}: nothing written, backup unsealed`, async (t) => {
    if (skip(t)) return;
    await seed();
    await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
    (arrange as () => void)();
    const before = await everything();
    const report = await repair("ads", "meta-13-14");
    assert.equal(report.status, 422, JSON.stringify(report.body));
    assert.equal(report.body.outcome, "refused");
    assert.match(String(report.body.error), problem as RegExp);
    assert.deepEqual(await everything(), before);
    assert.ok((await sealed("meta-13-14")).every((r) => r.sealed === false));
  });
}

test(`[${ZONE}] Meta repair: a day without delivery, confirmed by Meta's own total, is accepted; a zero-spend day's impression is kept`, async (t) => {
  if (skip(t)) return;
  await seed();
  // 13 Nov: account 222 spent nothing but showed one impression (as on 3 Jul 2024).
  // 14 Nov: neither account delivered, so Meta returns no row for it at all.
  metaDays = () => [
    META[0],
    { date: "2026-11-13", account: "222", spend: 0, impressions: 1, clicks: 0 },
  ];
  const before = await everything();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const report = await repair("ads", "meta-13-14");
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.equal(report.body.outcome, "committed");

  const rows = (await db.query(`SELECT to_char(date,'YYYY-MM-DD') d, account_id, spend::float s, impressions::int i, clicks::int c, verified_orders::int o, round(verified_revenue::numeric, 2)::float r
                                  FROM platform_daily WHERE platform='meta' AND date BETWEEN '2026-11-13' AND '2026-11-14' ORDER BY 1,2`)).rows;
  assert.deepEqual(rows.map((r) => [r.d, r.account_id, r.s, r.i, r.c, r.o, r.r]), [
    // Attribution logic unchanged: the day's verified revenue follows spend, so the zero-spend account gets none.
    ["2026-11-13", "111", 42683.46, 461718, 4266, 1, 4000], ["2026-11-13", "222", 0, 1, 0, 0, 0],
  ]);
  const ads = (await db.query(`SELECT to_char(date,'YYYY-MM-DD') d, account_id, ad_id, spend::float s, impressions::int i FROM campaign_daily
                                 WHERE platform='meta' AND date BETWEEN '2026-11-13' AND '2026-11-14' ORDER BY 1,2,3`)).rows;
  assert.deepEqual(ads.map((r) => [r.d, r.account_id, r.ad_id, r.s, r.i]), [
    ["2026-11-13", "111", "a1", 30000, 230859], ["2026-11-13", "111", "a2", 12683.46, 230859], ["2026-11-13", "222", "a1", 0, 1],
  ]);
  // Meta's total was asked for separately, once per account, over the whole range.
  assert.deepEqual(p.metaRequests.filter((r) => r.timeIncrement === "all_days").map((r) => [r.account, r.level]).sort(), [["111", "account"], ["222", "account"]]);

  const after = await everything();
  const outside = (rows: string[]) => rows.filter((r) => !(/"platform": "meta"/.test(r) && /"date": "2026-11-1[34]"/.test(r)));
  assert.deepEqual(outside(after.platform_daily), outside(before.platform_daily), "Google and 12/15 Nov unchanged");
  assert.deepEqual(outside(after.campaign_daily), outside(before.campaign_daily));
  for (const table of ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily", "sessions_daily"]) assert.deepEqual(after[table], before[table], table);
  assert.deepEqual(await sealed("meta-13-14"), [
    { table_name: "campaign_daily", sealed: true, changed: true }, { table_name: "platform_daily", sealed: true, changed: true },
  ]);
});

test(`[${ZONE}] the scheduled Meta sync is unchanged: no range total is asked for, and an answer without a data list still reads as empty`, async (t) => {
  if (skip(t)) return;
  await seed();
  await syncAds("2026-11-13", "2026-11-14");
  assert.ok(p.metaRequests.length > 0);
  assert.ok(p.metaRequests.every((r) => r.timeIncrement === "1"), "only daily rows are read");
  metaBehaviour = () => ({ noDataList: true });
  const result = await syncAds("2026-11-13", "2026-11-14");
  assert.ok(!result.platforms.some((x) => x.platform === "meta" && /data list/.test(x.error ?? "")), JSON.stringify(result));
});

test(`[${ZONE}] Meta repair: Postgres failing at the LAST insert leaves both tables exactly as they were`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const before = await everything();
  bridge.failAt(/^INSERT INTO campaign_daily/);
  const report = await repair("ads", "meta-13-14");
  assert.equal(report.body.outcome, "refused", JSON.stringify(report.body));
  assert.match(String(report.body.error), /Nothing was written/);
  assert.deepEqual(await everything(), before, "the platform_daily delete and insert before it were rolled back too");
});

test(`[${ZONE}] Meta repair: reply lost AFTER commit → UNKNOWN, rows present, sealed, never retried`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  bridge.loseReply("after", /^DO \$seal\$/);
  const report = await repair("ads", "meta-13-14");
  assert.equal(report.status, 502);
  assert.equal(report.body.outcome, "unknown");
  assert.match(String(report.body.error), /UNKNOWN WRITE OUTCOME[\s\S]*platform_daily written[\s\S]*Do not retry/);
  assert.equal(bridge.batches.filter((b) => b.some((q) => /INSERT INTO platform_daily/.test(q))).length, 1, "sent once, not retried");
  assert.equal((await db.query(`SELECT count(*)::int n FROM platform_daily WHERE platform='meta' AND date BETWEEN '2026-11-13' AND '2026-11-14'`)).rows[0].n, 4);
});

test(`[${ZONE}] Meta repair: reply lost BEFORE it ran → UNKNOWN, rows untouched, state says unchanged`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const before = await everything();
  bridge.loseReply("before", /^DO \$seal\$/);
  const report = await repair("ads", "meta-13-14");
  assert.equal(report.body.outcome, "unknown");
  assert.match(String(report.body.error), /platform_daily unchanged/);
  assert.deepEqual(await everything(), before);
});

// ==================================================================== guard

test(`[${ZONE}] guard: a row changed after the backup → refused, the newer row stands`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  await db.exec(`UPDATE platform_daily SET spend = 35001 WHERE platform='meta' AND date='2026-11-13'`);
  const before = await everything();
  const report = await repair("ads", "meta-13-14");
  assert.equal(report.status, 422);
  assert.match(String(report.body.error), /REPAIR GUARD: platform_daily changed after the backup was taken/);
  assert.deepEqual(await everything(), before);
});

test(`[${ZONE}] guard: a backup is used once — a second run is refused`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  assert.equal((await repair("ads", "meta-13-14")).status, 200);
  const before = await everything();
  const again = await repair("ads", "meta-13-14");
  assert.equal(again.status, 422);
  assert.match(String(again.body.error), /already used by repair run/);
  assert.deepEqual(await everything(), before);
});

test(`[${ZONE}] guard: no backup table, or a backup of another range, is refused`, async (t) => {
  if (skip(t)) return;
  await seed();
  const none = await repair("ads", "meta-13-14");
  assert.equal(none.status, 422);
  assert.match(String(none.body.error), /no exact-row backup table/);
  await backup("meta-13-13", "ads", "2026-11-13", "2026-11-13");
  const before = await everything();
  const wrong = await repair("ads", "meta-13-13");
  assert.equal(wrong.status, 422);
  assert.match(String(wrong.body.error), /covers \[date BETWEEN '2026-11-13' AND '2026-11-13'.*this repair writes \[date BETWEEN '2026-11-13' AND '2026-11-14'/);
  assert.deepEqual(await everything(), before);
});

test(`[${ZONE}] repair requests: too recent, or no valid backup id, are refused before anything runs`, async (t) => {
  if (skip(t)) return;
  await seed();
  const recent = await runGuardedRepair("ads", "2026-11-24", "2026-11-26", "meta-x", { today: TODAY });
  assert.equal(recent.status, 400);
  assert.match(String(recent.body.error), /must end on or before 2026-11-25/);
  const bad = await runGuardedRepair("ads", "2026-11-13", "2026-11-14", "Robert'); DROP TABLE x;--", { today: TODAY });
  assert.equal(bad.status, 400);
  assert.equal(bridge.calls.length, 0, "nothing was fetched or written");
});

test(`[${ZONE}] the operator file documents exactly the scopes the code enforces`, async () => {
  for (const [kind, start, end] of [["commerce", "2026-11-13", "2026-11-14"], ["ads", "2026-11-13", "2026-11-24"], ["analytics", "2026-11-13", "2026-11-14"], ["analytics", "2026-11-17", "2026-11-24"]] as const) {
    for (const scope of repairScopes(kind, start, end)) {
      assert.ok(A.includes(`"${scope.table}":`) && A.includes(scope.where.replace(/'/g, "''")), `${kind} ${scope.table}: ${scope.where}`);
    }
  }
});

// ====================================================================== GA4

test(`[${ZONE}] GA4 repair: three tables in ONE transaction, read back date by date, commerce halves untouched`, async (t) => {
  if (skip(t)) return;
  await seed();
  const before = await everything();
  await backup("ga4-13-14", "analytics", "2026-11-13", "2026-11-14");
  const report = await repair("analytics", "ga4-13-14");
  assert.equal(report.status, 200, JSON.stringify(report.body));
  const tx = bridge.batches.filter((b) => b.some((q) => /INSERT INTO sessions_daily/.test(q)));
  assert.equal(tx.length, 1);
  assert.ok(tx[0].some((q) => /INSERT INTO geo_daily/.test(q)) && tx[0].some((q) => /INSERT INTO traffic_daily/.test(q)));
  const daily = (await db.query(`SELECT to_char(date,'YYYY-MM-DD') d, sessions::int s FROM sessions_daily ORDER BY 1`)).rows;
  assert.deepEqual(daily, [{ d: "2026-11-12", s: 6162 }, { d: "2026-11-13", s: 6380 }, { d: "2026-11-14", s: 6200 }, { d: "2026-11-15", s: 6514 }]);
  const after = await everything();
  const commerceHalf = (rows: string[]) => rows.filter((r) => !/"channel": ""/.test(r));
  assert.deepEqual(commerceHalf(after.geo_daily), commerceHalf(before.geo_daily));
  assert.deepEqual(commerceHalf(after.traffic_daily), commerceHalf(before.traffic_daily));
  const outside = (rows: string[]) => rows.filter((r) => !/"date": "2026-11-1[34]"/.test(r));
  assert.deepEqual(outside(after.geo_daily), outside(before.geo_daily), "12 and 15 Nov untouched");
  for (const table of ["commerce_daily", "order_geo_daily", "platform_daily", "campaign_daily"]) assert.deepEqual(after[table], before[table], table);
});

test(`[${ZONE}] GA4 repair: "Asia/Calcutta", GA4's own name for India's zone, is accepted`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("ga4-13-14", "analytics", "2026-11-13", "2026-11-14");
  ga4Behaviour = () => ({ timeZone: "Asia/Calcutta" });
  const report = await repair("analytics", "ga4-13-14");
  assert.equal(report.status, 200, JSON.stringify(report.body));
});

for (const [label, arrange, problem] of [
  ["GA4 reports in another timezone", () => { ga4Behaviour = () => ({ timeZone: "America/Los_Angeles" }); }, /timezone America\/Los_Angeles, not Asia\/Kolkata/],
  ["GA4 thresholds the report", () => { ga4Behaviour = () => ({ thresholded: true }); }, /subject to GA4 thresholding/],
  ["GA4 folds rows into (other)", () => { ga4Behaviour = () => ({ otherRow: true }); }, /folded rows into "\(other\)"/],
  ["a date is missing", () => { ga4Days = () => GA4.slice(0, 1); }, /2026-11-14: no daily sessions returned/],
  ["the geography report fails", () => { ga4Behaviour = () => ({ fail: "geography" }); }, /the geography report failed/],
  ["the geography report is truncated", () => { ga4Days = () => GA4.map((d) => d.date === "2026-11-14" ? { ...d, places: [["Delhi", "New Delhi", 100]] } : d); }, /2026-11-14: geography sums to 100 sessions against 6200 daily/],
] as const) {
  test(`[${ZONE}] GA4 repair refused when ${label}: nothing written`, async (t) => {
    if (skip(t)) return;
    await seed();
    await backup("ga4-13-14", "analytics", "2026-11-13", "2026-11-14");
    (arrange as () => void)();
    const before = await everything();
    const report = await repair("analytics", "ga4-13-14");
    assert.equal(report.status, 422, JSON.stringify(report.body));
    assert.match(String(report.body.error), problem as RegExp);
    assert.deepEqual(await everything(), before);
  });
}

test(`[${ZONE}] GA4 repair: Postgres failing at the very last statement undoes all three tables`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("ga4-13-14", "analytics", "2026-11-13", "2026-11-14");
  const before = await everything();
  bridge.failAt(/^DO \$seal\$/);
  const report = await repair("analytics", "ga4-13-14");
  assert.equal(report.body.outcome, "refused", JSON.stringify(report.body));
  assert.deepEqual(await everything(), before);
});

test(`[${ZONE}] a range too large for one transaction is refused whole, before anything is sent`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("ga4-13-14", "analytics", "2026-11-13", "2026-11-14");
  const many = Math.ceil(MAX_TRANSACTION_VALUES / 5 / 2) + 10;
  ga4Days = () => GA4.map((d) => ({ ...d, places: Array.from({ length: many }, (_, i) => ["State", `City ${i}`, 1] as [string, string, number]).concat([["Delhi", "New Delhi", d.sessions]]) }));
  const before = await everything();
  const report = await repair("analytics", "ga4-13-14");
  assert.equal(report.body.outcome, "refused", JSON.stringify(report.body).slice(0, 400));
  assert.match(String(report.body.error), /refused before writing anything.*Use a shorter range/);
  assert.equal(bridge.batches.filter((b) => b.some((q) => /INSERT INTO sessions_daily/.test(q))).length, 0, "never sent");
  assert.deepEqual(await everything(), before);
});

// ================================================================= commerce

test(`[${ZONE}] commerce backfill: Shopify written, Shiprocket never called and its rows untouched`, async (t) => {
  if (skip(t)) return;
  await seed();
  const outcome = await runCommerceBackfill("2026-11-13", "2026-11-14", { fetchBudgetMs: 1_500 });
  assert.ok(!bridge.calls.some((c) => /shiprocket/.test(c)), "a slow Shiprocket cannot hold a backfill: it is not asked");
  assert.equal(outcome.officialFailed, false);
  const ledger = (await db.query(`SELECT to_char(date,'YYYY-MM-DD') d, channel, orders::int o FROM commerce_daily WHERE source='shopify' AND date BETWEEN '2026-11-13' AND '2026-11-14' ORDER BY 1,2`)).rows;
  assert.deepEqual(ledger, [
    { d: "2026-11-13", channel: "airth fastrr checkout", o: 1 }, { d: "2026-11-13", channel: "online store", o: 1 },
    { d: "2026-11-14", channel: "airth admin dashboard", o: 1 }, { d: "2026-11-14", channel: "airth fastrr checkout", o: 1 },
  ]);
  const shiprocketRows = (await db.query(`SELECT count(*)::int n FROM commerce_daily WHERE source='shiprocket' AND date BETWEEN '2026-11-13' AND '2026-11-14'`)).rows[0].n;
  assert.equal(shiprocketRows, 2, "Shiprocket's stored rows were not cleared");
  const runs = (await db.query(`SELECT connector, status FROM sync_runs ORDER BY id`)).rows;
  assert.deepEqual(runs.map((r) => [r.connector, r.status]), [["backfill:commerce", "ok"]]);
  assert.equal(BACKFILL_COMMERCE_FETCH_BUDGET_MS, 30_000, "the same 60 − 6 − 24 the scheduled run uses");
});

test(`[${ZONE}] Shopify repair: four tables guarded and sealed, Shiprocket never called and its rows untouched`, async (t) => {
  if (skip(t)) return;
  await seed();
  const before = await everything();
  await backup("shopify-13-14", "commerce", "2026-11-13", "2026-11-14");
  const report = await repair("commerce", "shopify-13-14");
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.ok(!bridge.calls.some((c) => /shiprocket/.test(c)), "Shiprocket was not fetched");
  const after = await everything();
  const shiprocket = (rows: string[]) => rows.filter((r) => /"source": "shiprocket"/.test(r));
  assert.deepEqual(shiprocket(after.commerce_daily), shiprocket(before.commerce_daily));
  assert.deepEqual(shiprocket(after.order_geo_daily), shiprocket(before.order_geo_daily));
  const ga4Half = (rows: string[]) => rows.filter((r) => /"channel": ""/.test(r));
  assert.deepEqual(ga4Half(after.geo_daily), ga4Half(before.geo_daily));
  assert.deepEqual(ga4Half(after.traffic_daily), ga4Half(before.traffic_daily));
  for (const table of ["sessions_daily", "platform_daily", "campaign_daily"]) assert.deepEqual(after[table], before[table], table);
  const guarded = bridge.batches.filter((b) => b.some((q) => /^DO \$guard\$/.test(q)));
  assert.ok(guarded.length >= 4 && guarded.every((b) => /^DO \$seal\$/.test(b.at(-1)!)), "every write transaction guarded and sealed");
  assert.ok(bridge.batches.filter((b) => b.some((q) => /^(INSERT|DELETE|UPDATE)/.test(q))).every((b) => b.some((q) => /^DO \$guard\$/.test(q))), "no unguarded write");
});

test(`[${ZONE}] Shopify repair stopped part-way is reported PARTIAL with every committed table named — and rolls back exactly`, async (t) => {
  if (skip(t)) return;
  await seed();
  const original = await everything();
  await backup("shopify-13-14", "commerce", "2026-11-13", "2026-11-14");
  bridge.failAt(/^INSERT INTO geo_daily/);
  const report = await repair("commerce", "shopify-13-14");
  assert.equal(report.body.outcome, "partial", JSON.stringify(report.body));
  assert.match(String(report.body.error), /PARTIAL REPAIR[\s\S]*Committed: commerce_daily\.[\s\S]*NOT reconciled/);
  await rollback("shopify-13-14");
  assert.deepEqual(await everything(), original, "C-rollback restores exactly what the backup held");
});

// ========================================================= scheduled paths

test(`[${ZONE}] scheduled GA4: a failed report still writes the others — together, in one transaction`, async (t) => {
  if (skip(t)) return;
  await seed();
  ga4Behaviour = () => ({ fail: "geography" });
  const result = await syncAnalytics("2026-11-13", "2026-11-14");
  assert.match(result.warnings.join(" "), /GA4 geography/);
  assert.equal(bridge.batches.length, 1);
  assert.equal((await db.query(`SELECT sessions::int s FROM sessions_daily WHERE date='2026-11-14'`)).rows[0].s, 6200);
  assert.equal((await db.query(`SELECT sessions::int s FROM geo_daily WHERE date='2026-11-13' AND channel=''`)).rows[0].s, 561, "geography left as it was");
});

test(`[${ZONE}] scheduled GA4 and Meta: an empty answer over stored rows is kept, not written as zero`, async (t) => {
  if (skip(t)) return;
  await seed();
  ga4Days = () => GA4.map((d) => ({ ...d, places: [] }));
  metaDays = () => [];
  const before = await everything();
  const ga = await syncAnalytics("2026-11-13", "2026-11-13");
  assert.match(ga.warnings.join(" "), /geography returned nothing .* left unchanged/);
  const ads = await syncAds("2026-11-13", "2026-11-13");
  assert.match(String(ads.platforms.find((x) => x.platform === "meta")?.error), /returned nothing .* left as they are/);
  const after = await everything();
  assert.deepEqual(after.geo_daily, before.geo_daily);
  assert.deepEqual(after.platform_daily, before.platform_daily);
});

test(`[${ZONE}] scheduled Meta: a failed write leaves the range as it was and is reported, not thrown`, async (t) => {
  if (skip(t)) return;
  await seed();
  const before = await everything();
  bridge.failAt(/^INSERT INTO campaign_daily/);
  const ads = await syncAds("2026-11-13", "2026-11-14");
  assert.match(String(ads.platforms.find((x) => x.platform === "meta")?.error), /injected failure/);
  assert.deepEqual(await everything(), before);
});
