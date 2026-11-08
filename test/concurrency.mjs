/**
 * The claim and the write fence under REAL concurrency: two live connections.
 *
 * Separate from `npm test` because it needs something the suite does not have.
 * Every other database test runs against PGlite, which is one Postgres
 * session: statements are serialised and two transactions never hold locks at
 * the same time. That is enough to prove the claim is ATOMIC — a SELECT
 * followed by an UPDATE fails those tests — and it cannot reach
 * `FOR UPDATE SKIP LOCKED` at all, because there is never a locked row to
 * skip. Removing the clause leaves the whole suite passing, and closing that
 * gap is what this exists for.
 *
 * ---------------------------------------------------------------------------
 * How to run it
 *
 *   1. Put the connection string in .env.test.local, which git ignores:
 *
 *        TEST_DATABASE_URL=postgres://...
 *
 *   2. npm run test:concurrency
 *
 * Or export TEST_DATABASE_URL in a shell and run it there. Either way the
 * string never enters a chat, a commit, or this file.
 *
 * ---------------------------------------------------------------------------
 * What it refuses to do
 *
 * This script creates a schema, writes to it, and drops it. Every refusal
 * below exists because "I pasted the wrong URL" is the only realistic way that
 * would ever reach real figures:
 *
 *   - It NEVER reads DATABASE_URL as a target. The production string is read
 *     for one purpose only: to refuse a target that resolves to the same place.
 *   - It refuses a target whose reporting tables hold any rows. A schema-only
 *     branch and a synthetic database both have none; a branch copied with
 *     data has thousands, and that is the check that cannot be fooled by a
 *     hostname.
 *   - It refuses a transaction-pooled endpoint. PgBouncer in transaction mode
 *     hands a different backend to each statement, so an open transaction's
 *     locks would not be held across statements and every result here would be
 *     meaningless rather than wrong.
 *   - It works only inside its own schema, with `search_path` set to that
 *     schema alone, so an unqualified CREATE or INSERT cannot land in `public`.
 *     It verifies `public` is untouched before it finishes.
 *   - Every session carries bounded statement, lock and idle-in-transaction
 *     timeouts, so nothing can hang.
 *   - Nothing prints the connection string. Messages are scrubbed of anything
 *     URL-shaped before they reach the console.
 */

import { readFileSync } from "node:fs";
import { deepStrictEqual } from "node:assert/strict";
import pg from "pg";

/**
 * Order-independent deep equality.
 *
 * These comparisons were `JSON.stringify(a) === JSON.stringify(b)`, which
 * compares two objects by the order their keys happen to have been inserted in.
 * Check 13 failed on exactly that: the expected counts are built in this
 * file's own table order while `readSnapshot` returns them ORDER BY
 * table_name, so identical data compared unequal. A test that fails on key
 * order is a test that reports defects in working code.
 *
 * `deepStrictEqual` is the canonical answer and does not care about key order.
 * It throws rather than returning a verdict, so this wraps it — and every
 * shape comparison below goes through it, not just the one that failed.
 */
const sameShape = (a, b) => {
  try { deepStrictEqual(a, b); return true; } catch { return false; }
};

// ===========================================================================
// Nothing here may leak a credential
// ===========================================================================

/** Removes anything URL-shaped or password-shaped from text bound for the console. */
const scrub = (text) =>
  String(text ?? "")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/password\s*=\s*\S+/gi, "password=[redacted]")
    .replace(/:[^:@/\s]+@/g, ":[redacted]@");

const say = (...parts) => console.log(parts.map(scrub).join(" "));
const complain = (...parts) => console.error(parts.map(scrub).join(" "));

/** Host and database only, for a message that identifies a target without exposing it. */
function describe(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.split(".");
    // First label masked: enough to tell two branches apart, not enough to reuse.
    const masked = host.length > 1 ? [`${host[0].slice(0, 4)}…`, ...host.slice(1)].join(".") : "…";
    return `${masked}${parsed.pathname}`;
  } catch {
    return "(unparseable)";
  }
}

