/**
 * Is the recovery branch a real snapshot, or the empty test branch?
 *
 * These two look identical from the Neon console if you are not careful, and
 * they are opposites:
 *
 *   the concurrency TEST branch   schema only, no rows. The concurrency script
 *                                 REFUSES any target that holds data.
 *   the recovery branch           a copy WITH data. A restore point that holds
 *                                 nothing is not a recovery plan.
 *
 * Mixing them up before a historical rebuild would mean believing there is a
 * fallback when there is not. So this counts rows and reports the extent, and
 * says which of the two the target looks like.
 *
 * ---------------------------------------------------------------------------
 * Read-only
 *
 * SELECT and nothing else. It creates no schema, writes no row, and drops
 * nothing — unlike the concurrency harness, which does all three and is why
 * that one refuses a populated target while this one requires it. Pointing
 * this at production is harmless; it is also pointless, which the output says.
 *
 *   read -rs RECOVERY_DATABASE_URL && export RECOVERY_DATABASE_URL
 *   npm run verify:recovery
 *   unset RECOVERY_DATABASE_URL
 */

import pg from "pg";

const scrub = (text) =>
  String(text ?? "")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/password\s*=\s*\S+/gi, "password=[redacted]")
    .replace(/:[^:@/\s]+@/g, ":[redacted]@");
const say = (...p) => console.log(p.map(scrub).join(" "));
const complain = (...p) => console.error(p.map(scrub).join(" "));

const url = (process.env.RECOVERY_DATABASE_URL ?? "").trim();
if (!url) {
  console.log([
    "",
    "RECOVERY_DATABASE_URL is not set, so nothing was checked.",
    "",
    "  read -rs RECOVERY_DATABASE_URL && export RECOVERY_DATABASE_URL",
    "  npm run verify:recovery",
    "  unset RECOVERY_DATABASE_URL",
    "",
    "Use the recovery branch's connection string. This script issues SELECT",
    "statements only — it creates nothing, writes nothing and drops nothing — and",
    "never prints the connection string.",
    "",
  ].join("\n"));
  process.exit(0);
}

let target;
try { target = new URL(url); } catch { complain("RECOVERY_DATABASE_URL is not a URL."); process.exit(1); }
const host = target.hostname.split(".");
const masked = host.length > 1 ? [`${host[0].slice(0, 6)}…`, ...host.slice(1)].join(".") : "…";

const TABLES = ["commerce_daily", "order_geo_daily", "geo_daily", "traffic_daily", "sessions_daily", "platform_daily"];

async function main() {
  say(`\nRecovery-branch check — ${masked}${target.pathname}`);
  say("SELECT only. Nothing is created, written or dropped.\n");

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    // Belt and braces: the session itself refuses to write.
    await client.query("SET default_transaction_read_only = on");
    await client.query("SET statement_timeout = 30000");

    say("  " + "table".padEnd(20) + "rows".padStart(12) + "earliest".padStart(14) + "latest".padStart(14));
    let total = 0;
    const extents = [];
    for (const table of TABLES) {
      const present = await client.query(`SELECT to_regclass('public.' || $1) IS NOT NULL AS ok`, [table]);
      if (!present.rows[0].ok) {
        say("  " + table.padEnd(20) + "absent".padStart(12));
        continue;
      }
      const r = await client.query(
        `SELECT count(*)::bigint AS n, min(date)::text AS lo, max(date)::text AS hi FROM public.${table}`,
      );
      const n = Number(r.rows[0].n) || 0;
      total += n;
      if (r.rows[0].lo) extents.push(r.rows[0].lo);
      say("  " + table.padEnd(20) + n.toLocaleString("en-IN").padStart(12) +
        String(r.rows[0].lo ?? "—").padStart(14) + String(r.rows[0].hi ?? "—").padStart(14));
    }

    // The figures, so the branch can be matched against the dashboard's own.
    const counted = await client.query(`
      SELECT COALESCE(SUM(orders), 0)::int AS orders, COALESCE(SUM(revenue), 0)::float AS revenue
      FROM commerce_daily_counted WHERE source = 'shopify' AND counted
    `).catch(() => null);

    const channels = await client.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE included)::int AS on FROM public.sales_channels`,
    ).catch(() => null);

    say("");
    if (counted) {
      const o = Number(counted.rows[0].orders) || 0;
      const rev = Number(counted.rows[0].revenue) || 0;
      say(`  Counted Shopify revenue in this branch: ${o.toLocaleString("en-IN")} orders, ` +
        `₹${rev.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
      say(`  Compare that against the dashboard's All Time figure. A genuine snapshot matches it.`);
    }
    if (channels) {
      say(`  sales_channels: ${channels.rows[0].n} row(s), ${channels.rows[0].on} enabled`);
    }

    say("");
    if (total === 0) {
      complain("  VERDICT: SCHEMA ONLY — every reporting table is empty.");
      complain("  This is not a recovery snapshot. It looks like the concurrency test branch.");
      complain("  Create a branch that copies DATA, not just the schema.");
      process.exit(1);
    }
    say(`  VERDICT: DATA PRESERVING — ${total.toLocaleString("en-IN")} reporting rows present,`);
    say(`  earliest date ${extents.sort()[0]}. This can serve as a recovery point.`);
    say(`  Confirm the counted figure above equals the dashboard's All Time figure before`);
    say(`  relying on it, and note the branch was taken at the moment you created it —`);
    say(`  anything synced since is not in it.\n`);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  complain(`\nThe check could not complete: ${scrub(error?.message ?? error)}`);
  process.exit(1);
});
