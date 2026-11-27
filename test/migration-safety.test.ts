/**
 * The migration, applied to a database that already holds figures.
 *
 * Reading a diff and concluding "this changes nothing" is an argument. This is
 * the measurement: build a database in the shape production is in TODAY, from
 * the schema as it stands on origin/main; fill it with sales, geography,
 * traffic and the channel rows a live database has; write down every total the
 * dashboard reads; apply the new schema over the top; and read every total
 * again.
 *
 * Every figure must be identical, and every eligibility verdict with it. The
 * fixture is the real previous schema, captured with `git show
 * origin/main:lib/db/schema.sql`, so this is the actual upgrade path and not a
 * hand-written approximation of one.
 *
 * What it is specifically built to catch, because each would be invisible in a
 * diff:
 *
 *   - `canonical` arriving NULL on every existing row and a view somewhere
 *     treating NULL as "not eligible", which would drop every channelled month
 *     to zero;
 *   - the seed INSERT re-running and flipping `included` on a row an operator
 *     had already decided about;
 *   - a `_counted` view being replaced with a different predicate;
 *   - the label backfill rewriting a label somebody set by hand.
 */

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";

const ZONE = process.env.TZ ?? "(unset)";

type Instance = {
  exec(statement: string): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

let before_: string[] = [];
let after_: string[] = [];
let unavailable = "";
let PGlite: typeof import("@electric-sql/pglite").PGlite | null = null;

/** Splits a schema file the way scripts/migrate.mjs does, so this is that path. */
const statements = (sql: string) =>
  sql.split(/;\s*$/m).map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

before(async () => {
  try {
    ({ PGlite } = await import("@electric-sql/pglite"));
    before_ = statements(await readFile(new URL("./fixtures/schema-before-rebuild.sql", import.meta.url), "utf8"));
    after_ = statements(await readFile(new URL("../lib/db/schema.sql", import.meta.url), "utf8"));
  } catch (error) {
    unavailable = error instanceof Error ? error.message : String(error);
  }
});

const skipIfUnavailable = (t: { skip(reason: string): void }) =>
  unavailable ? (t.skip(`PGlite unavailable: ${unavailable}`), true) : false;

/**
 * A database in the shape production is in, with figures in it.
 *
 * The channel rows are seeded as a LIVE database has them rather than as the
 * schema's own seed would leave them: `web` disabled because that correction
 * was already applied, `draft orders` present, and a label edited by hand — so
 * the test can tell a migration that respects an operator's decisions from one
 * that overwrites them.
 */
async function liveDatabase(): Promise<Instance> {
  const db = (await new PGlite!()) as unknown as Instance;
  for (const statement of before_) await db.exec(statement);

  await db.exec(`
    UPDATE sales_channels SET included = false WHERE channel = 'web';
    INSERT INTO sales_channels (channel, label, included, note)
    VALUES ('draft orders', 'Draft Orders', true, 'Genuine Shopify Draft Orders')
    ON CONFLICT (channel) DO UPDATE SET included = true;
    INSERT INTO sales_channels (channel, label, included, note)
    VALUES ('shiprocket smart cart', 'Smart Cart renamed by hand', false, 'decided already')
    ON CONFLICT (channel) DO NOTHING;
  `);

  // Four months of figures across all four reporting tables, including the two
  // partitions that actually exist in production: rows written before the
  // channel column (channel = '') and rows written after it.
  await db.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, cancelled, cancelled_revenue) VALUES
      ('2023-11-05', 'shopify', '',              120, 480000.50, 3, 12000.00),
      ('2024-04-11', 'shopify', 'online store',   64, 255000.25, 1,  4000.00),
      ('2024-04-11', 'shopify', 'fastrr checkout',41, 161000.75, 0,     0.00),
      ('2024-04-11', 'shopify', 'web',             9,  36000.00, 0,     0.00),
      ('2024-04-11', 'shopify', 'shopify pos',     7,  28000.00, 0,     0.00),
      ('2024-04-11', 'shiprocket', '',            12,  48000.00, 0,     0.00);

    INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
      ('2023-11-05', 'shopify', 'Delhi', 'New Delhi', '110001', '',               120, 480000.50),
      ('2024-04-11', 'shopify', 'Delhi', 'New Delhi', '110001', 'online store',    64, 255000.25),
      ('2024-04-11', 'shopify', '',      '',          '',       'fastrr checkout', 41, 161000.75),
      ('2024-04-11', 'shopify', 'Delhi', 'New Delhi', '110001', 'web',              9,  36000.00);

    INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue) VALUES
      ('2023-11-05', 'Delhi', 'New Delhi', '',               4100, 120, 480000.50),
      ('2024-04-11', 'Delhi', 'New Delhi', '',               3900,   0,      0.00),
      ('2024-04-11', 'Delhi', 'New Delhi', 'online store',      0,  64, 255000.25),
      ('2024-04-11', '',      '',          'fastrr checkout',    0,  41, 161000.75),
      ('2024-04-11', 'Delhi', 'New Delhi', 'web',               0,   9,  36000.00);

    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue) VALUES
      ('2023-11-05', 'google',  'cpc',     'brand',   '/', '',                2200, 120, 480000.50),
      ('2024-04-11', 'google',  'cpc',     'brand',   '/', 'online store',       0,  64, 255000.25),
      ('2024-04-11', '',        '',        '',        '/', 'fastrr checkout',    0,  41, 161000.75),
      ('2024-04-11', 'facebook','paid',    'retarget','/', 'web',                0,   9,  36000.00);
  `);
  return db;
}

/** Every figure and verdict the dashboard reads, as one comparable snapshot. */
async function snapshot(db: Instance): Promise<Record<string, unknown>> {
  const one = async (label: string, text: string) =>
    [label, (await db.query(text)).rows] as const;

  const parts = await Promise.all([
    one("ledger", `SELECT to_char(date,'YYYY-MM-DD') d, channel, counted, orders, revenue::text, cancelled
                   FROM commerce_daily_counted ORDER BY 1,2,3`),
    one("pincode", `SELECT to_char(date,'YYYY-MM-DD') d, channel, counted, orders, revenue::text
                    FROM order_geo_daily_counted ORDER BY 1,2,3`),
    one("city", `SELECT to_char(date,'YYYY-MM-DD') d, channel, counted, sessions, orders, revenue::text
                 FROM geo_daily_counted ORDER BY 1,2,3`),
    one("traffic", `SELECT to_char(date,'YYYY-MM-DD') d, source, channel, counted, orders, revenue::text
                    FROM traffic_daily_counted ORDER BY 1,2,3,4`),
    one("channels", `SELECT channel, label, included, note FROM sales_channels ORDER BY channel`),
    one("counted_totals", `
      SELECT 'ledger' AS t, SUM(orders)::int AS o, SUM(revenue)::text AS r
        FROM commerce_daily_counted WHERE counted AND source = 'shopify'
      UNION ALL SELECT 'pincode', SUM(orders)::int, SUM(revenue)::text
        FROM order_geo_daily_counted WHERE counted AND source = 'shopify'
      UNION ALL SELECT 'city', SUM(orders)::int, SUM(revenue)::text
        FROM geo_daily_counted WHERE counted
      UNION ALL SELECT 'traffic', SUM(orders)::int, SUM(revenue)::text
        FROM traffic_daily_counted WHERE counted
      ORDER BY 1`),
  ]);
  return Object.fromEntries(parts);
}

test(`[${ZONE}] the migration changes no figure and no eligibility verdict`, async (t) => {
  if (skipIfUnavailable(t)) return;
  const db = await liveDatabase();
  const was = await snapshot(db);

  // Exactly what `npm run build` does on a deploy, over the live database.
  for (const statement of after_) {
    try {
      await db.exec(statement);
    } catch (error) {
      assert.fail(
        `the migration failed on an existing database:\n  ${statement.split("\n").find((l) => l.trim() && !l.trim().startsWith("--")) ?? statement}\n  ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const now = await snapshot(db);
  // Totals first, because that is the question in one line.
  assert.deepEqual(now.counted_totals, was.counted_totals,
    "the counted totals of all four tables must be identical after the migration");
  // Then row by row, so a change that happens to net out is still caught.
  for (const part of ["ledger", "pincode", "city", "traffic"]) {
    assert.deepEqual(now[part], was[part], `${part} changed`);
  }

  /*
   * `sales_channels` is the one table the migration does add to, and this test
   * is how that was found rather than assumed.
   *
   * The seed lists two channels a live database has never had a row for —
   * `airth admin dashboard` and `shiprocket smart address` — so they arrive,
   * at `included = false`. That is a change to the table and NOT a change to
   * any verdict: the `_counted` views LEFT JOIN `... AND s.included`, so a
   * disabled row and an absent row both leave `s.channel` NULL and both
   * exclude the channel. The identical totals above are that fact measured;
   * the test below isolates it.
   *
   * So the claim this makes is precise: every pre-existing row is untouched,
   * and anything added is disabled.
   */
  const rowsOf = (part: unknown) => part as Array<Record<string, unknown>>;
  const wasChannels = new Map(rowsOf(was.channels).map((row) => [String(row.channel), row]));
  const nowChannels = new Map(rowsOf(now.channels).map((row) => [String(row.channel), row]));

  for (const [channel, row] of wasChannels) {
    assert.deepEqual(nowChannels.get(channel), row,
      `the migration changed an existing sales_channels row: ${channel}`);
  }
  const added = [...nowChannels.keys()].filter((channel) => !wasChannels.has(channel));
  /*
   * One enabled row is added on purpose, and it is named here so that it stays
   * the only one. `airth fastrr checkout` is the name Shopify has given the
   * Fastrr checkout since about 14 November 2026; the business owner confirmed
   * on 27 November 2026 that it is the same approved channel. Any other row
   * arriving enabled fails below, exactly as before.
   */
  const APPROVED_ENABLED_ADDITION = "airth fastrr checkout";
  for (const channel of added) {
    if (channel === APPROVED_ENABLED_ADDITION) continue;
    assert.equal(nowChannels.get(channel)!.included, false,
      `the migration added ${channel} as ENABLED, which would admit revenue nobody approved`);
  }
  assert.equal(nowChannels.get(APPROVED_ENABLED_ADDITION)?.included, true,
    "the approved rename arrives enabled, so the stored orders under it count without a re-sync");
  // Stated as a figure so a future seed that adds a row is loud.
  assert.deepEqual(added.sort(), ["airth admin dashboard", APPROVED_ENABLED_ADDITION, "shiprocket smart address"],
    "the set of rows this migration adds must be exactly the two documented exclusions and the one approved rename");
});