// ===========================================================================
// The target, and every reason to refuse it
// ===========================================================================

const raw = process.env.TEST_DATABASE_URL;
const url = typeof raw === "string" ? raw.trim() : "";

if (!url) {
  // console.log rather than say(): this block is a fixed instruction with no
  // secret in it, and the scrubber would redact the example placeholder.
  console.log([
    "",
    "TEST_DATABASE_URL is not set, so the real-concurrency checks did not run.",
    "They need two live Postgres connections, which PGlite cannot provide.",
    "",
    "  1. Put the connection string in .env.test.local, which git ignores:",
    "",
    "       TEST_DATABASE_URL=<the connection string>",
    "",
    "  2. npm run test:concurrency",
    "",
    "Use a schema-only branch, or a separate database holding synthetic data only,",
    "and the DIRECT endpoint rather than the pooled one. This script creates a",
    "schema, writes to it, and drops it, and it refuses any target whose reporting",
    "tables hold rows.",
    "",
  ].join("\n"));
  process.exit(0);
}

/**
 * The production string is read for exactly one reason: to refuse a target
 * that resolves to the same database. It is never used to connect.
 */
const live = typeof process.env.DATABASE_URL === "string" ? process.env.DATABASE_URL.trim() : "";

const refuse = (why, remedy) => {
  complain(`\nRefusing to run: ${why}\n`);
  if (remedy) complain(`${remedy}\n`);
  process.exit(1);
};

let target;
try {
  target = new URL(url);
} catch {
  refuse("TEST_DATABASE_URL is not a URL this script can parse.");
}
if (!/^postgres(ql)?:$/i.test(target.protocol)) {
  refuse("TEST_DATABASE_URL is not a postgres:// URL.");
}

// ---- 1. It must not be production, by identity rather than by appearance.
if (live) {
  let production;
  try { production = new URL(live); } catch { production = null; }
  const sameHost = production && production.hostname.toLowerCase() === target.hostname.toLowerCase();
  const samePath = production && production.pathname === target.pathname;
  if (url === live || (sameHost && samePath)) {
    refuse(
      "TEST_DATABASE_URL resolves to the same host and database as DATABASE_URL.",
      "Create a separate branch or database. This script drops a schema.",
    );
  }
}

// ---- 2. A transaction-pooled endpoint cannot hold a lock across statements.
if (/-pooler\./i.test(target.hostname) || /pgbouncer=true/i.test(target.search)) {
  refuse(
    "TEST_DATABASE_URL is a transaction-pooled endpoint.",
    "PgBouncer in transaction mode gives each statement a different backend, so an open " +
    "transaction's locks are not held across statements and every result here would be " +
    "meaningless. Use the direct endpoint — Neon's is the same host without '-pooler'.",
  );
}

// ---- 3. Bounded, so nothing can hang.
const STATEMENT_TIMEOUT_MS = 15_000;
const LOCK_TIMEOUT_MS = 5_000;
const IDLE_IN_TRANSACTION_MS = 20_000;
const CONNECT_TIMEOUT_S = 15;

/** This run's own schema. Everything is created in it and it is dropped at the end. */
const SCHEMA = `airth_concurrency_${process.pid}_${Date.now().toString(36)}`;

