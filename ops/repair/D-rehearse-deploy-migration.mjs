#!/usr/bin/env node
/**
 * D. Rehearse a production deploy's database migration on a TEMPORARY Neon
 * branch, and measure exactly what it does.
 *
 * Every production build runs `node scripts/migrate.mjs && next build`.
 * migrate.mjs re-applies lib/db/schema.sql, statement by statement, to
 * DATABASE_URL. This script runs THAT FILE, unmodified, from THIS repository,
 * against a verified temporary branch — twice — while independent sessions
 * play the live dashboard's reads and watch the locks.
 *
 * ---------------------------------------------------------------------------
 * Safety: nothing runs until every check below passes
 *
 *   Source tree   It runs from the repository it lives in (never the current
 *                 directory), and refuses unless lib/db/schema.sql and
 *                 scripts/migrate.mjs are byte-identical to the committed HEAD
 *                 that would be deployed. Their SHA-256 hashes are printed.
 *
 *   Target        The connection string arrives only in REHEARSAL_DATABASE_URL
 *                 (set from a hidden prompt) and is never printed: every
 *                 message is scrubbed of anything URL-shaped.
 *                 Refused unless ALL of these hold:
 *                   - the host is a Neon host (*.neon.tech), direct (not "-pooler":
 *                     a pooled connection cannot hold a session to observe locks);
 *                   - the host's compute endpoint ID equals
 *                     REHEARSAL_EXPECT_ENDPOINT, copied from the console page of
 *                     the temporary branch;
 *                   - REHEARSAL_PROTECTED_ENDPOINTS lists exactly three distinct
 *                     endpoint IDs — production main and both recovery branches,
 *                     each copied from its own console page — and the target is
 *                     none of them;
 *                   - REHEARSAL_BRANCH_NAME starts with "rehearsal-" and is none
 *                     of: main, recovery-pre-november-pilot,
 *                     backup-before-aq-repair-2026-11-28;
 *                   - the database answers as writable and holds AIRTH's
 *                     production data as of the closed Air Quality repair
 *                     (sync_runs id 896 = backfill:air-quality, and at least
 *                     22,870 air-quality rows) — so it is a data-preserving copy
 *                     of production, not an empty or unrelated database;
 *                   - no exact-row repair backup table exists on it.
 *
 *   migrate.mjs   Spawned with an environment built from nothing: PATH, HOME and
 *                 DATABASE_URL = the verified string. No other variable is
 *                 inherited, so there is no second URL to fall back to, and
 *                 migrate.mjs only reads .env.local for variables NOT already
 *                 set (and there is no .env.local here; that is checked too).
 *                 Afterwards the script confirms, on its own verified
 *                 connection, that the views migrate.mjs recreates DID change
 *                 identity — proof the DDL landed on this database.
 *
 *   Platforms     No external platform is contacted. The only network peer is
 *                 the verified Neon branch.
 *
 * ---------------------------------------------------------------------------
 * What it writes — on the temporary branch only
 *
 *   Whatever schema.sql does, applied twice. The script itself creates no
 *   table, marker or row. Its observers only read.
 *
 * ---------------------------------------------------------------------------
 * Local self-test (no Neon involved)
 *
 *   --local-test is accepted only for a localhost target. It skips the
 *   Neon-specific identity checks and routes migrate.mjs's HTTP driver to the
 *   local server through ops/repair/rehearsal-local-bridge.mjs. Everything
 *   else is identical.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(join(ROOT, "package.json"));
const pg = require("pg");

const LOCAL_TEST = process.argv.includes("--local-test");
const PROTECTED_NAMES = ["main", "recovery-pre-november-pilot", "backup-before-aq-repair-2026-11-28"];
const scrub = (text) => String(text ?? "")
  .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
  .replace(/(password|npg_)[^\s'"]*/gi, "[redacted]");
const say = (line = "") => console.log(scrub(line));
const stop = (why) => { console.error(scrub(`\nREFUSED: ${why}\nNothing was changed.`)); process.exit(2); };
process.on("unhandledRejection", (e) => stop(`unexpected error: ${e?.message ?? e}`));

