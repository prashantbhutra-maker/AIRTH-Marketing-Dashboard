/**
 * The November 2023 pilot, as one command.
 *
 * Six approved actions in order, with the abort conditions enforced here
 * rather than left to whoever is watching:
 *
 *   1. take and verify the month's restore point
 *   2. rebuild November 2023 only
 *   3. reconcile the result against a fresh Shopify fetch
 *   4. verify all four reporting tables, including geography and attribution gaps
 *   5. measure dashboard performance and connector health, during and after
 *   6. confirm every other historical month is unchanged
 *
 * It exists because the runbook was fifteen requests and one credential, and a
 * credential the operator holds cannot be handed over. So the sequence runs
 * here, under the operator's own session, and prints a report that carries no
 * secret and can be shared as it stands.
 *
 * ---------------------------------------------------------------------------
 * What it will and will not do
 *
 * WRITES, deliberately and only these: one row to rebuild_snapshots, one job
 * and one month row to the rebuild tables, and — through the approved commerce
 * connector — November 2023's rows in the four reporting tables.
 *
 * It will NOT roll back, will NOT touch another month, and will NOT change
 * sales-channel policy. On any abort condition it stops and reports; undoing
 * anything is a separate decision with its own approval, and the restore point
 * is recorded so that decision has something to act on.
 *
 * Every external platform stays read-only: the connector reaches Shopify
 * through lib/http/client.ts, where assertReadOnly refuses anything that is
 * not a permitted read.
 *
 * ---------------------------------------------------------------------------
 *   cd /Users/prashantbhutra/Developer/AIRTH-t14
 *   export BENCHMARK_BASE_URL=https://airth-marketing-dashboard.vercel.app
 *   read -rs BENCHMARK_COOKIE && export BENCHMARK_COOKIE
 *   npm run pilot -- --confirm 2023-11
 *   unset BENCHMARK_COOKIE
 */

import { spawnSync } from "node:child_process";

// ===========================================================================
// Nothing here may print a credential
// ===========================================================================

const scrub = (text) =>
  String(text ?? "")
    .replace(/airth_dashboard_session=\S+/gi, "airth_dashboard_session=[redacted]")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_+/=-]{20,}/g, "[redacted]");
const say = (...p) => console.log(p.map(scrub).join(" "));
const warn = (...p) => console.error(p.map(scrub).join(" "));

const base = (process.env.BENCHMARK_BASE_URL ?? "").trim().replace(/\/$/, "");
const cookie = (process.env.BENCHMARK_COOKIE ?? "").trim();
const args = process.argv.slice(2);
const confirmAt = args.indexOf("--confirm");
const MONTH = confirmAt !== -1 ? (args[confirmAt + 1] ?? "") : "";

/** The month this run is approved for. Anything else is refused. */
const APPROVED_MONTH = "2023-11";
/** The figure measured from Shopify on 8 November 2026, before any rebuild. */
const REFERENCE_REVENUE = 507824.16;
/** How far stored revenue may sit from the reference before it is material. */
const REFERENCE_TOLERANCE = 0.02;
/** A request slower than this at the median is a performance abort. */
const SLOW_MS = 4000;

if (!base || !cookie || !MONTH) {
  console.log([
    "",
    "The November 2023 pilot. Runs all six approved actions and prints one report.",
    "",
    "  export BENCHMARK_BASE_URL=https://airth-marketing-dashboard.vercel.app",
    "  read -rs BENCHMARK_COOKIE && export BENCHMARK_COOKIE",
    "  npm run pilot -- --confirm 2023-11",
    "  unset BENCHMARK_COOKIE",
    "",
    "It WRITES: one restore point, one rebuild job, and November 2023's rows in the",
    "four reporting tables. It does not roll back, touch another month, or change",
    "channel policy. Every external platform stays read-only.",
    "",
    "The cookie is never printed; the report is safe to share.",
    "",
  ].join("\n"));
  process.exit(0);
}

if (MONTH !== APPROVED_MONTH) {
  warn(`\nRefusing: this run is approved for ${APPROVED_MONTH} only, not ${MONTH}.\n`);
  process.exit(1);
}