test(`[${ZONE}] a disabled channel row and no row at all give the same verdict`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The fact the test above rests on, measured on its own.
   *
   * If a disabled row counted differently from a missing one, the two
   * exclusion rows this migration inserts would change revenue — and the
   * change would look like a seed tidy-up in the diff.
   */
  const db = (await new PGlite!()) as unknown as Instance;
  for (const statement of after_) await db.exec(statement);
  await db.exec(`DELETE FROM sales_channels WHERE channel IN ('ghost channel', 'listed but off')`);
  await db.exec(`
    INSERT INTO sales_channels (channel, label, included) VALUES ('listed but off', 'Off', false);
    INSERT INTO commerce_daily (date, source, channel, orders, revenue) VALUES
      ('2024-07-01', 'shopify', 'ghost channel',  5, 5000),
      ('2024-07-01', 'shopify', 'listed but off', 7, 7000),
      ('2024-07-01', 'shopify', 'online store',  11, 11000);
  `);
  const rows = (await db.query(`
    SELECT channel, counted FROM commerce_daily_counted
     WHERE source = 'shopify' AND date = '2024-07-01' ORDER BY channel
  `)).rows;
  const verdicts = new Map(rows.map((row) => [String(row.channel), row.counted]));
  assert.equal(verdicts.get("ghost channel"), false, "a channel with no row must not count");
  assert.equal(verdicts.get("listed but off"), false, "and nor must a disabled one");
  assert.equal(verdicts.get("online store"), true, "while an enabled one still does");
});

