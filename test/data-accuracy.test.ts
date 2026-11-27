/**
 * T-23 — the database consistency audit, and proof that it only reads.
 *
 * The important test here is not a source scan. A scan can only find the
 * writes it was told to look for, and this endpoint runs against production
 * with credentials nothing local can obtain. So the audit is run against a
 * real Postgres (PGlite), seeded with data shaped like production's, and every
 * table is hashed before and after: if the audit modified anything at all —
 * including something no scan would think to forbid — a hash changes.
 *
 * The rest pins the two things most likely to be got wrong quietly: the grain
 * of each table, and the authorisation.
 */

import assert from "node:assert/strict";
import { test, before } from "node:test";
import { readFileSync } from "node:fs";
import { dataAccuracyAudit, HISTORY_START } from "../lib/insights/data-accuracy.ts";
import type { SqlClient } from "../lib/db/client.ts";
import { sliceInclusive, missingDates } from "../scripts/lib/windows.mjs";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** Source with prose removed, so a comment explaining a rule cannot trip it. */
const code = (path: string) =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join("\n");

const schema = read("lib/db/schema.sql")
  .split(/;\s*$/m)
  .map((statement) => statement.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

type Db = {
  exec(s: string): Promise<unknown>;
  query(s: string, p?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

/** Every table the audit touches, plus the ones it must not. */
const TABLES = [
  "commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily",
  "sales_channels", "platform_daily", "zone_air_response", "daily_rollup",
];

let db: Db | null = null;
let unavailable = "";

/**
 * A Neon-shaped tagged template over PGlite.
 *
 * The real client resolves to rows directly rather than { rows }, so the shim
 * does too — a shim that returned the wrong shape would make the audit's own
 * row handling untested.
 */
function clientFor(instance: Db): SqlClient {
  const tagged = (strings: TemplateStringsArray, ...params: unknown[]) => {
    const text = strings.reduce(
      (acc, part, i) => acc + part + (i < params.length ? `$${i + 1}` : ""),
      "",
    );
    return instance.query(text, params).then((result) => result.rows);
  };
  return tagged as unknown as SqlClient;
}

/** Content hash per table, insensitive to row order. */
async function snapshot(instance: Db): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of TABLES) {
    const { rows } = await instance.query(
      `SELECT COALESCE(md5(string_agg(t::text, '|' ORDER BY t::text)), 'empty') AS h,
              count(*)::int AS n
         FROM ${table} t`,
    );
    out[table] = `${rows[0].h}:${rows[0].n}`;
  }
  return out;
}

before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const instance = (await new PGlite()) as unknown as Db;
    for (const statement of schema) await instance.exec(statement);

    // Shaped like production, including the three faults being hunted:
    //
    //  - 2024-06 exists in the ledger but NOT in pincode geography, so the
    //    tables disagree the way 22 real months do.
    //  - an excluded channel ('shiprocket smart cart') sits in the raw tables
    //    and must not reach a counted total.
    //  - a 'web' row exists, which the seed marks included = false.
    //  - Shiprocket rows sit in commerce_daily and order_geo_daily under
    //    source = 'shiprocket' and must be excluded by the source filter.
    await instance.exec(`
      INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
        ('2024-06-10', 'shopify', 'fastrr checkout', 10, 30000.00),
        ('2024-06-10', 'shopify', 'shiprocket smart cart', 2, 5000.00),
        ('2024-06-10', 'shopify', 'web', 1, 1500.00),
        ('2024-06-10', 'shiprocket', '', 99, 999999.00),
        ('2025-02-10', 'shopify', 'online store', 5, 12000.00),
        ('2025-02-10', 'shopify', '', 3, 7000.00);

      INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
        ('2024-06-10', 'shopify', 'Delhi', 'New Delhi', '110001', 'fastrr checkout', 6, 18000.00),
        ('2024-06-10', 'shopify', 'Delhi', 'New Delhi', '110002', 'fastrr checkout', 2, 6000.00),
        ('2024-06-10', 'shopify', 'shiprocket smart cart-land', 'X', '000000', 'shiprocket smart cart', 2, 5000.00),
        ('2024-06-10', 'shiprocket', 'Delhi', 'New Delhi', '110001', '', 99, 999999.00),
        ('2025-02-10', 'shopify', 'Delhi', 'New Delhi', '110001', 'online store', 5, 12000.00),
        ('2025-02-10', 'shopify', 'Delhi', 'New Delhi', '110003', '', 3, 7000.00);

      INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue) VALUES
        ('2024-06-10', 'Delhi', 'New Delhi', '', 4000, 0, 0.00),
        ('2024-06-10', 'Delhi', 'New Delhi', 'fastrr checkout', 0, 10, 30000.00),
        ('2025-02-10', 'Delhi', 'New Delhi', '', 2000, 3, 7000.00),
        ('2025-02-10', 'Delhi', 'New Delhi', 'online store', 0, 5, 12000.00);

      INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue) VALUES
        ('2024-06-10', 'google', 'organic', '', '/', '', 500, 0, 0.00),
        ('2024-06-10', 'shopify', 'referral', '', '/', 'fastrr checkout', 10, 10, 30000.00),
        ('2025-02-10', '(direct)', '(none)', '', '/', 'online store', 100, 5, 12000.00),
        ('2025-02-10', 'google', 'cpc', 'brand', '/', '', 300, 3, 7000.00);

      INSERT INTO platform_daily (date, platform, account_id, spend, verified_orders, verified_revenue) VALUES
        ('2025-02-10', 'meta', '123', 5000.00, 2, 6000.00),
        ('2025-02-10', 'google', '456', 3000.00, 1, 2500.00);
    `);

    // The policy is set explicitly rather than inherited from the schema seed.
    //
    // Not cosmetic: on origin/main the seed still carries ('web', included =
    // true), and on the channel-policy branch it does not. A fixture that
    // relied on the ambient seed produced different totals on each branch and
    // these tests failed on one of them -- which is the right failure, but it
    // belongs to the policy commit, not to the audit's aggregation logic.
    await instance.exec(`
      DELETE FROM sales_channels;
      INSERT INTO sales_channels (channel, label, included, note) VALUES
        ('fastrr checkout',       'fastrr checkout',       true,  ''),
        ('online store',          'Online Store',          true,  ''),
        ('draft orders',          'Draft Orders',          true,  ''),
        ('web',                   'Online Store',          false, ''),
        ('shiprocket smart cart', 'Shiprocket Smart Cart', false, '');
    `);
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
// The proof that matters: it writes nothing
// ===========================================================================

/**
 * One exported function's source, bounded at the next export.
 *
 * These assertions used to slice from a function's name to the END OF THE
 * FILE, which quietly asserted things about every function below it: adding
 * `requireSessionOrCron` after `requireDiagnostic` — a function that legitimately
 * reads CRON_SECRET — failed a test about requireDiagnostic not reading it.
 * The claim was right and the boundary was wrong, which is the kind of test
 * that gets deleted under pressure rather than fixed.
 */
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`function ${name}`);
  assert.ok(start >= 0, `${name} must exist for this test to mean anything`);
  const after = source.indexOf("\nexport ", start);
  return after === -1 ? source.slice(start) : source.slice(start, after);
}

