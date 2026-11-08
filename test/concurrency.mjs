/**
 * The claim under REAL concurrency: two Postgres connections, holding locks.
 *
 * Separate from `npm test` on purpose, because it needs something the suite
 * does not have. Every other database test runs against PGlite, which is one
 * Postgres session: statements are serialised and two transactions never hold
 * locks at the same time. That is enough to prove the claim is ATOMIC — a
 * SELECT followed by an UPDATE fails those tests — and it cannot reach
 * `FOR UPDATE SKIP LOCKED` at all, because there is never a locked row to skip.
 *
 * So this is the gap, closed with two real connections:
 *
 *   1. Worker A claims a month inside an OPEN transaction, holding the row
 *      lock. Worker B claims and must get the NEXT month, not block and not
 *      come back empty.
 *   2. The same contention against a claim written WITHOUT `SKIP LOCKED` must
 *      block until A commits — which is what the clause is there to prevent,
 *      and what makes its presence a measured property rather than a comment.
 *   3. Two workers racing with no transaction held open must, between them,
 *      claim every month exactly once.
 *   4. The write fence must refuse a stale worker's reporting-row write while
 *      the new owner's data stands.
 *
 * ---------------------------------------------------------------------------
 * How to run it
 *
 *   TEST_DATABASE_URL=postgres://... npm run test:concurrency
 *
 * The URL must point at a database that may be WIPED. This script creates its
 * own schema, uses it, and drops it on the way out — it never writes to
 * `public` — but a mistake here must not be able to reach real figures, so it
 * refuses to run against anything whose URL looks like the production branch
 * unless TEST_DATABASE_ALLOW_UNSAFE=1 is also set.
 *
 * A Neon branch is the intended target: isolated, free, created in one click,
 * and deleted afterwards. Any local Postgres works too.
 */

import { readFileSync } from "node:fs";
import pg from "pg";

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  console.log(
    "TEST_DATABASE_URL is not set, so the real-concurrency checks did not run.\n" +
    "They need two live Postgres connections, which PGlite cannot provide.\n\n" +
    "  TEST_DATABASE_URL=postgres://... npm run test:concurrency\n",
  );
  process.exit(0);
}

/**
 * Refuses a URL that looks like the live database.
 *
 * This script drops a schema. Nothing about that is safe to point at
 * production by accident, and "I pasted the wrong URL" is the most likely way
 * it would ever happen.
 */
const PRODUCTION_HINTS = [/\bep-[a-z0-9-]+\.[a-z0-9-]+\.aws\.neon\.tech\b/i];
if (process.env.TEST_DATABASE_ALLOW_UNSAFE !== "1") {
  const live = process.env.DATABASE_URL;
  if (live && url.trim() === live.trim()) {
    console.error("TEST_DATABASE_URL is the same as DATABASE_URL. Refusing: this script drops a schema.");
    process.exit(1);
  }
  for (const hint of PRODUCTION_HINTS) {
    if (hint.test(url) && !/\btest\b|\bstaging\b|\bbranch\b|\bconcurrency\b/i.test(url)) {
      console.error(
        "TEST_DATABASE_URL looks like a Neon production endpoint and does not name a test branch.\n" +
        "Create a branch and use its URL, or set TEST_DATABASE_ALLOW_UNSAFE=1 if you are certain.",
      );
      process.exit(1);
    }
  }
}

const SCHEMA = `airth_concurrency_${process.pid}`;
const schemaSql = readFileSync(new URL("../lib/db/schema.sql", import.meta.url), "utf8")
  .split(/;\s*$/m).map((s) => s.trim())
  .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));

let failures = 0;
let ran = 0;
const check = (ok, what, detail = "") => {
  ran += 1;
  if (ok) {
    console.log(`  ok    ${what}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${what}${detail ? `\n        ${detail}` : ""}`);
  }
};