test(`[${ZONE}] the migration is idempotent, so a redeploy is a no-op`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // Vercel runs the migration on every build, so it runs on every deploy —
  // including deploys that change nothing. A statement that is not idempotent
  // would then fail a deploy, or worse, succeed differently the second time.
  const db = await liveDatabase();
  for (const statement of after_) await db.exec(statement);
  const once = await snapshot(db);
  for (const statement of after_) await db.exec(statement);
  const twice = await snapshot(db);
  assert.deepEqual(twice, once, "applying the schema twice must leave the same database");
});

test(`[${ZONE}] canonical arrives NULL and changes nothing about eligibility`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The specific risk in this migration, isolated.
   *
   * ADD COLUMN cannot backfill, so `canonical` is NULL on every pre-existing
   * row. If any `_counted` view read it, every channelled month in the
   * database would drop to zero revenue the moment this deployed — and the
   * prepared migration that makes it authoritative says in its own comment
   * that running the view change before the backfill would do exactly that.
   */
  const db = await liveDatabase();
  const before = new Set((await db.query(`SELECT channel FROM sales_channels`)).rows.map((row) => String(row.channel)));
  for (const statement of after_) await db.exec(statement);

  const rows = (await db.query(`SELECT channel, included, canonical FROM sales_channels ORDER BY channel`)).rows;
  assert.ok(rows.length > 0);
  const preexisting = rows.filter((row) => before.has(String(row.channel)));
  assert.ok(preexisting.length > 0, "the fixture database has channel rows of its own");
  assert.ok(
    preexisting.every((row) => row.canonical === null),
    `every pre-existing row must still have canonical NULL, got ${JSON.stringify(preexisting)}`,
  );
  // Rows the seed adds arrive with the column filled — including the one
  // approved enabled addition — and that changes nothing below, because no
  // view reads the column yet.
  for (const row of rows.filter((row) => !before.has(String(row.channel)) && row.included === true)) {
    assert.ok(row.canonical, `${row.channel} arrived enabled without a canonical channel`);
  }

  // And eligibility still rests on `included` alone, which is why that is safe.
  for (const view of ["commerce_daily_counted", "order_geo_daily_counted", "geo_daily_counted", "traffic_daily_counted"]) {
    const definition = (await db.query(
      `SELECT pg_get_viewdef($1::regclass, true) AS def`, [view],
    )).rows[0].def as string;
    assert.ok(/s\.included/.test(definition), `${view} must still read sales_channels.included`);
    assert.ok(
      !/canonical/.test(definition),
      `${view} must NOT read canonical yet — it is NULL everywhere, so it would zero every ` +
      `channelled month. Making it authoritative is the separate, approved migration.`,
    );
  }

  // Non-zero channelled revenue survives, which is the figure that would have
  // vanished. Asserted as a number so a view that returned no rows fails here.
  const channelled = (await db.query(`
    SELECT SUM(orders)::int AS o FROM commerce_daily_counted
     WHERE counted AND source = 'shopify' AND channel <> ''
  `)).rows[0].o;
  assert.equal(Number(channelled), 105, "the channelled months must still count");
});