test(`[${ZONE}] the audit leaves every table byte-identical`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.ok(db, "the fixture database must exist");

  const before_ = await snapshot(db!);
  await dataAccuracyAudit(clientFor(db!));
  const after = await snapshot(db!);

  assert.deepEqual(
    after, before_,
    "the audit modified the database — compare the hashes to find which table",
  );

  // And the snapshot itself must be capable of noticing. A hash that never
  // changes would make the assertion above vacuous.
  await db!.exec(`INSERT INTO sales_channels (channel, label, included, note)
                  VALUES ('canary', 'Canary', false, '') ON CONFLICT (channel) DO NOTHING`);
  const poisoned = await snapshot(db!);
  assert.notDeepEqual(poisoned, before_, "the snapshot must detect a single inserted row");
  await db!.exec(`DELETE FROM sales_channels WHERE channel = 'canary'`);
});

test(`[${ZONE}] every statement in the audit is a read`, () => {
  const source = code("lib/insights/data-accuracy.ts");

  for (const forbidden of [
    "upsert(", "replaceRange(", "replaceSharedRange(", "clearRange(",
    "clearSharedColumns(", "dropEmptyRows(", "syncCommerce(", "acquireLease(",
    "INSERT ", "UPDATE ", "DELETE ", "TRUNCATE", "ALTER ", "DROP ", "CREATE ",
    "GRANT ", "COPY ", "nextval", "setval",
  ]) {
    assert.ok(
      !source.includes(forbidden),
      `data-accuracy.ts must not contain ${forbidden.trim()}`,
    );
  }
  assert.ok(!source.includes('from "@/lib/sync/'), "it must not import the sync layer");
  assert.ok(!source.includes('from "@/lib/db/upsert"'), "nor any write helper");

  // Every SQL template must begin with a read. Checked positively rather than
  // only by absence, so an unfamiliar writing statement is still caught.
  const templates = [...source.matchAll(/await sql`\s*([A-Za-z]+)/g)].map((m) => m[1].toUpperCase());
  assert.ok(templates.length >= 4, `expected several queries, found ${templates.length}`);
  for (const first of templates) {
    assert.ok(["SELECT", "WITH"].includes(first), `a query begins with ${first}, which is not a read`);
  }
});

// ===========================================================================
// Grain: the part that would be wrong in silence
// ===========================================================================

test(`[${ZONE}] Shiprocket rows never enter the Shopify figures`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));
  const june = audit.months.find((month) => month.month === "2024-06");
  assert.ok(june, "2024-06 must be in the series");

  // The fixture puts 99 orders / ₹9,99,999 of Shiprocket in both tables that
  // carry a system `source`. Without the filter they would dominate.
  assert.equal(june!.ledger.orders, 10, "ledger counts only approved Shopify channels");
  assert.equal(june!.ledger.revenue, 30000);
  assert.equal(june!.pincodeGeography.orders, 8, "pincode geography likewise");
});

test(`[${ZONE}] traffic_daily is not filtered on its UTM source column`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The trap. `source` on traffic_daily is "google" or "(direct)", not
  // 'shopify'. A system-source filter here would report almost nothing, and
  // the fixture is built so that mistake is visible: the only row whose UTM
  // source is literally "shopify" carries all 10 of June's orders, so a wrong
  // filter would still produce 10 for June but 0 for February.
  const audit = await dataAccuracyAudit(clientFor(db!));
  const february = audit.months.find((month) => month.month === "2025-02");
  assert.equal(february!.traffic.orders, 8, "both traffic rows count: 5 online store + 3 legacy");
  assert.equal(february!.traffic.revenue, 19000);

  const source = code("lib/insights/data-accuracy.ts");
  const traffic = source.slice(source.indexOf("traffic AS ("), source.indexOf("SELECT m.month"));
  assert.ok(
    !/source\s*=\s*'shopify'/.test(traffic),
    "the traffic CTE must not filter on source: it is a UTM value, not a partition",
  );
});

test(`[${ZONE}] city geography and pincode geography are different tables`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));
  const june = audit.months.find((month) => month.month === "2024-06");

  // geo_daily holds 10 for June; order_geo_daily holds 8. Distinct figures, so
  // a report that conflated them would be visibly wrong here.
  assert.equal(june!.cityGeography.orders, 10);
  assert.equal(june!.pincodeGeography.orders, 8);
  assert.notEqual(june!.cityGeography.orders, june!.pincodeGeography.orders);

  // And the gap is measured against the ledger per table, separately.
  assert.equal(june!.gaps.pincode.orders, -2, "pincode geography is short by two");
  assert.equal(june!.gaps.city.orders, 0, "city geography agrees");
  assert.equal(june!.reconciles, false, "so the month does not reconcile");
});

test(`[${ZONE}] GA4 sessions do not inflate an order count`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // geo_daily and traffic_daily carry sessions at channel = '' beside the
  // commerce rows. Those rows contribute zero orders and must not be excluded
  // either, because a legacy row at channel = '' can carry real orders.
  const audit = await dataAccuracyAudit(clientFor(db!));
  const february = audit.months.find((month) => month.month === "2025-02");
  assert.equal(february!.cityGeography.orders, 8, "5 counted + 3 legacy, sessions add nothing");
});

test(`[${ZONE}] an excluded channel is absent from counted totals but present in raw`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));
  const june = audit.months.find((month) => month.month === "2024-06");

  // This distinction is the brief's requirement: raw stored data told apart
  // from official counted revenue.
  assert.equal(june!.ledger.orders, 10, "counted excludes smart cart and web");
  assert.equal(june!.raw.ledger.orders, 13, "raw holds all three Shopify channels");
  assert.equal(june!.raw.ledger.revenue, 36500);
});

test(`[${ZONE}] months with no rows at all are reported, not omitted`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));

  // The nine absent months are the single largest finding, so a report that
  // simply skipped empty months would hide it.
  assert.equal(audit.months[0].month, HISTORY_START.slice(0, 7), "the series starts at history");
  const absent = audit.months.filter((month) => month.absent);
  assert.ok(absent.length > 0, "the fixture has many empty months");
  assert.ok(
    absent.some((month) => month.month === "2023-11"),
    "including November 2023, where Shopify history begins",
  );
  assert.equal(audit.summary.monthsAbsent, absent.length);
});

test(`[${ZONE}] the web channel's footprint and impact are reported honestly`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));
  const web = audit.channelImpact.find((entry) => entry.channel === "web");
  assert.ok(web, "web must be audited");

  const ledger = web!.tables.find((table) => table.table === "commerce_daily");
  assert.equal(ledger!.orders, 1, "the fixture has one web order");
  assert.equal(ledger!.revenue, 1500);

  // This fixture excludes web, so excluding it again changes nothing, and
  // reporting its revenue as "impact" would overstate what a correction does.
  assert.equal(web!.countedNow, false);
  assert.equal(web!.revenueImpactIfExcluded, 0, "an already-excluded channel has no impact");
});

test(`[${ZONE}] a channel that IS counted reports its real removal impact`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The other branch of the same calculation, and the one that matters in
  // production: web is currently included there, so the audit must report
  // what excluding it would actually cost rather than zero.
  await db!.exec(`UPDATE sales_channels SET included = true WHERE channel = 'web'`);
  try {
    const audit = await dataAccuracyAudit(clientFor(db!));
    const web = audit.channelImpact.find((entry) => entry.channel === "web");
    assert.equal(web!.countedNow, true);
    assert.equal(web!.orderImpactIfExcluded, -1, "one order would stop counting");
    assert.equal(web!.revenueImpactIfExcluded, -1500, "and Rs 1,500 of revenue");

    // And it must show up in the counted ledger while it is included, which is
    // the whole reason the production row matters.
    const june = audit.months.find((month) => month.month === "2024-06");
    assert.equal(june!.ledger.orders, 11, "10 fastrr + 1 web");
    assert.equal(june!.ledger.revenue, 31500);
  } finally {
    await db!.exec(`UPDATE sales_channels SET included = false WHERE channel = 'web'`);
  }
});

test(`[${ZONE}] the five channels the brief names are each resolved explicitly`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));
  const named = audit.policy.approved.map((entry) => entry.channel);
  for (const channel of [
    "fastrr checkout", "online store", "draft orders", "web", "airth admin dashboard",
  ]) {
    assert.ok(named.includes(channel), `${channel} must be reported`);
  }
  // Absent is distinguished from present-and-excluded: one is a configuration
  // gap, the other a decision.
  const admin = audit.policy.approved.find((entry) => entry.channel === "airth admin dashboard");
  assert.ok(admin!.included === null || admin!.included === false, "it must never be included");
});