/** A client already pointed at this run's own schema. */
async function connect() {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query(`SET search_path TO ${SCHEMA}`);
  return client;
}

/**
 * The claim, as lib/sync/rebuild.ts issues it.
 *
 * Kept in step with the real statement by a check below that reads the source
 * and refuses to run if the two have drifted — a concurrency proof about a
 * query the application no longer sends would be worse than no proof.
 */
const CLAIM = `
  WITH next AS (
    SELECT job_id, month
    FROM rebuild_months
    WHERE job_id = $1
      AND attempts < $2
      AND (lease_until IS NULL OR lease_until < now())
      AND status IN ('pending', 'running')
    ORDER BY month
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  UPDATE rebuild_months m
     SET status = 'running',
         attempts = m.attempts + 1,
         lease_until = now() + ($3::int * interval '1 minute'),
         lease_token = $4,
         started_at = COALESCE(m.started_at, now()),
         finished_at = NULL
    FROM next
   WHERE m.job_id = next.job_id AND m.month = next.month
  RETURNING m.month, m.attempts`;

/** The same statement with the clause removed, to show what it is for. */
const CLAIM_WITHOUT_SKIP_LOCKED = CLAIM.replace("FOR UPDATE SKIP LOCKED", "FOR UPDATE");

const claim = (client, jobId, token) =>
  client.query(CLAIM, [jobId, 3, 5, token]).then((r) => r.rows[0]?.month ?? null);