const origin = new URL(base);
const rupees = (n) => `₹${Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const int = (n) => Number(n).toLocaleString("en-IN");

async function call(method, path, body) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      Cookie: `airth_dashboard_session=${cookie}`,
      "Cache-Control": "no-cache",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* reported as a non-JSON reply */ }
  return { status: response.status, ok: response.ok, body: parsed, raw: text.slice(0, 400) };
}
const get = (path) => call("GET", path);
const post = (path, body) => call("POST", path, body);

/** Runs the benchmark script, inheriting the session, so it is reused not copied. */
function benchmark(label, extra = []) {
  const result = spawnSync(process.execPath, ["scripts/benchmark.mjs", "--label", label, ...extra], {
    encoding: "utf8",
    env: process.env,
  });
  return { ok: result.status === 0, out: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

/** Totals for a window, sliced inclusively the way the dashboard slices. */
async function figures(days) {
  const res = await get(`/api/metrics/daily?days=${days}`);
  if (!res.ok || !Array.isArray(res.body?.daily)) return null;
  const daily = res.body.daily;
  const slice = days >= 3650 || daily.length === 0 ? daily : (() => {
    const last = daily[daily.length - 1].date;
    const from = new Date(Date.parse(`${last}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    return daily.filter((d) => d.date >= from);
  })();
  const sum = (rows) => rows.reduce((a, d) => ({
    orders: a.orders + (Number(d.orders) || 0),
    revenue: Math.round((a.revenue + (Number(d.revenue) || 0)) * 100) / 100,
  }), { orders: 0, revenue: 0 });
  // The frozen window: everything the 14-day trailing refetch never rewrites.
  const last = daily.length ? daily[daily.length - 1].date : null;
  const cutoff = last
    ? new Date(Date.parse(`${last}T00:00:00Z`) - 15 * 86_400_000).toISOString().slice(0, 10)
    : null;
  return {
    days: slice.length,
    ...sum(slice),
    storedRange: res.body.storedRange ?? null,
    frozen: cutoff ? { cutoff, ...sum(daily.filter((d) => d.date <= cutoff)) } : null,
    byMonth: Object.entries(daily.reduce((acc, d) => {
      const m = d.date.slice(0, 7);
      acc[m] = acc[m] ?? { orders: 0, revenue: 0 };
      acc[m].orders += Number(d.orders) || 0;
      acc[m].revenue = Math.round((acc[m].revenue + (Number(d.revenue) || 0)) * 100) / 100;
      return acc;
    }, {})).sort(),
  };
}

const problems = [];
const stop = (why) => { problems.push(why); warn(`\n  STOP: ${why}`); };