test(`[${ZONE}] verified_revenue is described as a subset, not a total`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));

  // The misreading worth preventing: platform-attributed revenue is NOT total
  // Shopify revenue, and equality would be a fault rather than agreement.
  assert.match(audit.verifiedRevenue.definition, /NOT total Shopify revenue/);
  assert.match(audit.verifiedRevenue.definition, /subset/);
  assert.ok(
    audit.verifiedRevenue.rebuildRequiredAfter.some((reason) => /cannot be re-filtered on read/.test(reason)),
    "it must say why this one needs rebuilding when the policy changes",
  );
  assert.ok(audit.verifiedRevenue.byMonth.length >= 2, "both platforms are reported");
});

// ===========================================================================
// Authorisation
// ===========================================================================

test(`[${ZONE}] a session alone is not enough for either diagnostic`, () => {
  // requireSession proves only that somebody knew the single shared dashboard
  // password: the token is expires.HMAC(expires) and carries no identity or
  // role. So both diagnostics require a second factor.
  for (const route of [
    "app/api/admin/refund-audit/route.ts",
    "app/api/admin/data-accuracy-audit/route.ts",
  ]) {
    const source = code(route);
    assert.match(source, /requireDiagnostic\(request\)/, `${route} must use the second factor`);
    assert.ok(
      !/\brequireSession\(\)/.test(source),
      `${route} must not fall back to a session-only guard`,
    );
  }

  const guard = code("lib/api/guard.ts");
  assert.match(guard, /timingSafeEqual/, "the secret must be compared in constant time");
  assert.match(guard, /status: 503/, "and it must refuse when no secret is configured");
  assert.match(guard, /await requireSession\(\)/, "the session is still required as well");
});

