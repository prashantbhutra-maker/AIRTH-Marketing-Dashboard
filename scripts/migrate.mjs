#!/usr/bin/env node
/**
 * Applies lib/db/schema.sql to the configured database.
 *
 * The schema is idempotent (CREATE TABLE IF NOT EXISTS, CREATE OR REPLACE VIEW),
 * so running this repeatedly is safe and is the intended way to apply changes.
 *
 *   npm run db:migrate
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { neon } from "@neondatabase/serverless";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// Load .env.local by hand: this runs outside Next, so its env handling is absent.
try {
  const env = readFileSync(join(root, ".env.local"), "utf8");
  for (const line of env.split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    // Never override a variable already exported in the shell.
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
} catch {
  // No .env.local — expected in CI, where DATABASE_URL is set directly.
}

const url = process.env.DATABASE_URL;
if (!url) {
  // Runs as part of `next build`, including on Vercel. Without a database there
  // is nothing to migrate and the app falls back to its other sources, so this
  // must not fail the build — a developer cloning the repo has no DATABASE_URL
  // and should still be able to build.
  console.log("DATABASE_URL is not set — skipping migration.");
  process.exit(0);
}

const schema = readFileSync(join(root, "lib", "db", "schema.sql"), "utf8");
const sql = neon(url);

// Split on a semicolon ending a line. This is sufficient only while the schema
// contains no dollar-quoted bodies, because a DO block's internal semicolons
// would be split into fragments — which is how a migration once appeared to
// apply and did not. Checked rather than assumed.
if (/\$\$/.test(schema)) {
  console.error("schema.sql contains dollar quoting, which this splitter cannot parse.");
  console.error("Rewrite the block as plain statements, or teach this script to parse them.");
  process.exit(1);
}
const statements = schema
  .split(/;\s*$/m)
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0 && !statement.split("\n").every((line) => line.trim().startsWith("--")));

console.log(`Applying ${statements.length} statements\n`);

let applied = 0;
for (const statement of statements) {
  const label =
    statement
      .split("\n")
      .find((line) => line.trim() && !line.trim().startsWith("--"))
      ?.slice(0, 68) ?? "(statement)";
  try {
    await sql.query(statement);
    applied++;
    console.log(`  ok    ${label}`);
  } catch (error) {
    console.error(`  FAIL  ${label}`);
    console.error(`        ${error.message}`);
    process.exit(1);
  }
}

console.log(`\nApplied ${applied} statements. Schema is up to date.`);