test(`[${ZONE}] the seed cannot overturn a decision already made`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // `web` was disabled on 8 November 2026 and a label was edited by hand. The
  // seed INSERT lists both rows; ON CONFLICT DO NOTHING is what stops it
  // reversing either, and that is worth an assertion rather than a reading of
  // the SQL.
  const db = await liveDatabase();
  for (const statement of after_) await db.exec(statement);
  const rows = (await db.query(
    `SELECT channel, label, included FROM sales_channels
      WHERE channel IN ('web', 'shiprocket smart cart', 'draft orders') ORDER BY channel`,
  )).rows;
  const byChannel = new Map(rows.map((row) => [String(row.channel), row]));

  assert.equal(byChannel.get("web")!.included, false, "web must stay disabled");
  assert.equal(byChannel.get("draft orders")!.included, true, "draft orders must stay enabled");
  assert.equal(
    byChannel.get("shiprocket smart cart")!.label, "Smart Cart renamed by hand",
    "a hand-edited label must survive the migration",
  );
  assert.equal(byChannel.get("shiprocket smart cart")!.included, false);
});

test(`[${ZONE}] the new tables arrive empty, so a deploy starts nothing`, async (t) => {
  if (skipIfUnavailable(t)) return;
  // A deploy must create the queue and not put anything in it. A rebuild
  // begins when a person asks for one.
  const db = await liveDatabase();
  for (const statement of after_) await db.exec(statement);
  for (const table of ["rebuild_jobs", "rebuild_months"]) {
    const n = (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    assert.equal(Number(n), 0, `${table} must be created empty`);
  }
  // And they must be real, with their constraints, not merely named.
  await assert.rejects(
    () => db.exec(`INSERT INTO rebuild_jobs (id, status, from_month, to_month)
                   VALUES ('x', 'nonsense', '2023-11', '2023-11')`),
    /violates check constraint/i,
  );
});

test(`[${ZONE}] nothing in the migration writes to a reporting table`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The strongest single statement about this deployment, made structurally.
   *
   * Every statement the migration adds is read here and checked against the
   * four tables that hold figures. A DELETE, UPDATE or INSERT naming one of
   * them would be a historical write, which needs separate approval — so it
   * must not be able to arrive inside a migration that runs automatically on
   * every deploy.
   */
  const added = after_.filter((statement) => !before_.includes(statement));
  assert.ok(added.length > 0, "there must be new statements for this test to be about");

  const reporting = ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily", "platform_daily"];
  const offenders: string[] = [];
  for (const statement of added) {
    const code = statement
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    for (const table of reporting) {
      // The _counted views are CREATE OR REPLACE VIEW and name these tables;
      // a view definition reads, it does not write.
      if (/^\s*CREATE OR REPLACE VIEW/i.test(code)) continue;
      if (new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|TRUNCATE)\\s+${table}\\b`, "i").test(code)) {
        offenders.push(`${table}: ${code.split("\n")[0]}`);
      }
    }
  }
  assert.deepEqual(offenders, [],
    `a migration must not write figures; these statements do:\n  ${offenders.join("\n  ")}`);
});

test(`[${ZONE}] the approved alias is enabled even where the dashboard already created the row disabled`, async (t) => {
  if (skipIfUnavailable(t)) return;
  /*
   * The row may already exist with included = false: the dashboard writes one
   * the first time its switch is touched, exactly like the insert below, and a
   * seed that does nothing on conflict would leave every order under it
   * uncounted after the deploy. So the migration enables it — once. The second
   * half matters as much: after that one application, a decision made in the
   * dashboard is left alone by every deploy that follows.
   */
  const db = await liveDatabase();
  await db.exec(`
    INSERT INTO sales_channels (channel, label, included, note, updated_at)
    VALUES ('airth fastrr checkout', 'airth fastrr checkout', false, 'Set from the dashboard', now())
  `);
  await db.exec(`
    INSERT INTO commerce_daily (date, source, channel, orders, revenue, cancelled, cancelled_revenue) VALUES
      ('2026-11-15', 'shopify', 'airth fastrr checkout', 69, 272944.95, 0, 0),
      ('2026-11-15', 'shopify', 'online store',           3,   7937.20, 0, 0)
  `);
  const counted = async () => Number((await db.query(
    `SELECT COALESCE(SUM(orders) FILTER (WHERE counted), 0)::int AS orders
     FROM commerce_daily_counted WHERE date = '2026-11-15'`,
  )).rows[0].orders);
  const row = async () => (await db.query(
    `SELECT included, canonical, label FROM sales_channels WHERE channel = 'airth fastrr checkout'`,
  )).rows[0];
  assert.equal(await counted(), 3, "before the migration the day reads as the storefront's three orders");

  for (const statement of after_) await db.exec(statement);
  assert.deepEqual(await row(), { included: true, canonical: "Fastrr Checkout", label: "Fastrr Checkout" },
    "the existing disabled row is enabled and mapped");
  assert.equal(await counted(), 72, "and the orders stored under it count, with no re-sync");

  // Idempotent: a second deploy changes nothing.
  for (const statement of after_) await db.exec(statement);
  assert.deepEqual(await row(), { included: true, canonical: "Fastrr Checkout", label: "Fastrr Checkout" });

  // A later decision from the dashboard is respected by every deploy after it.
  await db.exec(`UPDATE sales_channels SET included = false, updated_at = now() WHERE channel = 'airth fastrr checkout'`);
  for (const statement of after_) await db.exec(statement);
  assert.equal((await row()).included, false, "once mapped, the migration never re-enables what a person switched off");
  assert.equal(await counted(), 3, "and the figures follow the decision");
});