test(`[${ZONE}] the diagnostic secret travels in a header, never a URL`, () => {
  // A `?key=` fallback existed and was removed. A secret in a URL ends up in
  // browser history, in Vercel's request logs and in any Referer the page
  // emits — leaking without anybody doing anything wrong.
  const guard = code("lib/api/guard.ts");
  const fn = functionBody(guard, "requireDiagnostic");
  assert.match(fn, /request\.headers\.get\("authorization"\)/, "it must read the header");
  assert.ok(
    !/searchParams/.test(fn),
    "requireDiagnostic must not read any query parameter",
  );
});

test(`[${ZONE}] the diagnostic secret is its own, not the cron's`, () => {
  // One secret, one purpose: revoking this one must not disturb the cron.
  const guard = code("lib/api/guard.ts");
  const fn = functionBody(guard, "requireDiagnostic");
  assert.match(fn, /readCredential\("DIAGNOSTIC_SECRET"\)/);
  assert.ok(!/CRON_SECRET/.test(fn), "CRON_SECRET must not be accepted as a fallback");
});

test(`[${ZONE}] neither route returns a raw database or Shopify error`, () => {
  // A Postgres or Shopify message can name a column, a table, a query shape or
  // a host. The caller gets a reference; the detail goes to the function log.
  for (const path of [
    "app/api/admin/refund-audit/route.ts",
    "app/api/admin/data-accuracy-audit/route.ts",
  ]) {
    const route = code(path);
    assert.ok(!/failure\(error\)/.test(route), `${path} must not return the upstream message`);
    assert.ok(!/error\.message/.test(route), `${path} must not read error.message into a response`);
    assert.ok(!/error\.stack/.test(route), `${path} must never return a stack`);
    assert.match(route, /console\.error/, `${path} must log the detail server-side`);
    assert.match(route, /could not complete/, `${path} must answer generically`);
    assert.match(route, /status: 502/);
  }
});