const schemaSql = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8")
  .split(/;\s*$/m).map((s) => s.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

// ===========================================================================
// Reporting
// ===========================================================================

let failures = 0;
let ran = 0;
const check = (ok, what, detail = "") => {
  ran += 1;
  if (ok) {
    say(`  ${String(ran).padStart(2, " ")}. ok    ${what}`);
  } else {
    failures += 1;
    complain(`  ${String(ran).padStart(2, " ")}. FAIL  ${what}${detail ? `\n          ${detail}` : ""}`);
  }
};

// ===========================================================================
// Connections
// ===========================================================================

/**
 * A client bounded by timeouts and confined to this run's schema.
 *
 * `search_path` is the schema ALONE. Without `public` on it, an unqualified
 * CREATE TABLE or INSERT cannot land outside this run's own space even if a
 * statement in schema.sql forgot to qualify something.
 */
async function connect({ confined = true } = {}) {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_S * 1000,
    // Explicit, so libpq-style PG* environment variables cannot redirect this.
    application_name: "airth-concurrency-check",
  });
  await client.connect();
  await client.query(`SET statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
  await client.query(`SET lock_timeout = ${LOCK_TIMEOUT_MS}`);
  await client.query(`SET idle_in_transaction_session_timeout = ${IDLE_IN_TRANSACTION_MS}`);
  if (confined) await client.query(`SET search_path TO ${SCHEMA}`);
  return client;
}

/**
 * The Neon-shaped client the application's own helpers expect.
 *
 * So the restore-point section exercises takeSnapshot and restoreSnapshot
 * themselves against real Postgres, rather than a copy of their SQL.
 */
function adapt(client) {
  const tagged = async (strings, ...params) => {
    const text = strings.reduce(
      (acc, part, index) => acc + part + (index < params.length ? `$${index + 1}` : ""),
      "",
    );
    return (await client.query(text, params)).rows;
  };
  return Object.assign(tagged, {
    query: async (text, params) => (await client.query(text, params ?? [])).rows,
    transaction: async (build) => {
      const txn = { query: (text, params) => ({ text, params: params ?? [] }) };
      const queries = build(txn);
      await client.query("BEGIN");
      try {
        for (const q of queries) await client.query(q.text, q.params);
        await client.query("COMMIT");
        return [];
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
  });
}

// ===========================================================================
// The statements under test, imported rather than transcribed
// ===========================================================================

/*
 * This file used to keep its own copy of the claim, and a check that compared
 * the copy with the application's text. Both were wrong.
 *
 * The copy drifted the moment the real statement gained an explanatory
 * comment. And the comparison could never have passed in the first place: it
 * normalised `${...}` to `$` on the application's side while the copy used
 * `$1`, so it was comparing two dialects of the same statement and declaring
 * them different. A drift check that cannot pass is worse than none, because
 * it looks like coverage.
 *
 * So there is no copy. `CLAIM_SQL` and the fence are exported from
 * lib/sync/rebuild.ts with positional parameters, and what runs below is the
 * production statement itself.
 */
const { CLAIM_SQL, FENCE_SQL, MAX_ATTEMPTS, LEASE_MINUTES } =
  await import("../lib/sync/rebuild.ts");

/**
 * The same statement with the clause removed, DERIVED from the real one.
 *
 * Only to show what the clause is for. Derived rather than written out, so it
 * cannot describe a statement the application does not send.
 */
const CLAIM_WITHOUT_SKIP_LOCKED = CLAIM_SQL.replace("FOR UPDATE SKIP LOCKED", "FOR UPDATE");

const claim = (client, token) =>
  client.query(CLAIM_SQL, ["job", MAX_ATTEMPTS, LEASE_MINUTES, token])
    .then((r) => r.rows[0]?.month ?? null);

// ===========================================================================
// Run
// ===========================================================================

async function main() {
  say(`\nTarget: ${describe(url)}`);
  say(`Schema: ${SCHEMA}  (created, used, then dropped)\n`);

  // An unconfined client, used ONLY for the safety checks and the final
  // teardown — the one place that needs to look outside this run's schema.
  const admin = await connect({ confined: false });

  try {
    // ---- 4. The target must hold no real figures.
    //
    // The check that cannot be fooled by a hostname. A schema-only branch and a
    // synthetic database both have no rows in these tables; a branch copied
    // with data has thousands.
    const populated = [];
    for (const table of ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily"]) {
      const exists = await admin.query(
        `SELECT to_regclass('public.' || $1) IS NOT NULL AS present`, [table],
      );
      if (!exists.rows[0].present) continue;
      const count = await admin.query(`SELECT count(*)::int AS n FROM public.${table}`);
      const n = Number(count.rows[0].n) || 0;
      if (n > 0) populated.push(`${table}: ${n} row(s)`);
    }
    if (populated.length) {
      refuse(
        `the target's reporting tables hold data, so it is not a synthetic or schema-only ` +
        `database:\n  ${populated.join("\n  ")}`,
        "Use a schema-only branch, or a database with synthetic data only.",
      );
    }
    say("  Target holds no reporting data. Proceeding.\n");

    // What `public` looked like before this run touched anything, so the
    // containment check at the end is a comparison rather than a guess at
    // what should be there.
    const publicTablesBefore = (await admin.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    )).rows.map((row) => row.tablename).join(",");

    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.query(`SET search_path TO ${SCHEMA}`);
    for (const statement of schemaSql) await admin.query(statement);

    const a = await connect();
    const b = await connect();

    try {
      const seed = async (months) => {
        await admin.query(`DELETE FROM rebuild_months`);
        await admin.query(`DELETE FROM rebuild_jobs`);
        await admin.query(
          `INSERT INTO rebuild_jobs (id, from_month, to_month) VALUES ('job', $1, $2)`,
          [months[0], months[months.length - 1]],
        );
        await admin.query(
          `INSERT INTO rebuild_months (job_id, month) SELECT 'job', unnest($1::text[])`,
          [months],
        );
      };

      say("Concurrency — twelve checks over two live connections\n");

      // ------------------------------------------------------------- 1
      // Nothing to compare: the statement executed below IS the application's
      // export. What is worth asserting is the property that makes it safe to
      // run concurrently at all — that it is ONE statement.
      const bare = CLAIM_SQL.replace(/--[^\n]*/g, " ");
      check(
        /FOR UPDATE SKIP LOCKED/.test(CLAIM_SQL)
          && /UPDATE rebuild_months m/.test(CLAIM_SQL)
          && !bare.includes(";")
          && CLAIM_SQL.includes("$1") && CLAIM_SQL.includes("$4")
          && !/\$\{/.test(CLAIM_SQL),
        "the claim executed here is the application's own single statement",
        "CLAIM_SQL must take the lock, update in the same statement, carry no separator, " +
        "and interpolate nothing",
      );

      // ------------------------------------------------------- 2 and 3
      // A claims inside an OPEN transaction, so A's row lock is held while B
      // claims. This is the contention PGlite cannot produce.
      await seed(["2023-11", "2023-12", "2024-01"]);
      await a.query("BEGIN");
      const aMonth = await claim(a, "token-a");
      const bMonth = await claim(b, "token-b");
      await a.query("COMMIT");

      check(aMonth === "2023-11", "the first worker claims the first month", `got ${aMonth}`);
      check(
        bMonth === "2023-12",
        "a second worker SKIPS the locked row and takes the next month",
        `got ${bMonth} — null would mean it came back empty, which is the throughput ` +
        `failure SKIP LOCKED prevents`,
      );

      // ------------------------------------------------------------- 4
      // The same contention without the clause must WAIT. Measured by a short
      // statement timeout, with lock_timeout disabled for this transaction so
      // the wait is not cut short by the global bound instead.
      await seed(["2023-11", "2023-12", "2024-01"]);
      await a.query("BEGIN");
      await claim(a, "token-a");
      let blockedCode = null;
      try {
        await b.query("BEGIN");
        await b.query("SET LOCAL lock_timeout = 0");
        await b.query("SET LOCAL statement_timeout = 1500");
        await b.query(CLAIM_WITHOUT_SKIP_LOCKED, ["job", MAX_ATTEMPTS, LEASE_MINUTES, "token-b"]);
        await b.query("COMMIT");
      } catch (error) {
        blockedCode = error.code ?? null;
        await b.query("ROLLBACK").catch(() => {});
      }
      await a.query("COMMIT");
      check(
        // 57014 query_canceled (statement timeout) or 55P03 lock_not_available.
        blockedCode === "57014" || blockedCode === "55P03",
        "without SKIP LOCKED the same claim BLOCKS on the locked row",
        blockedCode === null
          ? "it did not block, so this environment is not reproducing lock contention and " +
            "nothing else in this section can be trusted"
          : `it failed with ${blockedCode}, which is not a wait`,
      );

      // --------------------------------------------------------- 5 to 7
      await seed(["2023-11", "2023-12", "2024-01", "2024-02"]);
      const raced = await Promise.all([
        claim(a, "race-a"), claim(b, "race-b"),
        claim(a, "race-a2"), claim(b, "race-b2"),
      ]);
      const taken = raced.filter(Boolean);
      check(taken.length === 4, "four racing claims all get work", `got ${taken.join(", ") || "none"}`);
      check(new Set(taken).size === 4, "and no month is claimed twice", `got ${taken.join(", ")}`);
      const fifth = await claim(a, "race-a3");
      check(fifth === null, "a fifth claim finds nothing left", `got ${fifth}`);

      // -------------------------------------------------------- 8 to 11
      // Lease expiry and stale-worker protection of the reporting rows.
      await seed(["2024-05"]);
      await admin.query(
        `UPDATE rebuild_months SET status = 'running', lease_token = 'stale',
                lease_until = now() + interval '5 minutes' WHERE month = '2024-05'`,
      );
      const write = async (client, token, orders) => {
        await client.query("BEGIN");
        try {
          await client.query(FENCE_SQL, ["job", "2024-05", token]);
          await client.query(`DELETE FROM commerce_daily WHERE source = 'shopify'`);
          await client.query(
            `INSERT INTO commerce_daily (date, source, channel, orders, revenue)
             VALUES ('2024-05-01', 'shopify', 'online store', $1, $2)`,
            [orders, orders * 100],
          );
          await client.query("COMMIT");
          return true;
        } catch {
          await client.query("ROLLBACK").catch(() => {});
          return false;
        }
      };

      check(await write(a, "stale", 10), "a worker that owns the month can write");

      // The lease expires and a new worker takes the month.
      await admin.query(
        `UPDATE rebuild_months SET lease_token = 'owner', lease_until = now() + interval '5 minutes'
          WHERE month = '2024-05'`,
      );
      check(await write(b, "owner", 42), "the new owner can write after the lease moved");
      check(
        (await write(a, "stale", 10)) === false,
        "the STALE worker's write is refused, with two real connections",
      );
      const left = await admin.query(`SELECT orders FROM commerce_daily WHERE source = 'shopify'`);
      check(
        Number(left.rows[0]?.orders) === 42,
        "and the data left standing is the new owner's",
        `found ${left.rows[0]?.orders}`,
      );

      // ------------------------------------------------------------ 12
      // A fenced write holds the claim row, so a competing claim cannot take
      // the month out from under a write in progress.
      await seed(["2024-05", "2024-06"]);
      await admin.query(
        `UPDATE rebuild_months SET status = 'running', lease_token = 'holder',
                lease_until = now() + interval '5 minutes' WHERE month = '2024-05'`,
      );
      await a.query("BEGIN");
      await a.query(FENCE_SQL, ["job", "2024-05", "holder"]);
      const stolen = await claim(b, "thief");
      await a.query("COMMIT");
      check(
        stolen === "2024-06",
        "a claim arriving during a fenced write skips that month rather than taking it",
        `got ${stolen}`,
      );

      // =====================================================================
      // The restore point, against real Postgres
      // =====================================================================
      say("\nRestore point — a populated month and an empty one\n");

      const { takeSnapshot, restoreSnapshot, readSnapshot } =
        await import("../lib/sync/restore-point.ts");
      const sql = adapt(admin);

      // ---- populated
      await admin.query(`
        DELETE FROM commerce_daily; DELETE FROM order_geo_daily;
        DELETE FROM geo_daily; DELETE FROM traffic_daily;
      `);
      await admin.query(`
        INSERT INTO commerce_daily (date, source, channel, orders, revenue, cancelled, cancelled_revenue) VALUES
          ('2023-11-05', 'shopify',    '',             120, 480000.50, 3, 12000.00),
          ('2023-11-18', 'shopify',    'online store',  64, 255000.25, 1,  4000.00),
          ('2023-11-18', 'shiprocket', '',              12,  48000.00, 0,     0.00),
          ('2023-12-02', 'shopify',    'online store',  40, 160000.00, 0,     0.00);
        INSERT INTO order_geo_daily (date, source, state, city, pincode, channel, orders, revenue) VALUES
          ('2023-11-05', 'shopify', 'Delhi', 'New Delhi', '110001', '',             120, 480000.50),
          ('2023-11-18', 'shopify', '',      '',          '',       'online store',  64, 255000.25),
          ('2023-12-02', 'shopify', 'Delhi', 'New Delhi', '110001', 'online store',  40, 160000.00);
        INSERT INTO geo_daily (date, state, city, channel, sessions, orders, revenue) VALUES
          ('2023-11-05', 'Delhi', 'New Delhi', '',             4100, 120, 480000.50),
          ('2023-11-18', 'Delhi', 'Bengaluru', 'online store',    0,  64, 255000.25),
          ('2023-12-02', 'Delhi', 'New Delhi', 'online store',    0,  40, 160000.00);
        INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions, orders, revenue) VALUES
          ('2023-11-05', 'google', 'cpc', 'brand', '/', '',              2200, 120, 480000.50),
          ('2023-11-18', '',       '',    '',      '/', 'online store',     0,  64, 255000.25),
          ('2023-12-02', 'google', 'cpc', 'brand', '/', 'online store',     0,  40, 160000.00);
      `);
      const snapshotOf = async () => ({
        ledger: (await admin.query(
          `SELECT date, source, channel, orders, revenue::text FROM commerce_daily ORDER BY 1,2,3`)).rows,
        pincode: (await admin.query(
          `SELECT date, source, state, city, pincode, orders, revenue::text FROM order_geo_daily ORDER BY 1,2,3,4,5`)).rows,
        city: (await admin.query(
          `SELECT date, state, city, channel, sessions, orders, revenue::text FROM geo_daily ORDER BY 1,2,3,4`)).rows,
        traffic: (await admin.query(
          `SELECT date, source, medium, channel, sessions, orders, revenue::text FROM traffic_daily ORDER BY 1,2,3,4`)).rows,
      });
      const was = await snapshotOf();

      /*
       * The expected count is MEASURED, not typed.
       *
       * It was typed, as 8, and it was wrong: the fixture holds 3 + 2 + 2 + 2
       * = 9 rows in range. The snapshot had captured all nine correctly and
       * the check failed anyway — a test reporting a defect in working code,
       * which costs more than no test.
       *
       * Reading the counts from the tables makes the assertion stronger as
       * well as right: it says the snapshot captured EXACTLY what is in range,
       * per table, rather than matching a number somebody added up.
       */
      const inRange = {};
      for (const table of ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily"]) {
        const counted = await admin.query(
          `SELECT count(*)::int AS n FROM ${table} WHERE date BETWEEN $1::date AND $2::date`,
          ["2023-11-01", "2023-11-30"],
        );
        inRange[table] = Number(counted.rows[0].n) || 0;
      }
      const expected = Object.values(inRange).reduce((sum, n) => sum + n, 0);

      const populatedPoint = await takeSnapshot({
        id: "pilot-2023-11", from: "2023-11", to: "2023-11",
        note: "concurrency run", client: sql,
      });
      const held = Object.fromEntries(populatedPoint.tables.map((e) => [e.table, e.rows]));
      check(
        populatedPoint.totalRows === expected && sameShape(held, inRange),
        `a populated month is copied exactly: ${expected} row(s) in range, per table`,
        `in range ${JSON.stringify(inRange)} but held ${JSON.stringify(held)}`,
      );
      check(
        sameShape(await snapshotOf(), was),
        "and taking the restore point changed no figure",
      );

      // Wrecked the way a short Shopify response would, then restored.
      await admin.query(`
        DELETE FROM commerce_daily  WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
        DELETE FROM order_geo_daily WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
        DELETE FROM geo_daily       WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
        DELETE FROM traffic_daily   WHERE date BETWEEN '2023-11-01' AND '2023-11-30';
        INSERT INTO commerce_daily (date, source, channel, orders, revenue)
        VALUES ('2023-11-05', 'shopify', 'online store', 7, 1234.56);
      `);
      const wrecked = !sameShape(await snapshotOf(), was);
      await restoreSnapshot("pilot-2023-11", sql);
      check(
        wrecked && sameShape(await snapshotOf(), was),
        "a wrecked populated month is restored row for row",
      );
      // All four tables now hold a December row, so this covers all four
      // rather than only the ledger — a restore scoped to one month must leave
      // every neighbouring row in every table alone.
      const decemberRows = {};
      for (const table of ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily"]) {
        const row = (await admin.query(
          `SELECT orders FROM ${table} WHERE date = '2023-12-02'`)).rows;
        decemberRows[table] = row.map((r) => Number(r.orders));
      }
      check(
        Object.values(decemberRows).every((orders) => orders.length === 1 && orders[0] === 40),
        "and December, in all four tables, is untouched by a November restore",
        `found ${JSON.stringify(decemberRows)}`,
      );

      // ---- empty
      const emptyTaken = await takeSnapshot({
        id: "pilot-2024-03", from: "2024-03", to: "2024-03", client: sql,
      });
      check(emptyTaken.totalRows === 0, "an empty month is a legitimate restore point");
      await admin.query(`
        INSERT INTO commerce_daily (date, source, channel, orders, revenue)
        VALUES ('2024-03-09', 'shopify', 'online store', 31, 99000.00);
      `);
      await restoreSnapshot("pilot-2024-03", sql);
      const marchLeft = (await admin.query(
        `SELECT count(*)::int AS n FROM commerce_daily WHERE date BETWEEN '2024-03-01' AND '2024-03-31'`
      )).rows[0].n;
      check(
        Number(marchLeft) === 0,
        "restoring an empty month CLEARS the range rather than skipping it",
        `${marchLeft} row(s) left — the pilot starts from months that hold nothing, so undo has ` +
        `to remove what the rebuild wrote`,
      );
      const marked = await readSnapshot("pilot-2024-03", sql);
      check(Boolean(marked?.restoredAt), "and the restore is recorded on the restore point");

      // =====================================================================
      // Nothing escaped this run's schema
      // =====================================================================
      say("");
      // `public` must be exactly as it was: the same tables, and still no
      // reporting rows. A comparison rather than a guess at what belongs there.
      const publicTablesAfter = (await admin.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
      )).rows.map((row) => row.tablename).join(",");

      let leakedRows = 0;
      for (const table of ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily"]) {
        const exists = await admin.query(
          `SELECT to_regclass('public.' || $1) IS NOT NULL AS present`, [table],
        );
        if (!exists.rows[0].present) continue;
        const count = await admin.query(`SELECT count(*)::int AS n FROM public.${table}`);
        leakedRows += Number(count.rows[0].n) || 0;
      }
      check(
        leakedRows === 0 && publicTablesAfter === publicTablesBefore,
        "every write stayed inside this run's own schema; public is exactly as it was",
        leakedRows > 0
          ? `public reporting rows: ${leakedRows}`
          : `public gained or lost a table during the run`,
      );
    } finally {
      await a.end().catch(() => {});
      await b.end().catch(() => {});
    }
  } catch (error) {
    complain(`\nThe run failed: ${scrub(error?.message ?? error)}`);
    failures += 1;
  } finally {
    // Always, including on a throw: a schema left behind is litter in somebody
    // else's database.
    await admin.query(`SET search_path TO public`).catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }

  say(`\n${ran - failures} of ${ran} checks passed.`);
  say(`Schema ${SCHEMA} dropped.\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  complain(`\nThe concurrency run itself failed: ${scrub(error?.message ?? error)}`);
  process.exit(1);
});
