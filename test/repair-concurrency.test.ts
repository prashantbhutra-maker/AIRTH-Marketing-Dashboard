/**
 * Repairs under REAL concurrency: independent PostgreSQL sessions at once.
 *
 * The application runs through the production driver as always; here each of
 * its HTTP requests is executed on its own session from a pool on a real
 * PostgreSQL server — as Neon does — while a second, independent connection
 * plays "another sync" or "the operator". Locks, waits and timeouts are the
 * server's own, observed rather than assumed.
 *
 * Needs a disposable local server:
 *   AIRTH_TEST_PG_URL=postgres://user@localhost:5432/postgres
 * Skips without it. It creates a database of its own, never touches any
 * other, and refuses any host that is not this machine.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import * as bridge from "./helpers/neon-bridge";
import * as p from "./helpers/providers";

p.testEnvironment();

import { runGuardedRepair } from "@/lib/sync/backfill-run";
import { repairScopes, type RepairKind } from "@/lib/sync/repair-guard";
import { syncAds } from "@/lib/sync/ads";
import { syncAnalytics } from "@/lib/sync/analytics";
import { syncCommerce } from "@/lib/sync/commerce";

const ZONE = process.env.TZ ?? "(unset)";
const TODAY = "2026-11-28";
const ADMIN = process.env.AIRTH_TEST_PG_URL ?? "";
let reason = "";
if (!ADMIN) reason = "AIRTH_TEST_PG_URL is not set";
else if (!/^postgres(ql)?:\/\/[^@/]*@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(ADMIN)) reason = "AIRTH_TEST_PG_URL must point at this machine";

const DBNAME = `airth_c1_${randomUUID().slice(0, 8)}`;
let pool: pg.Pool;
let A = "", C = "";
const url = () => ADMIN.replace(/\/[^/?]*(\?|$)/, `/${DBNAME}$1`);
const session = async () => { const c = new pg.Client({ connectionString: url() }); await c.connect(); return c; };

before(async () => {
  if (reason) return;
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DBNAME}`);
  await admin.end();
  pool = new pg.Pool({ connectionString: url(), max: 8 });
  const c = await pool.connect();
  for (const statement of await bridge.schemaStatements()) await c.query(statement);
  c.release();
  bridge.install(bridge.pgBackend(pool as never));
  [A, C] = await Promise.all(["A-backup.sql", "C-rollback.sql"].map((f) => readFile(new URL(`../ops/repair/${f}`, import.meta.url), "utf8")));
});
after(async () => {
  if (reason) return;
  await pool.end();
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DBNAME} WITH (FORCE)`);
  await admin.end();
});
const skip = (t: { skip(r: string): void }) => (reason ? (t.skip(reason), true) : false);

const OLD = "2026-11-17 06:00:00+00";
async function seed() {
  const c = await session();
  await c.query(`
    DROP TABLE IF EXISTS ops_repair_backup;
    DELETE FROM commerce_daily; DELETE FROM order_geo_daily; DELETE FROM geo_daily; DELETE FROM traffic_daily;
    DELETE FROM sessions_daily; DELETE FROM platform_daily; DELETE FROM campaign_daily; DELETE FROM sync_runs; DELETE FROM sync_state;
    INSERT INTO geo_daily (date, state, city, channel, sessions, synced_at) VALUES ('2026-11-13','Delhi','New Delhi','',561,'${OLD}');
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, synced_at) VALUES ('2026-11-13','facebook','paid','diwali','/','',561,'${OLD}');
    INSERT INTO sessions_daily (date, sessions, synced_at) VALUES ('2026-11-13',561,'${OLD}');
    INSERT INTO platform_daily (date, platform, account_id, spend, impressions, clicks, synced_at) VALUES
      ('2026-11-13','meta','111',35000,300000,3000,'${OLD}'), ('2026-11-26','meta','111',27485.01,328147,2479,'${OLD}');
  `);
  await c.end();
}
async function backup(id: string, kind: RepairKind, start: string, end: string) {
  const scopes = Object.fromEntries(repairScopes(kind, start, end).map((s) => [s.table, s.where]));
  const c = await session();
  await c.query(A.replace("v_repair text := 'EDIT-ME';", `v_repair text := '${id}';`)
    .replace("scopes jsonb := '{}'::jsonb;", `scopes jsonb := '${JSON.stringify(scopes).replace(/'/g, "''")}'::jsonb;`));
  await c.end();
}
const rollbackSql = (id: string) => C.replace("v_repair text := 'EDIT-ME';", `v_repair text := '${id}';`);
const read = async (text: string) => { const c = await session(); try { return (await c.query(text)).rows; } finally { await c.end(); } };
const metaRows = () => read(`SELECT to_char(date,'YYYY-MM-DD') d, account_id a, spend::float s FROM platform_daily WHERE platform='meta' ORDER BY 1,2`);

const META: p.MetaDay[] = [
  { date: "2026-11-13", account: "111", spend: 42683.46, impressions: 461718, clicks: 4266 },
  { date: "2026-11-13", account: "222", spend: 9880.32, impressions: 30133, clicks: 962 },
  { date: "2026-11-14", account: "111", spend: 41303.34, impressions: 448578, clicks: 3897 },
  { date: "2026-11-14", account: "222", spend: 11064.16, impressions: 33884, clicks: 1111 },
  { date: "2026-11-25", account: "111", spend: 25976.25, impressions: 327936, clicks: 2286 },
  { date: "2026-11-26", account: "111", spend: 27485.01, impressions: 328147, clicks: 2479 },
  { date: "2026-11-27", account: "111", spend: 24909.01, impressions: 318755, clicks: 2198 },
];
const GA4: p.Ga4Day[] = [{ date: "2026-11-13", sessions: 6380 }, { date: "2026-11-14", sessions: 6200 }];
beforeEach(() => {
  bridge.clearHooks();
  bridge.resetProviders();
  p.shopify(() => [{ id: 1, createdAt: "2026-11-13T05:30:00Z", channel: "airth fastrr checkout", total: 4000, utm: { source: "facebook", medium: "paid", campaign: "x" } }]);
  p.meta(() => META);
  p.ga4(() => GA4);
  p.shiprocket(() => "hang");
});
const repair = (kind: RepairKind, id: string) => runGuardedRepair(kind, "2026-11-13", "2026-11-14", id, { today: TODAY });

// ---------------------------------------------------------------- scenario 1
test(`[${ZONE}] 1. a dashboard refresh during a repair: the refresh waits for the repair's lock, then commits; both survive`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const held = bridge.pauseAt(/^DO \$seal\$/);           // the repair, its write done, not yet committed
  const repairing = repair("ads", "meta-13-14");
  await held.reached;

  let refreshDone = 0;
  const refresh = syncAds("2026-11-25", "2026-11-27").then((r) => { refreshDone = Date.now(); return r; });
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(refreshDone, 0, "the refresh is blocked by the repair's table lock, not interleaved with it");
  const waiting = await read(`SELECT count(*)::int n FROM pg_locks WHERE NOT granted AND relation = 'platform_daily'::regclass`);
  assert.ok(waiting[0].n >= 1, "Postgres shows the refresh waiting on platform_daily");

  const released = Date.now();
  held.release();
  const [report, refreshed] = await Promise.all([repairing, refresh]);
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.ok(refreshDone >= released, "the refresh committed only after the repair");
  assert.ok(!refreshed.platforms.some((x) => x.error), JSON.stringify(refreshed.platforms));
  const rows = await metaRows();
  assert.deepEqual(rows.map((r) => [r.d, r.a, r.s]), [
    ["2026-11-13", "111", 42683.46], ["2026-11-13", "222", 9880.32], ["2026-11-14", "111", 41303.34], ["2026-11-14", "222", 11064.16],
    ["2026-11-25", "111", 25976.25], ["2026-11-26", "111", 27485.01], ["2026-11-27", "111", 24909.01],
  ], "the repair's dates and the refresh's dates are both as written");
});

test(`[${ZONE}] 1b. a GA4 or commerce refresh during a GA4 repair is skipped by the shared lease, writing nothing`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("ga4-13-14", "analytics", "2026-11-13", "2026-11-14");
  const held = bridge.pauseAt(/^DO \$seal\$/);
  const repairing = repair("analytics", "ga4-13-14");
  await held.reached;
  const [ga, commerce] = await Promise.all([syncAnalytics("2026-11-25", "2026-11-27"), syncCommerce("2026-11-25", "2026-11-27")]);
  assert.equal(ga.skipped, true);
  assert.equal(commerce.skipped, true);
  held.release();
  assert.equal((await repairing).status, 200);
});

// ---------------------------------------------------------------- scenario 2
test(`[${ZONE}] 2. data changed by another session after the backup, before the repair: refused, the change stands`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const other = await session();
  await other.query(`UPDATE platform_daily SET spend = 35001 WHERE platform='meta' AND date='2026-11-13'`);
  await other.end();
  const report = await repair("ads", "meta-13-14");
  assert.equal(report.status, 422);
  assert.match(String(report.body.error), /changed after the backup was taken/);
  assert.deepEqual((await metaRows()).map((r) => r.s), [35001, 27485.01]);
});

test(`[${ZONE}] 2b. a change still in flight when the repair starts: the repair waits, then sees it and refuses`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const other = await session();
  await other.query("BEGIN");
  await other.query(`UPDATE platform_daily SET spend = 35002 WHERE platform='meta' AND date='2026-11-13'`);
  const repairing = repair("ads", "meta-13-14");
  await new Promise((r) => setTimeout(r, 1_000));
  await other.query("COMMIT");
  await other.end();
  const report = await repairing;
  assert.equal(report.status, 422, JSON.stringify(report.body));
  assert.match(String(report.body.error), /changed after the backup was taken/);
  assert.deepEqual((await metaRows()).map((r) => r.s), [35002, 27485.01]);
});

test(`[${ZONE}] 2c. a change held longer than the lock timeout: the repair gives up cleanly, nothing written`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const other = await session();
  await other.query("BEGIN");
  await other.query(`UPDATE platform_daily SET spend = 35003 WHERE platform='meta' AND date='2026-11-13'`);
  const started = Date.now();
  const report = await repair("ads", "meta-13-14");
  const waited = Date.now() - started;
  await other.query("ROLLBACK");
  await other.end();
  assert.equal(report.body.outcome, "refused", JSON.stringify(report.body));
  assert.match(String(report.body.error), /lock timeout/);
  assert.ok(waited >= 4_900 && waited < 9_000, `waited ${waited} ms against a 5 s lock timeout`);
  assert.deepEqual((await metaRows()).map((r) => r.s), [35000, 27485.01], "untouched");
});

// ---------------------------------------------------------------- scenario 3
test(`[${ZONE}] 3. a write attempted while the repair is uncommitted waits; the seal records the repair, not the later write`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  const held = bridge.pauseAt(/^DO \$seal\$/);
  const repairing = repair("ads", "meta-13-14");
  await held.reached;
  const other = await session();
  const late = other.query(`UPDATE platform_daily SET spend = 1 WHERE platform='meta' AND date='2026-11-14' AND account_id='222'`);
  await new Promise((r) => setTimeout(r, 500));
  held.release();
  const report = await repairing;
  await late;
  await other.end();
  // Two honest outcomes, depending on whether the waiting write lands before the
  // repair's own read-back: a clean commit, or "committed, but rows changed since".
  // Never a success that hides the later write.
  if (report.status !== 200) {
    assert.equal(report.body.outcome, "unexpected", JSON.stringify(report.body));
    assert.match(String(report.body.error), /The write committed[\s\S]*another session or sync may have written there/);
  }
  const seal = await read(`SELECT after_fp IS NOT NULL AND after_fp <> before_fp AS sealed_repair FROM ops_repair_backup WHERE repair_id='meta-13-14' AND table_name='platform_daily'`);
  assert.equal(seal[0].sealed_repair, true, "the seal records the repair's own write");
  // The later write landed after the repair, as its own change; the rollback must now refuse to undo it.
  const c = await session();
  await assert.rejects(c.query(rollbackSql("meta-13-14")), /platform_daily changed after the repair .*Nothing changed/);
  await c.end();
  assert.ok((await metaRows()).some((r) => r.d === "2026-11-14" && r.a === "222" && r.s === 1), "the later write stands");
});

// ---------------------------------------------------------------- scenario 4
test(`[${ZONE}] 4. a scheduled sync rewrites the range after the seal: the rollback refuses and the sync's data stands`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  assert.equal((await repair("ads", "meta-13-14")).status, 200);
  p.meta(() => META.map((d) => d.date === "2026-11-14" && d.account === "111" ? { ...d, spend: 41303.99 } : d));
  const scheduled = await syncAds("2026-11-13", "2026-11-14");
  assert.ok(!scheduled.platforms.some((x) => x.error));
  const c = await session();
  await assert.rejects(c.query(rollbackSql("meta-13-14")), /changed after the repair/);
  await c.end();
  assert.ok((await metaRows()).some((r) => r.d === "2026-11-14" && r.a === "111" && r.s === 41303.99));
});

// ---------------------------------------------------------------- scenario 5
test(`[${ZONE}] 5. a rollback started while newer data is still uncommitted waits for it, then refuses`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  assert.equal((await repair("ads", "meta-13-14")).status, 200);
  const other = await session();
  await other.query("BEGIN");
  await other.query(`UPDATE platform_daily SET spend = 7 WHERE platform='meta' AND date='2026-11-13' AND account_id='111'`);
  const operator = await session();
  let settled = false;
  // Captured at once: the refusal may arrive before the assertion below is reached.
  const rolling = operator.query(rollbackSql("meta-13-14")).then(() => null, (error: Error) => error)
    .finally(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(settled, false, "the rollback is waiting on the uncommitted change");
  await other.query("COMMIT");
  await other.end();
  const refusal = await rolling;
  assert.ok(refusal instanceof Error, "the rollback must refuse");
  assert.match(refusal.message, /changed after the repair/);
  await operator.end();
  assert.ok((await metaRows()).some((r) => r.s === 7), "the newer change stands");
});

test(`[${ZONE}] 5b. a write arriving during an uncommitted rollback waits, and lands after it — both preserved`, async (t) => {
  if (skip(t)) return;
  await seed();
  await backup("meta-13-14", "ads", "2026-11-13", "2026-11-14");
  assert.equal((await repair("ads", "meta-13-14")).status, 200);
  const operator = await session();
  await operator.query("BEGIN");
  await operator.query(rollbackSql("meta-13-14"));         // restored, not yet committed
  const other = await session();
  let landed = false;
  const late = other.query(`UPDATE platform_daily SET spend = 35009 WHERE platform='meta' AND date='2026-11-13' AND account_id='111'`)
    .then((r) => { landed = true; return r; });
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(landed, false, "the write waits for the rollback's lock");
  await operator.query("COMMIT");
  await operator.end();
  const result = await late;
  await other.end();
  assert.equal(result.rowCount, 1, "and applies to the restored row afterwards");
  assert.deepEqual((await metaRows()).map((r) => [r.d, r.s]), [["2026-11-13", 35009], ["2026-11-26", 27485.01]],
    "the pre-repair state, plus the change made after the rollback");
});