test(`[${ZONE}] the read-only proof runs against an isolated in-memory database`, () => {
  // The content-hash test and its canary insert must never have touched
  // production. Two independent reasons they cannot:
  //
  //  1. `new PGlite()` with no argument is an ephemeral in-memory instance —
  //     no file, no socket, no connection string.
  //  2. dataAccuracyAudit is called with an explicit client, so the
  //     `getSql()` default is never evaluated and DATABASE_URL is never read.
  const self = read("test/data-accuracy.test.ts");
  assert.match(self, /new PGlite\(\)/, "an in-memory instance, constructed with no target");
  assert.ok(
    !/new PGlite\(["'`]/.test(self),
    "it must not be pointed at a path or a connection string",
  );
  // No route to a real database: no environment read, and the only import from
  // the db layer is a type. Patterns are assembled so this test's own text
  // cannot satisfy them.
  // process.env.TZ is read for the test label, as every test here does; what
  // must be absent is any read of a DATABASE variable.
  assert.ok(
    !new RegExp("process" + "\\.env\\.(DATABASE|POSTGRES|PG)").test(self),
    "no database environment variable is read",
  );
  assert.ok(
    !new RegExp("import \\{ get" + "Sql").test(self),
    "the real client is never imported",
  );
  assert.match(
    self, /import type \{ SqlClient \} from "\.\.\/lib\/db\/client\.ts";/,
    "only the type comes from the db layer",
  );
  // Every call must pass the fixture client explicitly, so the default
  // argument is never evaluated and no real client is ever constructed.
  // Counted as exact strings rather than matched with a regex: the argument
  // itself contains parentheses, and [^)]* stopped at the inner one.
  // Assembled from parts so this test's own source does not contain the
  // strings it counts, which inflated both tallies by one.
  const CALL = "dataAccuracy" + "Audit(";
  const WITH_FIXTURE = CALL + "clientFor(db!))";
  const total = self.split(CALL).length - 1;
  const withFixture = self.split(WITH_FIXTURE).length - 1;
  assert.ok(total >= 5, `expected several calls, found ${total}`);
  assert.equal(
    withFixture, total,
    `${total - withFixture} call(s) do not pass the fixture client`,
  );
});

test(`[${ZONE}] the audit route is GET-only, uncached and controlled on error`, () => {
  const route = code("app/api/admin/data-accuracy-audit/route.ts");
  assert.match(route, /export async function GET/);
  for (const verb of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
    assert.ok(!new RegExp(`export async function ${verb}\\b`).test(route), `no ${verb}`);
  }
  assert.match(route, /"Cache-Control": "private, no-store"/);
  assert.match(route, /force-dynamic/);
  // Error handling is asserted in its own test below; here only that nothing
  // raw escapes.
  assert.ok(!route.includes("error.stack"), "a stack must never be returned");
  assert.ok(!route.includes("error.message"), "nor the upstream message");
});

test(`[${ZONE}] no connection detail or credential can reach the response`, () => {
  const source = code("lib/insights/data-accuracy.ts");
  for (const leak of [
    "DATABASE_URL", "POSTGRES_", "readCredential", "requireCredential",
    "process.env", "connectionString", "TOKEN", "SECRET",
  ]) {
    assert.ok(!source.includes(leak), `data-accuracy.ts must not touch ${leak}`);
  }
});

test(`[${ZONE}] every value reaching SQL is a bound parameter`, () => {
  const source = read("lib/insights/data-accuracy.ts");

  // Extract the SQL template literals themselves rather than scanning the
  // whole file: ordinary TypeScript template strings elsewhere contain ${...}
  // legitimately, and including them made an earlier version of this test fail
  // for a reason that had nothing to do with SQL.
  const templates = source
    .split("await sql`")
    .slice(1)
    .map((chunk) => chunk.slice(0, chunk.indexOf("`")));
  assert.ok(templates.length >= 4, `expected several SQL templates, found ${templates.length}`);

  // The tagged template turns every ${...} into a placeholder, so the risk is
  // not interpolation per se — it is interpolating something a request
  // controls. Only these three names may appear, and all three are either a
  // module constant or a locally bound channel name.
  const allowed = new Set(["HISTORY_START", "REPORTING_TIME_ZONE", "channel"]);
  for (const template of templates) {
    for (const [, expression] of template.matchAll(/\$\{([^}]*)\}/g)) {
      assert.ok(
        allowed.has(expression.trim()),
        `SQL interpolates ${JSON.stringify(expression)}, which is not an allowed bound value`,
      );
    }
  }

  // And no statement may be assembled by concatenation, which is the shape
  // that would bypass the tagged template entirely.
  const scanned = code("lib/insights/data-accuracy.ts");
  assert.ok(
    !/sql\(\s*[`"']/.test(scanned),
    "no statement may be built as a plain string and passed to sql()",
  );
  assert.ok(!scanned.includes("sql.unsafe"), "and nothing may opt out of parameterisation");
});

test(`[${ZONE}] the audit aggregates in SQL rather than downloading rows`, () => {
  const source = code("lib/insights/data-accuracy.ts");
  // order_geo_daily is at pincode grain: three years of it is hundreds of
  // thousands of rows, and totalling them in JavaScript would be both slow and
  // a far larger response than anyone needs.
  assert.ok(source.includes("SUM(orders)"), "it must aggregate");
  assert.ok(source.includes("GROUP BY"), "and group");
  assert.ok(!/SELECT \*/.test(source), "it must never select every column");
  assert.ok(
    source.includes("FILTER (WHERE counted)"),
    "counted and raw totals must come from one pass, per the project's own convention",
  );
});

test(`[${ZONE}] both diagnostics are marked temporary and removable separately`, () => {
  for (const path of [
    "lib/insights/data-accuracy.ts",
    "app/api/admin/data-accuracy-audit/route.ts",
    "lib/insights/refund-audit.ts",
    "app/api/admin/refund-audit/route.ts",
  ]) {
    const source = read(path);
    assert.match(source, /TEMPORARY/, `${path} must say so`);
    assert.match(source, /DELETE TH/i, `${path} must say what to remove`);
  }
});

test(`[${ZONE}] which platform accounts are synchronised is answered from the data`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Answering this from META_AD_ACCOUNT_IDS would report what is configured;
  // this reports what actually has rows, which is the thing that matters and
  // needs no credential to establish.
  const audit = await dataAccuracyAudit(clientFor(db!));
  const accounts = audit.verifiedRevenue.syncedAccounts;
  assert.equal(accounts.length, 2, "the fixture syncs one Meta and one Google account");

  const meta = accounts.find((entry) => entry.platform === "meta");
  assert.equal(meta!.accountId, "123");
  assert.equal(meta!.spend, 5000);
  assert.equal(meta!.days, 1);
  assert.equal(meta!.firstDate, "2025-02-10");
});

test(`[${ZONE}] a second Meta account is visible, which is what makes currency live`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Spend is summed across accounts with no currency normalisation, so more
  // than one Meta account is the precondition for that fault. The audit has to
  // be able to show it.
  await db!.exec(`INSERT INTO platform_daily (date, platform, account_id, spend)
                  VALUES ('2025-02-11', 'meta', '999', 700.00)`);
  try {
    const audit = await dataAccuracyAudit(clientFor(db!));
    const metaAccounts = audit.verifiedRevenue.syncedAccounts.filter((e) => e.platform === "meta");
    assert.equal(metaAccounts.length, 2, "both Meta accounts must be reported separately");
    assert.deepEqual(metaAccounts.map((e) => e.accountId).sort(), ["123", "999"]);
  } finally {
    await db!.exec(`DELETE FROM platform_daily WHERE account_id = '999'`);
  }
});

test(`[${ZONE}] the double-count shape is reported per table`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  // The leading hypothesis for the city-geography gap: the same order written
  // to both the legacy (channel = '') and channelled partitions, counted once
  // from each because the _counted views pass channel = '' unconditionally.
  // The audit has to be able to show that, not just the gap it produces.
  const audit = await dataAccuracyAudit(clientFor(db!));

  // The fixture's February has exactly this shape in the ledger: an
  // 'online store' row and a legacy row on the same date.
  const february = audit.months.find((month) => month.month === "2025-02");
  assert.equal(february!.partitions.ledger.channelled, 5);
  assert.equal(february!.partitions.ledger.legacy, 3);
  assert.equal(february!.partitions.ledger.bothPresent, true, "both partitions carry orders");

  // June has channelled rows only, so it is not the double-count shape even
  // though its tables disagree — which is the distinction that matters.
  const june = audit.months.find((month) => month.month === "2024-06");
  assert.equal(june!.partitions.ledger.legacy, 0);
  assert.equal(june!.partitions.ledger.bothPresent, false);

  // And the split must add up to the counted total, or it is measuring
  // something other than what the gap is computed from.
  for (const month of audit.months.filter((m) => !m.absent)) {
    assert.equal(
      month.partitions.ledger.legacy + month.partitions.ledger.channelled,
      month.ledger.orders,
      `${month.month}: the ledger split must sum to its counted total`,
    );
    assert.equal(
      month.partitions.cityGeography.legacy + month.partitions.cityGeography.channelled,
      month.cityGeography.orders,
      `${month.month}: the city split must sum to its counted total`,
    );
  }
});

test(`[${ZONE}] a suspected cause is never reported as a confirmed one`, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const audit = await dataAccuracyAudit(clientFor(db!));
  const { confirmed, suspected, notEstablished } = audit.interpretation;

  assert.ok(confirmed.length > 0 && suspected.length > 0 && notEstablished.length > 0);

  // The gaps are measurements. The duplication story is not, and must not
  // appear among them.
  const confirmedText = confirmed.join(" ").toLowerCase();
  assert.ok(
    !/counted twice|duplicat/.test(confirmedText),
    "duplication must not be listed as confirmed",
  );
  assert.ok(
    suspected.join(" ").toLowerCase().includes("not demonstrated"),
    "the suspected cause must say so in its own words",
  );
  assert.ok(
    notEstablished.join(" ").toLowerCase().includes("no order identity"),
    "and must say why the aggregate cannot settle it",
  );

  // The fixture is the counter-example that makes this necessary: February has
  // 5 channelled and 3 legacy orders which are DISTINCT, not duplicates, so
  // bothPresent is true while nothing is double-counted.
  const february = audit.months.find((month) => month.month === "2025-02");
  assert.equal(february!.partitions.ledger.bothPresent, true);
  assert.equal(february!.ledger.orders, 8, "all eight are real and distinct");
  assert.equal(february!.gaps.pincode.orders, 0, "and the ledger agrees with pincode geography");
});

// ===========================================================================
// The concurrency harness must not be able to reach production
// ===========================================================================

test(`[${ZONE}] the concurrency harness never connects with DATABASE_URL`, () => {
  /*
   * It creates a schema, writes to it, and drops it. The single thing that
   * must be impossible is for that to happen in the live database — so the
   * production string is read for exactly one purpose, to REFUSE a target that
   * resolves to the same place, and never to connect.
   *
   * Asserted structurally because the alternative is noticing it after the
   * fact. Every client in the file must be constructed from the
   * TEST_DATABASE_URL value and nothing else.
   */
  const harness = readFileSync(new URL("../test/concurrency.mjs", import.meta.url), "utf8");

  const clients = [...harness.matchAll(/new pg\.Client\(\{([\s\S]*?)\}\)/g)];
  assert.ok(clients.length > 0, "there must be a client for this test to be about");
  for (const [, options] of clients) {
    assert.match(options, /connectionString: url/,
      "every client must be built from the TEST_DATABASE_URL value");
    assert.ok(!/DATABASE_URL/.test(options), "and never from DATABASE_URL");
  }

  // DATABASE_URL may appear only where it is compared against, never assigned
  // to the target. `url` is assigned once, from TEST_DATABASE_URL.
  const targetAssignments = [...harness.matchAll(/^const url = (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(
    targetAssignments,
    ['typeof raw === "string" ? raw.trim() : "";'],
    "the target must come from one place",
  );
  assert.match(harness, /const raw = process\.env\.TEST_DATABASE_URL;/);

  // The refusals that make a wrong paste survivable.
  assert.match(harness, /-pooler\\\./, "a transaction-pooled endpoint must be refused");
  assert.match(harness, /statement_timeout/, "sessions must be bounded");
  assert.match(harness, /lock_timeout/);
  assert.match(harness, /idle_in_transaction_session_timeout/);
  assert.match(harness, /SET search_path TO \$\{SCHEMA\}/,
    "work must be confined to its own schema, with public off the path");
  assert.match(harness, /DROP SCHEMA IF EXISTS \$\{SCHEMA\} CASCADE/, "and cleaned up");
  assert.match(harness, /the target's reporting tables hold data/,
    "a target holding real figures must be refused outright");
});

test(`[${ZONE}] the concurrency harness cannot print a connection string`, () => {
  // A credential in a terminal is a credential in a scrollback buffer, and
  // scrollback outlives the run.
  const harness = readFileSync(new URL("../test/concurrency.mjs", import.meta.url), "utf8");
  const code = harness
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");

  // Everything that reaches the console goes through the scrubber, with one
  // exception: a fixed instruction block that contains no secret by
  // construction and is marked as such.
  const direct = [...code.matchAll(/console\.(log|error|warn|info)\(/g)];
  assert.equal(direct.length, 3,
    "only the scrubber's own two helpers and the fixed help block may call console directly");

  assert.match(code, /replace\(\/postgres\(\?:ql\)\?:\\\/\\\/\\S\+\/gi/,
    "the scrubber must remove anything URL-shaped");
  assert.match(code, /password\\s\*=\\s\*\\S\+/, "and anything password-shaped");
  // The URL itself must never be interpolated into output.
  assert.ok(!/say\([^)]*\$\{url\}/.test(code), "the target must never be printed");
  assert.ok(!/console\.\w+\([^)]*\$\{url\}/.test(code));
  assert.match(code, /function describe\(url\)/, "a masked description is what gets printed instead");
});

test(`[${ZONE}] the benchmark reads and never writes`, () => {
  /*
   * It is pointed at production on purpose — a before/after comparison of the
   * live dashboard is the whole point of it — so the only thing that makes
   * that safe is that it cannot do anything but read.
   *
   * Asserted structurally: every request is a GET, there is no other method in
   * the file, and the only thing it writes is a JSON file on the machine it
   * runs on.
   */
  const bench = readFileSync(new URL("../scripts/benchmark.mjs", import.meta.url), "utf8");
  const code = bench
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n").filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"))
    .join("\n");

  const methods = [...code.matchAll(/method:\s*"([A-Z]+)"/g)].map((m) => m[1]);
  assert.ok(methods.length > 0, "there must be a request for this test to be about");
  assert.deepEqual([...new Set(methods)], ["GET"], "every request must be a GET");
  for (const verb of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.ok(!new RegExp(`"${verb}"`).test(code), `${verb} must not appear anywhere`);
  }
  // It must not reach a database or a platform directly — it goes through the
  // dashboard's own endpoints, which already enforce their own rules.
  for (const forbidden of ["pg", "@neondatabase/serverless", "DATABASE_URL"]) {
    assert.ok(!code.includes(forbidden), `the benchmark must not touch ${forbidden}`);
  }
  // And the session cookie, which is a credential, must never be printed.
  assert.match(code, /airth_dashboard_session=\\S\+\/gi, "airth_dashboard_session=\[redacted\]"/,
    "the scrubber must redact the cookie");
  assert.ok(!/console\.\w+\([^)]*\$\{cookie\}/.test(code), "the cookie must never be printed");
  assert.ok(!/say\([^)]*\$\{cookie\}/.test(code));
});

test(`[${ZONE}] the two verification scripts read and never write`, () => {
  /*
   * Both are pointed at live systems on purpose — one at the production
   * dashboard, one at the recovery branch — so the only thing that makes that
   * safe is that neither can change anything.
   */
  const verify = readFileSync(new URL("../scripts/verify-production.mjs", import.meta.url), "utf8");
  const recovery = readFileSync(new URL("../scripts/verify-recovery-branch.mjs", import.meta.url), "utf8");
  const bare = (text: string) => text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n").filter((l) => !l.trim().startsWith("*") && !l.trim().startsWith("//")).join("\n");

  /*
   * The dashboard verifier: GET everywhere, plus exactly one POST whose action
   * is a read.
   *
   * The restore-point listing is `POST {action:"snapshots"}`, and the route's
   * handler for that action runs listSnapshots() — a SELECT — and nothing else.
   * So the guarantee is kept at its real level: every request body this file
   * can send is enumerated, and the only one is that listing. A second POST
   * body, or any PUT/PATCH/DELETE, fails here.
   */
  const v = bare(verify);
  const verbs = [...new Set([...v.matchAll(/call\("([A-Z]+)"/g)].map((m) => m[1]))].sort();
  assert.deepEqual(verbs, ["GET", "POST"], "only GET and one read-only POST may be issued");
  const postBodies = [...v.matchAll(/call\("POST",\s*"[^"]+",\s*(\{[^}]*\})\)/g)].map((m) => m[1].replace(/\s/g, ""));
  assert.deepEqual(postBodies, ['{action:"snapshots"}'],
    "the only POST body may be the restore-point listing, which runs a SELECT");
  for (const verb of ["PUT", "PATCH", "DELETE"]) {
    assert.ok(!new RegExp(`"${verb}"`).test(v), `${verb} must not appear`);
  }
  // And the server side of that one action must still be a read.
  const route = readFileSync(new URL("../app/api/admin/rebuild/route.ts", import.meta.url), "utf8");
  const snapshotsHandler = route.slice(route.indexOf('if (action === "snapshots")'), route.indexOf('if (action === "restore")'));
  assert.match(snapshotsHandler, /listSnapshots\(\)/, "the snapshots action lists");
  assert.ok(!/takeSnapshot|restoreSnapshot|startRebuild|setJobStatus|retryFailedMonths/.test(snapshotsHandler),
    "and must call nothing that writes");
  assert.ok(!/writeFileSync|mkdirSync|appendFileSync/.test(v),
    "it must write nothing to disk — the output is for reading, not keeping");
  assert.match(v, /airth_dashboard_session=\\S\+\/gi, "airth_dashboard_session=\[redacted\]"/,
    "the cookie must be scrubbed from output");
  assert.ok(!/console\.\w+\([^)]*\$\{cookie\}/.test(v) && !/say\([^)]*\$\{cookie\}/.test(v),
    "the cookie must never be printed");

  // The branch verifier: SELECT only, and the session itself refuses writes.
  const r = bare(recovery);
  assert.match(r, /SET default_transaction_read_only = on/,
    "the session must refuse writes, not merely avoid them");
  for (const write of ["INSERT", "UPDATE ", "DELETE", "CREATE ", "DROP ", "TRUNCATE", "ALTER "]) {
    assert.ok(!new RegExp(`\\b${write}`).test(r.replace(/default_transaction_read_only/g, "")),
      `${write.trim()} must not appear in the recovery check`);
  }
  // A connection string, not the scheme: the scrubber's own replacement text
  // and the help message both contain `postgres://` legitimately. What must
  // not appear is a host with credentials in front of it.
  assert.ok(!/postgres(?:ql)?:\/\/[^\s"'`\[]*@/.test(r),
    "no connection string with credentials may be embedded");
  assert.match(r, /RECOVERY_DATABASE_URL/, "it reads its own variable");
  assert.ok(!/DATABASE_URL\b(?!.*RECOVERY)/.test(r.replace(/RECOVERY_DATABASE_URL/g, "")),
    "and never the production one");
});

test(`[${ZONE}] the verifier reports absent days instead of asserting every calendar day has a row`, () => {
  /*
   * Regression for the four failed production checks of 27 November 2026.
   *
   * The verifier asserted that a window of N days returned exactly N rows. The
   * daily rollup never promised that: its date spine is the union of dates its
   * tables actually hold, with no generate_series, so a day with nothing in any
   * table has no row. The assertion held only while every day had GA4
   * sessions, and failed the first time it did not — 3 of 7, 22 of 30, 82 of
   * 90, 357 of 365 — reporting a verifier defect as a data defect.
   *
   * The right behaviour is to NAME the absent days so the reconciliation can
   * ask Shopify about them, which is what tells missing data from an empty
   * day. A row count cannot.
   */
  const verify = readFileSync(new URL("../scripts/verify-production.mjs", import.meta.url), "utf8");
  const code = verify.replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");

  // The original defect, as it was written, must not come back.
  assert.ok(!/rows\.length === days/.test(code),
    "the verifier must not assert that a window has one row per calendar day");
  assert.ok(!/covers exactly/.test(code), "nor describe a row count as calendar coverage");

  // The replacement names the absent days and FAILS on them.
  assert.match(code, /calendar day\(s\) with no row/, "absent days must be named");
  assert.match(code, /missingDates\(res\.body\.daily, days\)/, "by walking the calendar, not by counting rows");
  assert.match(code, /check\(missing\.length === 0/, "and an absent day fails the run");
  assert.match(code, /investigate:window/, "pointing at the comparison that settles what the day held");

  // The two checks that would have caught 27 November a fortnight earlier.
  assert.match(code, /CRON_MAX_AGE_HOURS/, "the scheduled run's own heartbeat is checked");
  assert.match(code, /\["commerce", "analytics", "ads"\]/, "for the connectors only the scheduled run records");
  assert.match(code, /r\.listed === false && Number\(r\.orders\) > 0/, "and an undecided channel with stored orders fails");
  assert.match(code, /schedule\.stale === false/, "and the health endpoint's own verdict on the schedule is checked");

  // The failure itself, reproduced from the real dates: 358 rows over the
  // year to 27 November 2026, with the eight days no sync wrote left out.
  const DAY = 86_400_000;
  const day = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
  const ABSENT = ["2026-11-14", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24"];
  const rows: Array<{ date: string }> = [];
  for (let d = "2025-11-27"; d <= "2026-11-27"; d = day(d, 1)) if (!ABSENT.includes(d)) rows.push({ date: d });
  assert.equal(rows.length, 358, "the production payload had 358 rows");
  assert.deepEqual([7, 30, 90, 365].map((n) => sliceInclusive(rows, n).length), [3, 22, 82, 357],
    "the four counts the production verification reported");
  assert.deepEqual(missingDates(rows, 7), ABSENT.slice(4), "the four days absent from the week, by name");
  assert.deepEqual(missingDates(rows, 30), ABSENT, "the eight days absent from the month, by name");
  assert.deepEqual(missingDates(rows, 365), ABSENT, "and nothing older is absent");
  assert.deepEqual(missingDates(rows, 3650), [], "All Time is not sliced, so it names nothing");
  const complete = rows.concat(ABSENT.map((date) => ({ date }))).sort((a, b) => a.date.localeCompare(b.date));
  assert.deepEqual(missingDates(complete, 365), [], "a complete calendar names no absent day");
  assert.equal(sliceInclusive(complete, 7).length, 7, "and a week of it holds seven rows, not eight");

  // The premise, pinned alongside: the rollup only has dates with data.
  const schema = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8");
  const view = schema.slice(schema.indexOf("CREATE VIEW daily_rollup"));
  const spine = view.slice(view.indexOf("FROM ("), view.indexOf(") d"));
  assert.ok(!/generate_series/.test(spine), "the rollup must not invent a row per calendar day");
});

test(`[${ZONE}] the window investigation is GET-only and names every absent day against Shopify`, () => {
  const inv = readFileSync(new URL("../scripts/investigate-window.mjs", import.meta.url), "utf8");
  const code = inv.replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  const methods = [...new Set([...code.matchAll(/method:\s*"([A-Z]+)"/g)].map((m) => m[1]))];
  assert.deepEqual(methods, ["GET"], "a read-only investigation issues GET and nothing else");
  for (const verb of ["POST", "PUT", "PATCH", "DELETE"]) assert.ok(!new RegExp(`"${verb}"`).test(code), `${verb} must not appear`);
  assert.ok(!/writeFileSync|mkdirSync/.test(code), "it writes nothing to disk");
  assert.match(code, /\/api\/admin\/reconcile\?start=/, "it must compare the store against a fresh Shopify read");
  assert.match(code, /absent days/, "and name the absent days");
  assert.match(code, /MISSING DATA — Shopify has orders, store has nothing/, "distinguishing missing data");
  assert.match(code, /genuinely no Shopify orders that day/, "from a genuinely empty day");
  assert.ok(!/console\.\w+\([^)]*\$\{cookie\}/.test(code) && !/say\([^)]*\$\{cookie\}/.test(code), "the cookie is never printed");
});