// ======================================================= 1. the source tree
say(`Repository: ${ROOT}`);
const git = (...args) => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8" }).trim();
const head = git("rev-parse", "HEAD");
say(`HEAD:       ${head} (${git("log", "-1", "--format=%s")})`);
for (const file of ["lib/db/schema.sql", "scripts/migrate.mjs"]) {
  const working = readFileSync(join(ROOT, file));
  const committed = execFileSync("git", ["-C", ROOT, "show", `HEAD:${file}`]);
  if (!working.equals(committed)) stop(`${file} differs from HEAD; the rehearsal must use exactly what would be deployed.`);
  say(`${file.padEnd(20)} sha256 ${createHash("sha256").update(working).digest("hex")} (identical to HEAD)`);
}
if (existsSync(join(ROOT, ".env.local"))) stop(".env.local exists; remove the possibility of a second DATABASE_URL first.");

// ============================================================ 2. the target
const url = process.env.REHEARSAL_DATABASE_URL ?? "";
if (!url) stop("REHEARSAL_DATABASE_URL is empty.");
let parsed;
try { parsed = new URL(url); } catch { stop("REHEARSAL_DATABASE_URL is not a URL."); }
const host = parsed.hostname;
let endpoint = "(local)";
if (LOCAL_TEST) {
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) stop("--local-test only accepts a localhost target.");
} else {
  if (!host.endsWith(".neon.tech")) stop("the target is not a Neon host.");
  endpoint = host.split(".")[0];
  if (endpoint.endsWith("-pooler")) stop("the target is a pooled endpoint; use the branch's direct connection string.");
  if (!/^ep-[a-z0-9-]+$/.test(endpoint)) stop("could not read a compute endpoint ID from the host.");
  const expected = (process.env.REHEARSAL_EXPECT_ENDPOINT ?? "").trim();
  if (endpoint !== expected) stop(`the connection's endpoint (${endpoint}) is not REHEARSAL_EXPECT_ENDPOINT (${expected || "unset"}).`);
  const protectedIds = (process.env.REHEARSAL_PROTECTED_ENDPOINTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (protectedIds.length !== 3 || new Set(protectedIds).size !== 3 || !protectedIds.every((id) => /^ep-[a-z0-9-]+$/.test(id))) {
    stop("REHEARSAL_PROTECTED_ENDPOINTS must list three distinct endpoint IDs: main and both recovery branches.");
  }
  if (protectedIds.includes(endpoint)) stop(`the target ${endpoint} is a protected branch.`);
  const name = (process.env.REHEARSAL_BRANCH_NAME ?? "").trim();
  if (!/^rehearsal-[a-z0-9-]+$/.test(name) || PROTECTED_NAMES.includes(name)) stop("REHEARSAL_BRANCH_NAME must be the temporary branch's name, starting with \"rehearsal-\".");
  say(`Target:     branch ${name}, endpoint ${endpoint} (not any of ${protectedIds.length} protected endpoints)`);
}

const connect = async (label) => {
  const client = new pg.Client({
    connectionString: url,
    ssl: LOCAL_TEST ? false : { rejectUnauthorized: true },
    application_name: `airth-rehearsal-${label}`,
  });
  client.on("error", () => undefined);
  await client.connect();
  return client;
};
const main = await connect("main").catch((e) => stop(`could not connect: ${e.message}`));
const q = async (text, params) => (await main.query(text, params)).rows;
await q("SET statement_timeout = '300s'");

const [{ ro }] = await q("SELECT current_setting('transaction_read_only') AS ro");
if (ro !== "off") stop("the target is read-only.");
const [{ aq }] = await q("SELECT count(*)::int AS aq FROM air_quality_daily");
const [run896] = await q("SELECT connector, status FROM sync_runs WHERE id = 896");
if (!LOCAL_TEST && (aq < 22870 || run896?.connector !== "backfill:air-quality" || run896?.status !== "ok")) {
  stop(`the target does not hold AIRTH production data as of 28 Nov 2026 (air quality rows ${aq}, run 896 ${JSON.stringify(run896 ?? null)}).`);
}
const [{ backup }] = await q("SELECT to_regclass('public.ops_repair_backup') IS NOT NULL AS backup");
if (backup) stop("an exact-row repair backup table exists on the target; this is not a fresh copy.");
const neonSettings = await q("SELECT name, setting FROM pg_settings WHERE name ILIKE 'neon.%id%' ORDER BY 1").catch(() => []);
say(`Database:   writable; ${aq} air-quality rows; run 896 = ${run896 ? `${run896.connector} ${run896.status}` : "(absent)"}; ${(await q("SELECT version() v"))[0].v.split(" on ")[0]}`);
if (neonSettings.length) say(`Neon:       ${neonSettings.map((s) => `${s.name}=${s.setting}`).join(", ")}`);

// ========================================================= 3. measurement
const TABLES = (await q(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`)).map((r) => r.relname);
async function snapshot() {
  const out = { tables: {}, views: {}, indexes: {}, constraints: {} };
  for (const t of TABLES) {
    const [row] = await q(`SELECT count(*)::int n, md5(COALESCE(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) fp FROM "${t}" x`);
    out.tables[t] = `${row.n} rows ${row.fp}`;
  }
  for (const v of await q(`SELECT c.oid::int oid, c.relname, md5(pg_get_viewdef(c.oid)) def FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('v','m')`)) out.views[v.relname] = { oid: v.oid, def: v.def };
  for (const i of await q(`SELECT c.oid::int oid, c.relname, md5(pg_get_indexdef(c.oid)) def FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname='public' AND c.relkind = 'i'`)) out.indexes[i.relname] = { oid: i.oid, def: i.def };
  for (const k of await q(`SELECT conrelid::regclass::text || '.' || conname AS name, oid::int oid, md5(pg_get_constraintdef(oid)) def FROM pg_constraint WHERE connamespace = 'public'::regnamespace`)) out.constraints[k.name] = { oid: k.oid, def: k.def };
  return out;
}
const SINGULAR = { tables: "table", views: "view", indexes: "index", constraints: "constraint" };
function differences(a, b) {
  const lines = { rows: [], definitions: [], recreated: [], created: [], removed: [] };
  for (const kind of ["tables", "views", "indexes", "constraints"]) {
    for (const name of [...new Set([...Object.keys(a[kind]), ...Object.keys(b[kind])])].sort()) {
      const x = a[kind][name]; const y = b[kind][name];
      if (JSON.stringify(x) === JSON.stringify(y)) continue;
      if (!x) lines.created.push(`${kind} ${name}`);
      else if (!y) lines.removed.push(`${kind} ${name}`);
      else if (kind === "tables") lines.rows.push(`${name}: ${x} -> ${y}`);
      else if (x.def === y.def) lines.recreated.push(`${SINGULAR[kind]} ${name}`);
      else lines.definitions.push(`${SINGULAR[kind]} ${name}`);
    }
  }
  return lines;
}

// The live dashboard, played by one session: its views, read continuously.
const READS = [
  ["daily_rollup", "SELECT count(*) FROM daily_rollup WHERE date >= current_date - 90"],
  ["commerce_daily_counted", "SELECT sum(revenue) FROM commerce_daily_counted WHERE counted AND date >= current_date - 30"],
  ["order_geo_daily_counted", "SELECT count(*) FROM order_geo_daily_counted WHERE date >= current_date - 30"],
  ["geo_daily_counted", "SELECT count(*) FROM geo_daily_counted WHERE date >= current_date - 30"],
  ["traffic_daily_counted", "SELECT count(*) FROM traffic_daily_counted WHERE date >= current_date - 30"],
  ["news_items", "SELECT count(*) FROM news_items"],
];
async function observe(work) {
  // One session per view, each reading as fast as it can: dense enough to catch
  // a view that is briefly absent, and a table that is briefly locked.
  const readers = await Promise.all(READS.map(([name]) => connect(`reader-${name}`)));
  const watcher = await connect("watcher");
  for (const reader of readers) await reader.query("SET statement_timeout = '15s'");
  const reads = []; const locks = []; let running = true;
  const readLoop = Promise.all(readers.map(async (reader, i) => {
    const [name, text] = READS[i];
    while (running) {
      const at = Date.now();
      try { await reader.query(text); reads.push({ name, at, ms: Date.now() - at, ok: true }); }
      catch (e) { reads.push({ name, at, ms: Date.now() - at, ok: false, error: scrub(e.message) }); }
      await new Promise((r) => setTimeout(r, 5));
    }
  }));
  const lockLoop = (async () => {
    while (running) {
      const at = Date.now();
      const rows = (await watcher.query(`
        SELECT COALESCE(c.relname, 'index being rebuilt') AS rel, l.mode, l.granted, a.application_name AS app
          FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid LEFT JOIN pg_class c ON c.oid = l.relation
         WHERE l.locktype = 'relation' AND l.relation IS NOT NULL AND a.pid <> pg_backend_pid()
           AND a.datname = current_database()
           AND (l.mode = 'AccessExclusiveLock' OR NOT l.granted)`).catch(() => ({ rows: [] }))).rows;
      for (const row of rows) locks.push({ at, ...row });
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  const started = Date.now();
  const result = await work();
  const elapsed = Date.now() - started;
  await new Promise((r) => setTimeout(r, 300));
  running = false;
  await Promise.all([readLoop, lockLoop]);
  for (const reader of readers) await reader.end();
  await watcher.end();
  return { result, elapsed, reads, locks };
}

/**
 * Runs scripts/migrate.mjs. With `killAfter`, the process is killed the moment
 * it reports that statement done — a deploy interrupted part-way, as a crashed
 * or timed-out build would leave it. The statement after it may or may not have
 * reached the server; whatever state results is what the recovery must handle.
 */
function runMigrate(options = {}) {
  return new Promise((resolve) => {
    const args = [];
    if (LOCAL_TEST) args.push("--import", join(ROOT, "ops/repair/rehearsal-local-bridge.mjs"));
    args.push(join(ROOT, "scripts/migrate.mjs"));
    // Built from nothing: no inherited variable can supply another database.
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: url };
    if (LOCAL_TEST) env.REHEARSAL_LOCAL_BRIDGE_URL = url;
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; let err = "";
    let killed = false;
    child.stdout.on("data", (d) => {
      out += d;
      if (options.killAfter && !killed && out.includes(`ok    ${options.killAfter}`)) { killed = true; child.kill("SIGKILL"); }
    });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => resolve({ code, killed, out: scrub(out), err: scrub(err) }));
  });
}

function summarise(label, observed, diff) {
  const { result, elapsed, reads, locks } = observed;
  const applied = /Applied (\d+) statements/.exec(result.out)?.[1];
  say(`\n${label}: migrate.mjs exit ${result.code}, ${applied ?? "?"} statements applied, ${elapsed} ms`);
  if (result.code !== 0) say(`   migrate.mjs output:\n${result.err || result.out}`);
  say(`   rows changed:                ${diff.rows.length ? "\n     " + diff.rows.join("\n     ") : "none"}`);
  say(`   definitions changed:         ${diff.definitions.length ? diff.definitions.join(", ") : "none"}`);
  say(`   objects created / removed:   ${[...diff.created, ...diff.removed].join(", ") || "none"}`);
  say(`   recreated, same definition:  ${diff.recreated.length} — ${diff.recreated.join(", ")}`);
  const failed = reads.filter((r) => !r.ok);
  let worstWindow = 0;
  const byView = {};
  for (const r of reads) (byView[r.name] ??= []).push(r);
  say(`   dashboard reads:             ${reads.length} attempted, ${failed.length} failed`);
  for (const [name, list] of Object.entries(byView)) {
    const bad = list.filter((r) => !r.ok);
    const slowest = Math.max(...list.map((r) => r.ms));
    // Upper bound on how long the relation was unusable: from the last good
    // read before the first failure to the first good read after the last one.
    let window = 0;
    if (bad.length) {
      const sorted = [...list].sort((x, y) => x.at - y.at);
      const before = sorted.filter((r) => r.ok && r.at + r.ms <= bad[0].at).at(-1);
      const after = sorted.find((r) => r.ok && r.at >= bad.at(-1).at);
      window = (after ? after.at : bad.at(-1).at + bad.at(-1).ms) - (before ? before.at + before.ms : bad[0].at);
    }
    say(`     ${name.padEnd(24)} ${String(list.length).padStart(4)} reads, slowest ${String(slowest).padStart(5)} ms` +
      (bad.length ? `, ${bad.length} FAILED, unusable for at most ${window} ms: ${bad[0].error.slice(0, 60)}` : ""));
    worstWindow = Math.max(worstWindow, window);
  }
  const held = {};
  for (const l of locks.filter((x) => x.mode === "AccessExclusiveLock" && x.granted)) {
    const h = (held[l.rel] ??= { first: l.at, last: l.at }); h.last = l.at;
  }
  const waits = locks.filter((x) => !x.granted);
  say(`   exclusive locks observed:    ${Object.keys(held).length ? Object.entries(held).map(([rel, h]) => `${rel} ~${h.last - h.first + 10} ms`).join(", ") : "none sampled"}`);
  say(`   sessions seen waiting:       ${waits.length ? [...new Set(waits.map((w) => `${(w.app || "(app)").replace("airth-rehearsal-", "")} on ${w.rel}`))].join(", ") : "none"}`);
  return { failedReads: failed.length, slowest: Math.max(0, ...reads.map((r) => r.ms)), worstWindow };
}

/** Every dashboard view, read once on a fresh session. */
async function probeReads() {
  const reader = await connect("probe");
  await reader.query("SET statement_timeout = '30s'");
  const failed = [];
  for (const [name, text] of READS) {
    try { await reader.query(text); } catch (e) { failed.push(`${name}: ${scrub(e.message).slice(0, 80)}`); }
  }
  await reader.end();
  return failed;
}
/** Objects missing or different from a reference snapshot. Identity (OID) is ignored. */
function schemaProblems(reference, now) {
  const out = [];
  for (const kind of ["views", "indexes", "constraints"]) {
    for (const [name, ref] of Object.entries(reference[kind])) {
      if (!now[kind][name]) out.push(`${SINGULAR[kind]} ${name} MISSING`);
      else if (now[kind][name].def !== ref.def) out.push(`${SINGULAR[kind]} ${name} DIFFERENT`);
    }
    for (const name of Object.keys(now[kind])) if (!reference[kind][name]) out.push(`${SINGULAR[kind]} ${name} UNEXPECTED`);
  }
  return out;
}
const dataProblems = (reference, now) =>
  Object.keys({ ...reference.tables, ...now.tables }).filter((t) => reference.tables[t] !== now.tables[t]).map((t) => `${t}: ${reference.tables[t]} -> ${now.tables[t]}`);

// ============================================ verify-only (after a restore)
const verifyArg = process.argv.find((a) => a.startsWith("--verify-against="));
if (verifyArg) {
  const baseline = JSON.parse(readFileSync(verifyArg.slice("--verify-against=".length), "utf8"));
  if (!LOCAL_TEST && baseline.endpoint !== endpoint) stop(`the baseline was taken on ${baseline.endpoint}, not ${endpoint}.`);
  say(`\nRead-only verification against the baseline taken at ${baseline.takenAt}`);
  await q("SET default_transaction_read_only = on");
  const now = await snapshot();
  const data = dataProblems(baseline, now);
  const schema = schemaProblems(baseline, now);
  const reads = await probeReads();
  say(`   data:        ${data.length ? "DIFFERENT\n     " + data.join("\n     ") : "identical to the baseline (every table, every row)"}`);
  say(`   schema:      ${schema.length ? schema.join(", ") : "every view, index and constraint present, as defined at baseline"}`);
  say(`   dashboard:   ${reads.length ? "FAILING: " + reads.join("; ") : `all ${READS.length} dashboard views answer`}`);
  say(data.length || schema.length || reads.length ? "RESTORE VERIFICATION: FAILED" : "RESTORE VERIFICATION: PASSED");
  await main.end();
  process.exit(data.length || schema.length || reads.length ? 1 : 0);
}

// ================================================================ 4. run it
say("\nRead-only: rows each data-changing statement would touch now");
for (const [label, text] of [
  ["sales_channels seed (new rows only)", `SELECT count(*)::int n FROM (VALUES ('online store'),('shopify online store'),('fastrr checkout'),('fastrr'),('fastrr by shiprocket'),('shiprocket checkout'),('draft orders'),('web'),('airth admin dashboard'),('shiprocket smart cart'),('shiprocket smart address')) v(c) WHERE NOT EXISTS (SELECT 1 FROM sales_channels s WHERE s.channel = v.c)`],
  ["'airth fastrr checkout' upsert (canonical IS NULL)", `SELECT CASE WHEN EXISTS (SELECT 1 FROM sales_channels WHERE channel='airth fastrr checkout') THEN (SELECT count(*) FROM sales_channels WHERE channel='airth fastrr checkout' AND canonical IS NULL) ELSE 1 END::int n`],
  ["label backfill (label = '')", `SELECT count(*)::int n FROM sales_channels WHERE label = ''`],
  ["news_items with no story_key", `SELECT count(*)::int n FROM news_items WHERE story_key IS NULL`],
  ["duplicate news_items", `SELECT count(*)::int n FROM news_items a WHERE EXISTS (SELECT 1 FROM news_items b WHERE b.story_key = a.story_key AND a.ctid < b.ctid)`],
]) say(`   ${String((await q(text))[0].n).padStart(5)}  ${label}`);

say("\nSnapshot before (every table's rows and fingerprint, every view, index and constraint)…");
const t0 = Date.now();
const s0 = await snapshot();
say(`   ${TABLES.length} tables, ${Object.keys(s0.views).length} views, ${Object.keys(s0.indexes).length} indexes, ${Object.keys(s0.constraints).length} constraints in ${Date.now() - t0} ms`);
// Fingerprints and definitions only — no rows, no credentials — for proving a restore later.
const [{ takenAt }] = await q("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS \"takenAt\"");
const baselineFile = join(process.env.HOME ?? ROOT, `airth-rehearsal-baseline-${takenAt.replace(/[:]/g, "")}.json`);
writeFileSync(baselineFile, JSON.stringify({ takenAt, endpoint, ...s0 }, null, 1));
say(`   baseline saved: ${baselineFile} (taken ${takenAt}; a restore to any point before pass 1 must match it)`);

const first = await observe(runMigrate);
const s1 = await snapshot();
const d1 = differences(s0, s1);
const r1 = summarise("Pass 1 (the deploy)", first, d1);
if (first.result.code !== 0) stop("migrate.mjs failed on pass 1; see its output above. The branch may be partly migrated.");
const landed = Object.keys(s0.views).filter((v) => s1.views[v] && s1.views[v].oid !== s0.views[v].oid).length;
say(`   proof migrate.mjs wrote to THIS database: ${landed} of ${Object.keys(s0.views).length} views have new identities on the verified connection`);
if (landed === 0) stop("migrate.mjs's DDL did not land on the verified connection.");

const second = await observe(runMigrate);
const s2 = await snapshot();
const d2 = differences(s1, s2);
const r2 = summarise("Pass 2 (a second deploy)", second, d2);

// ==================================== 5. recovery: an interrupted migration
say("\nRecovery tests: the migration interrupted part-way, detected, recovered and verified");
const recoveries = [];
for (const [scenario, statement] of [
  ["B1 killed after the last view was dropped", "DROP VIEW IF EXISTS traffic_daily_counted"],
  ["B2 killed after geo_daily lost its primary key", "ALTER TABLE geo_daily DROP CONSTRAINT IF EXISTS geo_daily_pkey"],
]) {
  const interrupted = await runMigrate({ killAfter: statement });
  const broken = await snapshot();
  const missing = schemaProblems(s2, broken);
  const failing = await probeReads();
  const detected = missing.length > 0 || failing.length > 0;
  const startedRecovery = Date.now();
  const recovery = await runMigrate();
  const recoveryMs = Date.now() - startedRecovery;
  const healed = await snapshot();
  const after = { schema: schemaProblems(s2, healed), data: dataProblems(s0, healed), reads: await probeReads() };
  const ok = interrupted.killed && recovery.code === 0 && !after.schema.length && !after.data.length && !after.reads.length;
  recoveries.push({ scenario, ok, detected });
  say(`\n   ${scenario}`);
  say(`     what failed:      migrate.mjs ${interrupted.killed ? "killed" : "NOT killed (finished first)"} after "${statement}"`);
  say(`     detected by:      ${detected ? `${missing.length} object(s) missing/changed (${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ", …" : ""}); ${failing.length} of ${READS.length} dashboard views failing` : "nothing — the interruption left no visible damage"}`);
  say(`     data meanwhile:   ${dataProblems(s0, broken).length ? "CHANGED: " + dataProblems(s0, broken).join("; ") : "intact (every table identical to before pass 1)"}`);
  say(`     recovery action:  re-run scripts/migrate.mjs (exit ${recovery.code}) in ${recoveryMs} ms`);
  say(`     after recovery:   schema ${after.schema.length ? "PROBLEMS: " + after.schema.join(", ") : "complete"}; data ${after.data.length ? "CHANGED" : "intact"}; dashboard ${after.reads.length ? "FAILING: " + after.reads.join("; ") : `all ${READS.length} views answer`}`);
  say(`     result:           ${ok ? "RECOVERED" : "NOT RECOVERED"}`);
}

// =============================================================== 6. verdict
const problems = [];
for (const r of recoveries) if (!r.ok) problems.push(`recovery test failed: ${r.scenario}`);
if (first.result.code !== 0 || second.result.code !== 0) problems.push("migrate.mjs failed");
if (d1.rows.length || d2.rows.length) problems.push("rows or values changed");
if (d1.definitions.length || d2.definitions.length) problems.push("a definition changed");
if (d1.created.length || d1.removed.length || d2.created.length || d2.removed.length) problems.push("objects were created or removed");
if (JSON.stringify(d1.recreated) !== JSON.stringify(d2.recreated)) problems.push("the two passes recreated different objects");
const cautions = [];
if (r1.failedReads || r2.failedReads) {
  cautions.push(`${r1.failedReads + r2.failedReads} dashboard read(s) FAILED during the migration; a view or table was unusable for up to ${Math.max(r1.worstWindow, r2.worstWindow)} ms`);
}
if (Math.max(r1.slowest, r2.slowest) > 2000) cautions.push(`a dashboard read waited ${Math.max(r1.slowest, r2.slowest)} ms`);
say("\n================================================================");
say(problems.length ? `VERDICT: NO-GO — ${problems.join("; ")}` : "VERDICT: data and definitions unchanged across two passes");
say(cautions.length ? `DISRUPTION: ${cautions.join("; ")}` : "DISRUPTION: no dashboard read failed or waited over 2 s");
say(recoveries.every((r) => r.ok) ? `RECOVERY: ${recoveries.length} of ${recoveries.length} interrupted migrations recovered by re-running migrate.mjs, data intact` : "RECOVERY: FAILED — see above");
say(`Baseline for a restore test: ${baselineFile}`);
say("The temporary branch was NOT deleted. Nothing else was contacted.");
await main.end();
process.exit(problems.length ? 1 : 0);