async function main() {
  const began = new Date();
  say(`\n${"=".repeat(78)}`);
  say(`AIRTH November 2023 historical rebuild pilot`);
  say(`${origin.host} · started ${began.toISOString()}`);
  say(`${"=".repeat(78)}\n`);

  // ------------------------------------------------------------- pre-flight
  say("PRE-FLIGHT");
  const health0 = await get("/api/health");
  if (health0.status === 401) {
    warn("  The session was refused. Sign in again and copy a fresh cookie.\n");
    process.exit(1);
  }
  const connectors0 = Array.isArray(health0.body?.connectors) ? health0.body.connectors : [];
  const watched = ["shopify", "ga4", "meta", "shiprocket"];
  for (const name of watched) {
    const c = connectors0.find((x) => String(x.platform) === name);
    say(`  ${name.padEnd(12)} connected=${c?.connected} silent=${c?.silent} age=${c?.ageHours ?? "—"}h`);
    if (!c?.connected) stop(`${name} is not connected before the pilot has even started`);
  }

  const idle = await get("/api/admin/rebuild");
  if (idle.body?.job) stop(`a rebuild job already exists: ${JSON.stringify(idle.body.job)}`);
  else say("  no rebuild job exists");

  const before = await figures(3650);
  if (!before) stop("the pre-pilot figures could not be read");
  else {
    say(`  All Time   ${int(before.orders)} orders, ${rupees(before.revenue)}, ${before.days} days ` +
      `(${before.storedRange?.from} .. ${before.storedRange?.to})`);
    say(`  Frozen     up to ${before.frozen?.cutoff}: ${int(before.frozen?.orders)} orders, ${rupees(before.frozen?.revenue)}`);
  }
  if (problems.length) return finish(null);

  // ------------------------------------------------- 1. the restore point
  say("\n1. RESTORE POINT");
  const snap = await post("/api/admin/rebuild", { action: "snapshot", from: MONTH, to: MONTH });
  if (!snap.ok || !snap.body?.ok) { stop(`the restore point was refused: ${snap.status} ${snap.raw}`); return finish(null); }
  const point = snap.body.snapshot;
  say(`  id         ${point.id}`);
  say(`  covers     ${point.fromMonth} .. ${point.toMonth}`);
  say(`  rows held  ${point.totalRows}  ${JSON.stringify(point.tables)}`);
  if (point.totalRows !== 0) {
    say(`  NOTE: expected 0 rows because ${MONTH} holds nothing today. It holds ${point.totalRows}.`);
  }
  say(`  rollback   POST {action:"restore", snapshotId:"${point.id}", confirm:"${point.id}"}`);
  say(`             restoring an empty point CLEARS the month, which is the correct undo here.`);

  // ------------------------------------------------------- 2. the baseline
  say("\n2. PERFORMANCE BASELINE (full, 41 requests)");
  const base0 = benchmark("pilot-before");
  say(base0.out.split("\n").filter((l) => /Slowest five|OVER the|inside the|Stored history|All Time figures/.test(l))
    .map((l) => `  ${l.trim()}`).join("\n") || "  (see benchmarks/pilot-before.json)");
  if (!base0.ok) stop("the baseline benchmark reported a failure");

  // --------------------------------------------------------- 3. the rebuild
  say("\n3. REBUILD — November 2023 only");
  const start = await post("/api/admin/rebuild", {
    action: "start", from: MONTH, to: MONTH, connector: "commerce", verify: true,
    note: "approved November 2023 pilot",
  });
  if (!start.ok || !start.body?.ok) { stop(`the job was refused: ${start.status} ${start.raw}`); return finish(point); }
  say(`  job        ${start.body.job.id}`);
  say(`  months     ${start.body.months}  verify=${start.body.job.verify}  connector=${start.body.job.connector}`);

  // The slice runs while the subset benchmark runs. Started, not awaited.
  say("\n   starting the worker, then measuring during it");
  const tickBegan = new Date();
  const tick = post("/api/admin/rebuild/tick", {});
  const during = benchmark("pilot-during", ["--only", "heavy", "--repeats", "3"]);
  const duringEnded = new Date();
  const ticked = await tick;
  const tickEnded = new Date();
  say(`   tick       ${ticked.status} after ${tickEnded - tickBegan}ms` +
    (ticked.body?.processed ? `, processed ${JSON.stringify(ticked.body.processed.map((p) => `${p.month}:${p.status}`))}` : ""));
  say(`   during-run ${tickBegan.toISOString()} .. ${duringEnded.toISOString()}`);

  // ------------------------------------------------- settle, then read back
  let month = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const progress = await get("/api/admin/rebuild");
    month = progress.body?.months?.[0] ?? null;
    const remaining = progress.body?.remaining ?? 0;
    if (month && remaining === 0 && month.status !== "running" && month.status !== "pending") break;
    if (attempt === 0) say(`   waiting    status=${month?.status} remaining=${remaining}`);
    // The continuation may advance it; a tick of our own is the fallback.
    if (attempt > 0 && attempt % 6 === 0 && remaining > 0) await post("/api/admin/rebuild/tick", {});
    await new Promise((r) => setTimeout(r, 5000));
  }

  // --------------------------------------------- overlap, measured not assumed
  say("\n4. OVERLAP WITH THE REBUILD");
  /*
   * Measured from this process's own clock and the slice's own reported
   * duration, not from server timestamps.
   *
   * rebuildProgress does not return started_at or finished_at, so reading them
   * would have given undefined and quietly reported "overlap unknown" — a
   * measurement that looks like it happened. The tick's response carries
   * durationMs, which is the slice timing itself, and one clock avoids the
   * skew question entirely.
   *
   *   tickBegan ........ the slice request left here
   *   + durationMs ..... the slice stopped working
   *   duringEnded ...... the subset benchmark finished
   *
   * The overlap is how much of the measurement window fell inside the slice.
   */
  const sliceMs = Number(ticked.body?.durationMs) || 0;
  const sliceEndedApprox = new Date(tickBegan.getTime() + sliceMs);
  const overlapMs = Math.min(duringEnded.getTime(), sliceEndedApprox.getTime()) - tickBegan.getTime();
  const duringMs = duringEnded.getTime() - tickBegan.getTime();
  say(`   slice ran  ${sliceMs}ms (the worker's own measurement)`);
  say(`   measured   ${duringMs}ms of benchmarking from the same instant`);
  say(`   overlap    ${overlapMs > 0 ? `${overlapMs}ms` : "NONE"}` +
    (overlapMs > 0 ? `  — ${Math.round((overlapMs / Math.max(1, duringMs)) * 100)}% of the measurement was inside the slice` : ""));
  const processed = ticked.body?.processed ?? [];
  say(`   worker     ${processed.length} month(s) this slice: ` +
    `${processed.map((p) => `${p.month} ${p.status} (${p.durationMs}ms, ${int(p.rowsWritten)} rows)`).join("; ") || "none"}`);
  say(`   stopped    ${ticked.body?.stopped}  remaining=${ticked.body?.remaining}  ` +
    `continuation=${JSON.stringify(ticked.body?.continuation?.attempted ?? null)}`);

  if (overlapMs <= 0 || sliceMs < 3000) {
    say(`\n   HONEST REPORT: the month finished in ${sliceMs}ms — too fast for a`);
    say(`   during-rebuild measurement to mean anything. Contention cannot be`);
    say(`   answered by a month this quick, and I am not presenting these numbers`);
    say(`   as a during-rebuild result. The eight-month job is long enough and is`);
    say(`   where it should be measured.`);
  } else {
    say("");
    say(during.out.split("\n").filter((l) => /best|median|Slowest|OVER the/.test(l))
      .map((l) => `   ${l.trim()}`).join("\n"));
  }

  // --------------------------------- 5. reconcile independently with Shopify
  say("\n5. INDEPENDENT SHOPIFY RECONCILIATION");
  const window = { start: `${MONTH}-01`, end: `${MONTH}-30` };
  const rec = await get(`/api/admin/reconcile?start=${window.start}&end=${window.end}`);
  let reconciliation = null;
  if (!rec.ok || !rec.body?.ok) stop(`the reconciliation could not be read: ${rec.status} ${rec.raw}`);
  else {
    reconciliation = rec.body;
    const f = reconciliation.fetched, s = reconciliation.stored;
    say(`   Shopify    ${int(f.countedOrders)} counted orders, ${rupees(f.countedRevenue)}`);
    say(`   stored     ${int(s.orders)} orders, ${rupees(s.revenue)}`);
    say(`   gap        ${f.countedOrders - s.orders} orders, ${rupees(f.countedRevenue - s.revenue)}`);
    say(`   reference  ${rupees(REFERENCE_REVENUE)} measured from Shopify on 2026-11-08`);
    const drift = Math.abs(s.revenue - REFERENCE_REVENUE) / REFERENCE_REVENUE;
    say(`   vs ref     ${rupees(s.revenue - REFERENCE_REVENUE)} (${(drift * 100).toFixed(2)}%)`);
    if (f.countedOrders !== s.orders || Math.abs(f.countedRevenue - s.revenue) > 1) {
      stop(`stored November does not match a fresh Shopify fetch`);
    }
    if (drift > REFERENCE_TOLERANCE) {
      stop(`stored revenue is ${(drift * 100).toFixed(2)}% from the reference expectation — investigate, do not accept`);
    }
    if (reconciliation.shopifyCount && !reconciliation.shopifyCount.conclusive) {
      say(`   NOTE: Shopify's own count was ${reconciliation.shopifyCount.precision}, not EXACT — corroboration only`);
    }
    for (const w of reconciliation.warnings ?? []) say(`   warning    ${w}`);
  }

  // ------------------------------------------- 6. the four reporting tables
  say("\n6. ALL FOUR REPORTING TABLES");
  if (!month) stop("the month row could not be read");
  else {
    say(`   status     ${month.status}  attempts=${month.attempts}  rows=${int(month.rowsWritten)}`);
    const flags = [["commerce_daily vs Shopify", month.commerceOk], ["order_geo_daily vs ledger", month.pincodeOk],
      ["geo_daily vs ledger", month.cityOk], ["traffic_daily vs ledger", month.trafficOk]];
    for (const [label, ok] of flags) {
      say(`   ${label.padEnd(28)} ${ok === null ? "NOT CHECKED" : ok ? "agrees" : "DISAGREES"}`);
      if (ok === false) stop(`${label} disagrees`);
      if (ok === null) stop(`${label} was not checked`);
    }
    say(`   detail     ${month.detail}`);
    say(`\n   Orders Shopify could not place or attribute — counted, not discarded:`);
    say(`     no city        ${month.unplacedOrders ?? "—"}`);
    say(`     no attribution ${month.unattributedOrders ?? "—"}`);
    if (month.status !== "reconciled") stop(`the month settled as ${month.status}, not reconciled`);
  }

  // ---------------------------------- 7. everything else must be unchanged
  say("\n7. EVERY OTHER MONTH");
  const after = await figures(3650);
  if (!after || !before) stop("the post-pilot figures could not be read");
  else {
    say(`   All Time   ${int(before.orders)} -> ${int(after.orders)} orders, ` +
      `${rupees(before.revenue)} -> ${rupees(after.revenue)}`);
    say(`   extent     ${before.storedRange?.from} -> ${after.storedRange?.from}  (${before.days} -> ${after.days} days)`);
    const beforeByMonth = new Map(before.byMonth);
    let moved = 0;
    for (const [m, t] of after.byMonth) {
      if (m === MONTH) continue;
      const was = beforeByMonth.get(m);
      if (!was) { say(`   NEW MONTH  ${m}: ${int(t.orders)} orders — not expected`); moved += 1; continue; }
      if (was.orders !== t.orders || Math.abs(was.revenue - t.revenue) > 0.01) {
        const recent = m >= (after.frozen?.cutoff ?? "9999").slice(0, 7);
        say(`   ${recent ? "moved (recent, within the 14-day refetch)" : "MOVED (outside the refetch window)"}` +
          `  ${m}: ${int(was.orders)}->${int(t.orders)} orders, ${rupees(was.revenue)}->${rupees(t.revenue)}`);
        if (!recent) moved += 1;
      }
    }
    say(`   frozen     ${int(before.frozen?.orders)} -> ${int(after.frozen?.orders)} orders, ` +
      `${rupees(before.frozen?.revenue)} -> ${rupees(after.frozen?.revenue)}`);
    const frozenMoved = before.frozen && after.frozen
      && (before.frozen.orders !== after.frozen.orders
        || Math.abs(before.frozen.revenue - after.frozen.revenue) > 0.01);
    // November is inside the frozen window, so it legitimately moves it. The
    // test is whether it moved by MORE than November's own contribution.
    const november = new Map(after.byMonth).get(MONTH);
    if (frozenMoved && november) {
      const expected = before.frozen.orders + november.orders;
      say(`   expected   frozen orders ${int(before.frozen.orders)} + November ${int(november.orders)} = ${int(expected)}`);
      if (after.frozen.orders !== expected) {
        stop(`the frozen window moved by more than November's own contribution`);
      } else say(`   frozen window moved by exactly November's contribution, as it should`);
    }
    if (moved) stop(`${moved} month(s) outside the refetch window changed`);
  }

  // --------------------------------------- 8. performance and health after
  say("\n8. PERFORMANCE AND CONNECTOR HEALTH AFTER");
  const base1 = benchmark("pilot-after");
  const cmp = spawnSync(process.execPath,
    ["scripts/benchmark.mjs", "--compare", "pilot-before", "pilot-after"],
    { encoding: "utf8", env: process.env });
  const cmpOut = String(cmp.stdout ?? "") + String(cmp.stderr ?? "");
  say(cmpOut.split("\n").filter((l) => /REGRESSION|TAIL|No median regression|FAILED|slower/.test(l))
    .map((l) => `   ${l.trim()}`).join("\n") || "   no differences worth reporting");
  if (cmp.status !== 0) stop("the performance comparison reported a regression — see benchmarks/");
  const slow = (base1.out.match(/(\d+)ms best/g) ?? []).map((m) => Number(m.replace(/\D/g, "")));
  if (slow.some((ms) => ms > SLOW_MS)) stop(`a request exceeded ${SLOW_MS}ms`);

  const health1 = await get("/api/health");
  const connectors1 = Array.isArray(health1.body?.connectors) ? health1.body.connectors : [];
  for (const name of watched) {
    const c = connectors1.find((x) => String(x.platform) === name);
    say(`   ${name.padEnd(12)} connected=${c?.connected} silent=${c?.silent} age=${c?.ageHours ?? "—"}h`);
    if (!c?.connected) stop(`${name} lost its connection during the pilot`);
  }

  return finish(point);
}

function finish(point) {
  say(`\n${"=".repeat(78)}`);
  if (problems.length === 0) {
    say(`VERDICT: PASS`);
  } else {
    say(`VERDICT: FAIL — ${problems.length} problem(s)`);
    for (const p of problems) say(`  · ${p}`);
  }
  say(`${"=".repeat(78)}`);
  if (point) {
    say(`\nRestore point ${point.id} is recorded and untouched. Rolling back is a separate`);
    say(`decision and needs its own approval; nothing has been rolled back.`);
  }
  say(`\nbenchmarks/pilot-before.json, pilot-during.json, pilot-after.json written.`);
  say(`The Neon recovery branch was not touched. No external platform was written to.\n`);
  process.exit(problems.length ? 1 : 0);
}

main().catch((error) => {
  warn(`\nThe pilot stopped on an unexpected error: ${scrub(error?.message ?? error)}`);
  warn(`Nothing was rolled back. Check /api/admin/rebuild for the job's state.\n`);
  process.exit(1);
});