async function main() {
  const setup = new pg.Client({ connectionString: url });
  await setup.connect();
  console.log(`\nUsing schema ${SCHEMA} on the configured test database.\n`);
  await setup.query(`CREATE SCHEMA ${SCHEMA}`);
  await setup.query(`SET search_path TO ${SCHEMA}`);
  for (const statement of schemaSql) await setup.query(statement);

  // The statement under test must be the one the application sends.
  const source = readFileSync(new URL("../lib/sync/rebuild.ts", import.meta.url), "utf8");
  const normalise = (text) => text.replace(/\$\{[^}]*\}/g, "$").replace(/\s+/g, " ").trim();
  const appClaim = normalise(
    source.slice(source.indexOf("WITH next AS"), source.indexOf("RETURNING m.month, m.attempts")),
  );
  check(
    normalise(CLAIM).includes(appClaim.slice(0, 220)),
    "the statement tested here is the statement the application sends",
    "lib/sync/rebuild.ts has drifted from the copy in this file",
  );

  const a = await connect();
  const b = await connect();

  try {
    const seed = async (months) => {
      await setup.query(`DELETE FROM rebuild_months`);
      await setup.query(`DELETE FROM rebuild_jobs`);
      await setup.query(
        `INSERT INTO rebuild_jobs (id, from_month, to_month) VALUES ('job', $1, $2)`,
        [months[0], months[months.length - 1]],
      );
      await setup.query(
        `INSERT INTO rebuild_months (job_id, month) SELECT 'job', unnest($1::text[])`,
        [months],
      );
    };

    // ---------------------------------------------------------------- 1
    await seed(["2023-11", "2023-12", "2024-01"]);
    await a.query("BEGIN");
    const aMonth = await claim(a, "job", "token-a");
    // A's transaction is still open, so A's row lock is held right now.
    const bMonth = await claim(b, "job", "token-b");
    await a.query("COMMIT");

    check(aMonth === "2023-11", "the first worker claims the first month", `got ${aMonth}`);
    check(
      bMonth === "2023-12",
      "a second worker skips the locked row and takes the next month",
      `got ${bMonth} — null would mean it came back empty, a hang would mean it blocked`,
    );

    // ---------------------------------------------------------------- 2
    await seed(["2023-11", "2023-12", "2024-01"]);
    await a.query("BEGIN");
    await claim(a, "job", "token-a");
    let blocked = false;
    try {
      await b.query("BEGIN");
      await b.query("SET LOCAL statement_timeout = '1500ms'");
      await b.query(CLAIM_WITHOUT_SKIP_LOCKED, ["job", 3, 5, "token-b"]);
      await b.query("COMMIT");
    } catch (error) {
      blocked = error.code === "57014"; // query_canceled, i.e. it waited
      await b.query("ROLLBACK").catch(() => {});
    }
    await a.query("COMMIT");
    check(
      blocked,
      "without SKIP LOCKED the same claim BLOCKS on the locked row",
      "it did not block, so this environment is not reproducing lock contention and " +
      "nothing else in this file can be trusted either",
    );

    // ---------------------------------------------------------------- 3
    await seed(["2023-11", "2023-12", "2024-01", "2024-02"]);
    const raced = await Promise.all([
      claim(a, "job", "race-a"), claim(b, "job", "race-b"),
      claim(a, "job", "race-a2"), claim(b, "job", "race-b2"),
    ]);
    const taken = raced.filter(Boolean);
    check(taken.length === 4, "four racing claims all get work", `got ${taken.join(", ")}`);
    check(
      new Set(taken).size === 4,
      "and no month is claimed twice",
      `got ${taken.join(", ")}`,
    );
    const fifth = await claim(a, "job", "race-a3");
    check(fifth === null, "a fifth claim finds nothing left", `got ${fifth}`);

    // ---------------------------------------------------------------- 4
    await seed(["2024-05"]);
    const ownerToken = "owner";
    const staleToken = "stale";
    await a.query(
      `UPDATE rebuild_months SET status = 'running', lease_token = $1,
              lease_until = now() + interval '5 minutes' WHERE month = '2024-05'`,
      [staleToken],
    );
    // The stale worker writes while it still owns the month.
    const fenceSql = `WITH owned AS (
        SELECT 1 FROM rebuild_months
         WHERE job_id = $1 AND month = $2 AND lease_token = $3 AND lease_until > now()
         FOR UPDATE)
      SELECT 1 / (SELECT count(*)::int FROM owned)`;
    const write = async (client, token, orders) => {
      await client.query("BEGIN");
      try {
        await client.query(fenceSql, ["job", "2024-05", token]);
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

    check(await write(a, staleToken, 10), "the owner's write is permitted");

    // The lease expires and the new owner takes it.
    await setup.query(
      `UPDATE rebuild_months SET lease_token = $1, lease_until = now() + interval '5 minutes'
        WHERE month = '2024-05'`,
      [ownerToken],
    );
    check(await write(b, ownerToken, 42), "the new owner's write is permitted");
    check(
      (await write(a, staleToken, 10)) === false,
      "the stale worker's write is REFUSED, with two real connections",
    );
    const left = await setup.query(
      `SELECT orders FROM commerce_daily WHERE source = 'shopify'`,
    );
    check(
      Number(left.rows[0]?.orders) === 42,
      "and the data left standing is the new owner's",
      `found ${left.rows[0]?.orders}`,
    );

    // ---------------------------------------------------------------- 5
    // A fenced write holds the claim row, so a competing claim cannot steal
    // the month out from under a write in progress.
    await seed(["2024-05", "2024-06"]);
    await setup.query(
      `UPDATE rebuild_months SET status = 'running', lease_token = 'holder',
              lease_until = now() + interval '5 minutes' WHERE month = '2024-05'`,
    );
    await a.query("BEGIN");
    await a.query(fenceSql, ["job", "2024-05", "holder"]);
    const stolen = await claim(b, "job", "thief");
    await a.query("COMMIT");
    check(
      stolen === "2024-06",
      "a claim arriving during a fenced write skips that month rather than taking it",
      `got ${stolen}`,
    );
  } finally {
    await a.end().catch(() => {});
    await b.end().catch(() => {});
    await setup.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    await setup.end().catch(() => {});
  }

  console.log(`\n${ran - failures} of ${ran} checks passed.\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("\nThe concurrency run itself failed:", error);
  process.exit(1);
});
