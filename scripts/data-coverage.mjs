#!/usr/bin/env node
/**
 * Reports what is actually stored: every table, its date span, and its size.
 *
 * Reads the connection string from a hidden prompt rather than from a file or
 * an argument. The dashboard deliberately keeps zero credentials on disk, and
 * an argument would land in shell history and in the process list where any
 * other user on the machine could read it.
 *
 *   npm run data-coverage
 *
 * Paste the DATABASE_URL from Vercel when prompted. Nothing is written to disk
 * and the value is never printed back.
 */

import { neon } from "@neondatabase/serverless";

/** Prompts for a line of input without echoing it. */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    if (!stdin.isTTY) {
      reject(new Error("This script needs an interactive terminal."));
      return;
    }
    stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const onData = (chunk) => {
      for (const char of chunk) {
        switch (char) {
          case "\n":
          case "\r":
            stdin.setRawMode(false);
            stdin.pause();
            stdin.removeListener("data", onData);
            stderr.write("\n");
            resolve(value);
            return;
          case "\u0003":
            stdin.setRawMode(false);
            stderr.write("\n");
            process.exit(130);
            return;
          case "\u007f":
          case "\b":
            value = value.slice(0, -1);
            break;
          default:
            if (char >= " ") value += char;
        }
      }
    };
    stdin.on("data", onData);
  });
}

// Tables keyed by a calendar date, which is what "how much history" means.
const DATED = [
  ["commerce_daily", "Orders and revenue", "source"],
  ["order_geo_daily", "Orders by pincode", "source"],
  ["platform_daily", "Ad spend per account", "platform"],
  ["campaign_daily", "Ad spend per campaign/ad", "platform"],
  ["platform_geo_daily", "Ad spend per region", "platform"],
  ["sessions_daily", "GA4 sessions", null],
  ["traffic_daily", "Sessions by source/medium/campaign", null],
  ["geo_daily", "Sessions and orders by city", null],
  ["search_terms_daily", "Google search terms", null],
  ["air_quality_daily", "PM2.5 per zone", null],
];

const url = (await askHidden("Paste DATABASE_URL (hidden, not stored): ")).trim();
if (!url.startsWith("postgres")) {
  console.error("\nThat does not look like a Postgres connection string.");
  process.exit(1);
}
const sql = neon(url);

const n = (v) => Number(v || 0).toLocaleString("en-IN");
console.log("\n──────── DATED TABLES ────────");
console.log("table".padEnd(21), "rows".padStart(9), "days".padStart(6), "  span", "            what it holds");

for (const [table, label, splitBy] of DATED) {
  try {
    const [r] = await sql.query(
      `SELECT count(*)::int rows, count(DISTINCT date)::int days,
              to_char(min(date),'YYYY-MM-DD') a, to_char(max(date),'YYYY-MM-DD') b
       FROM ${table}`,
    );
    if (!r.rows) {
      console.log(table.padEnd(21), "0".padStart(9), "—".padStart(6), "  (empty)");
      continue;
    }
    console.log(table.padEnd(21), n(r.rows).padStart(9), n(r.days).padStart(6),
      ` ${r.a} → ${r.b}`, ` ${label}`);
    if (splitBy) {
      const parts = await sql.query(
        `SELECT ${splitBy} k, count(*)::int rows, to_char(min(date),'YYYY-MM-DD') a,
                to_char(max(date),'YYYY-MM-DD') b
         FROM ${table} GROUP BY 1 ORDER BY 1`,
      );
      for (const p of parts) console.log(`    └ ${String(p.k).padEnd(17)} ${n(p.rows).padStart(9)}        ${p.a} → ${p.b}`);
    }
  } catch (error) {
    console.log(table.padEnd(21), "  ERROR", String(error.message).slice(0, 60));
  }
}

console.log("\n──────── EVENT AND STATE TABLES ────────");
try {
  const [c] = await sql.query(
    `SELECT count(*)::int rows, sum(count)::bigint events,
            to_char(min(bucket) AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') a,
            to_char(max(bucket) AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') b,
            count(DISTINCT (bucket AT TIME ZONE 'Asia/Kolkata')::date)::int days
     FROM checkout_events`,
  );
  console.log(`checkout_events       ${n(c.rows).padStart(9)} ${n(c.days).padStart(6)}  ${c.a} → ${c.b}  ${n(c.events)} events`);
  const stages = await sql.query(`SELECT stage, sum(count)::bigint t FROM checkout_events GROUP BY 1 ORDER BY 2 DESC`);
  for (const s of stages) console.log(`    └ ${s.stage.padEnd(17)} ${n(s.t).padStart(9)}`);
} catch (error) {
  console.log("checkout_events       ERROR", String(error.message).slice(0, 60));
}

for (const [table, col, label] of [
  ["news_items", "published_at", "News articles (pruned at 3 years)"],
  ["sync_runs", "started_at", "Cron run history"],
]) {
  try {
    const [r] = await sql.query(
      `SELECT count(*)::int rows, to_char(min(${col}),'YYYY-MM-DD') a, to_char(max(${col}),'YYYY-MM-DD') b FROM ${table}`,
    );
    console.log(`${table.padEnd(21)} ${n(r.rows).padStart(9)}        ${r.a} → ${r.b}  ${label}`);
  } catch (error) {
    console.log(table.padEnd(21), "ERROR", String(error.message).slice(0, 60));
  }
}

console.log("\n──────── DATABASE SIZE ────────");
try {
  const sizes = await sql.query(
    `SELECT relname t, pg_size_pretty(pg_total_relation_size(c.oid)) size,
            pg_total_relation_size(c.oid) bytes
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname='public' AND c.relkind='r'
     ORDER BY bytes DESC LIMIT 8`,
  );
  for (const s of sizes) console.log(`  ${s.t.padEnd(24)} ${s.size}`);
  const [total] = await sql.query(`SELECT pg_size_pretty(pg_database_size(current_database())) s`);
  console.log(`  ${"TOTAL".padEnd(24)} ${total.s}`);
} catch (error) {
  console.log("  size query failed:", String(error.message).slice(0, 60));
}

console.log("\nNothing was written to disk.\n");
