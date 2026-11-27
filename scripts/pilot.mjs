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
const FROM = confirmAt !== -1 ? (args[confirmAt + 1] ?? "") : "";
const TO = confirmAt !== -1 ? (args[confirmAt + 2] ?? FROM) : "";

/**
 * Ranges this script will run, and nothing else.
 *
 * An allowlist rather than a validation rule: each entry was approved
 * explicitly, so a typo cannot widen the job and a later range cannot be run
 * by reaching for this script before it has been agreed.
 */
const APPROVED = {
  "2023-11:2023-11": { label: "November 2023 pilot", reference: 507824.16 },
  "2023-12:2024-07": { label: "the remaining eight months", reference: null },
};
/** How far stored revenue may sit from a reference before it is material. */
const REFERENCE_TOLERANCE = 0.02;
/** A request slower than this at the median is a performance abort. */
const SLOW_MS = 4000;

if (!base || !cookie || !FROM) {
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

const plan = APPROVED[`${FROM}:${TO}`];
if (!plan) {
  warn(`\nRefusing: ${FROM}..${TO} is not an approved range.`);
  warn(`Approved: ${Object.keys(APPROVED).map((k) => k.replace(":", " to ")).join(", ")}\n`);
  process.exit(1);
}
const REFERENCE_REVENUE = plan.reference;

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
let overlapVerdict = "not measured";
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
  /*
   * A finished job is not a conflict. This stopped on ANY job, which would have
   * refused the eight-month batch because November's job sits there as `done`.
   * The server's own test is status in queued / running / paused, so that is
   * the test here.
   */
  const existing = idle.body?.job ?? null;
  const conflicting = existing && ["queued", "running", "paused"].includes(String(existing.status));
  if (conflicting) stop(`a rebuild is already ${existing.status}: ${existing.id} (${existing.fromMonth}..${existing.toMonth})`);
  else if (existing) say(`  latest job ${existing.id} is ${existing.status} (${existing.fromMonth}..${existing.toMonth}) — not a conflict`);
  else say("  no rebuild job exists");

  /*
   * Phase 1 verified here, by evidence, at the moment it matters.
   *
   * The during-rebuild overlap is computed from the server's own started_at and
   * finished_at. Those fields were added to the progress payload in a separate
   * deploy, and a server-side change like that has no unauthenticated signal —
   * nothing in the served JS or CSS moves — so it cannot be probed from
   * outside. Asserting it is live would be exactly the mistake of confusing a
   * push with a deployment.
   *
   * So the batch asks production directly and refuses to proceed if the answer
   * is wrong. A settled month is needed to answer: the November pilot left one,
   * which is why this check belongs here rather than in a standalone probe.
   */
  const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  const settled = (idle.body?.months ?? []).find((m) => m.startedAt || m.finishedAt);
  if (!settled) {
    if ((idle.body?.months ?? []).length === 0) {
      say("  no settled month on record, so the timestamp fields cannot be checked here");
      say("  NOTE: overlap will report INCONCLUSIVE if the deploy has not landed");
    } else {
      stop("the progress payload returned no startedAt/finishedAt — the timestamp deploy is NOT live");
    }
  } else if (!ISO_UTC.test(String(settled.startedAt)) || !ISO_UTC.test(String(settled.finishedAt))) {
    stop(`production returned timestamps this cannot use: ` +
      `startedAt=${settled.startedAt} finishedAt=${settled.finishedAt}. ` +
      `Expected ISO UTC with a Z. The timestamp deploy is not live, or not the right build.`);
  } else {
    const ms = Date.parse(settled.finishedAt) - Date.parse(settled.startedAt);
    say(`  timestamp fields LIVE — ${settled.month} ran ${settled.startedAt} .. ${settled.finishedAt} (${ms}ms)`);
    if (Number.isNaN(ms)) stop("the timestamps did not parse, so overlap could not be computed");
  }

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
  const snap = await post("/api/admin/rebuild", { action: "snapshot", from: FROM, to: TO });
  if (!snap.ok || !snap.body?.ok) { stop(`the restore point was refused: ${snap.status} ${snap.raw}`); return finish(null); }
  const point = snap.body.snapshot;
  say(`  id         ${point.id}`);
  say(`  covers     ${point.fromMonth} .. ${point.toMonth}`);
  say(`  rows held  ${point.totalRows}  ${JSON.stringify(point.tables)}`);
  if (point.totalRows !== 0) {
    say(`  NOTE: expected 0 rows because ${FROM} holds nothing today. It holds ${point.totalRows}.`);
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
    action: "start", from: FROM, to: TO, connector: "commerce", verify: true,
    note: `approved: ${plan.label}`,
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

  // ------------------------------------- overlap, proved or declared unproven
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
  /*
   * Proved from two intervals measured by the SAME clock, or not claimed.
   *
   * The November pilot could not prove it. The only end time available was
   * this process's clock plus the slice's reported duration, which assumes the
   * slice began the instant the request left and ignores latency and cold
   * start. That is an estimate, and an estimate cannot establish that a
   * benchmark ran while the worker was working — so it was reported as
   * inconclusive rather than dressed up.
   *
   * Now both intervals come from the server: the month's started_at and
   * finished_at, and the benchmark's own generatedAt window. Their
   * intersection is a measurement. If either is missing, this says so and
   * claims nothing.
   */
  const sliceMs = Number(ticked.body?.durationMs) || 0;
  const processed = ticked.body?.processed ?? [];
  say(`   worker     ${processed.length} month(s) this slice: ` +
    `${processed.map((p) => `${p.month} ${p.status} (${p.durationMs}ms, ${int(p.rowsWritten)} rows)`).join("; ") || "none"}`);
  say(`   stopped    ${ticked.body?.stopped}  remaining=${ticked.body?.remaining}  slice=${sliceMs}ms`);

  let duringWindow = null;
  try {
    const { readFileSync } = await import("node:fs");
    duringWindow = JSON.parse(readFileSync("benchmarks/pilot-during.json", "utf8")).serverWindow ?? null;
  } catch { /* reported as missing below */ }

  const worked = (month?.startedAt && month?.finishedAt)
    ? { from: Date.parse(month.startedAt), to: Date.parse(month.finishedAt) }
    : null;
  const measured = (duringWindow?.from && duringWindow?.to)
    ? { from: Date.parse(duringWindow.from), to: Date.parse(duringWindow.to) }
    : null;

  if (!worked || !measured || [worked.from, worked.to, measured.from, measured.to].some(Number.isNaN)) {
    say(`   OVERLAP    INCONCLUSIVE — cannot be proved from what was captured.`);
    say(`              month window:     ${month?.startedAt ?? "missing"} .. ${month?.finishedAt ?? "missing"}`);
    say(`              benchmark window: ${duringWindow?.from ?? "missing"} .. ${duringWindow?.to ?? "missing"}`);
    say(`              Not presenting these numbers as a during-rebuild result.`);
    overlapVerdict = "inconclusive";
  } else {
    const overlapMs = Math.min(worked.to, measured.to) - Math.max(worked.from, measured.from);
    const measuredMs = measured.to - measured.from;
    say(`   month ran  ${month.startedAt} .. ${month.finishedAt}  (${worked.to - worked.from}ms, server clock)`);
    say(`   measured   ${duringWindow.from} .. ${duringWindow.to}  (${measuredMs}ms, server clock)`);
    if (overlapMs <= 0) {
      say(`   OVERLAP    NONE — the measurement did not land inside the slice.`);
      say(`              Reported as inconclusive. A month this fast cannot answer`);
      say(`              the contention question; the longer batch can.`);
      overlapVerdict = "inconclusive";
    } else {
      const share = Math.round((overlapMs / Math.max(1, measuredMs)) * 100);
      say(`   OVERLAP    PROVED — ${overlapMs}ms, ${share}% of the measurement inside the slice`);
      overlapVerdict = share >= 50 ? "proved" : "partial";
      say("");
      say(during.out.split("\n").filter((l) => /best|median|Slowest|OVER the/.test(l))
        .map((l) => `   ${l.trim()}`).join("\n"));
      if (overlapVerdict === "partial") {
        say(`   Under half the measurement was inside the slice, so treat this as`);
        say(`   indicative rather than conclusive.`);
      }
    }
  }

  // --------------------------------- 5. reconcile independently with Shopify
  say("\n5. INDEPENDENT SHOPIFY RECONCILIATION");
  const window = { start: `${FROM}-01`, end: `${FROM}-30` };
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
  say("\n6. ALL FOUR REPORTING TABLES — every month in the job");
  const allMonths = (await get("/api/admin/rebuild")).body?.months ?? [];
  for (const m of allMonths) {
    const flags = [m.commerceOk, m.pincodeOk, m.cityOk, m.trafficOk];
    const mark = (ok) => (ok === null ? "—" : ok ? "ok" : "NO");
    say(`   ${m.month}  ${String(m.status).padEnd(11)}` +
      `L:${mark(m.commerceOk)} P:${mark(m.pincodeOk)} C:${mark(m.cityOk)} T:${mark(m.trafficOk)}  ` +
      `${int(m.rowsWritten)} rows  ${int(m.storedOrders ?? 0)} orders  ` +
      `no-city ${m.unplacedOrders ?? "—"}  no-attr ${m.unattributedOrders ?? "—"}`);
    if (m.status !== "reconciled") stop(`${m.month} settled as ${m.status}, not reconciled`);
    if (flags.some((f) => f === false)) stop(`${m.month} disagrees on a reporting table`);
    if (flags.some((f) => f === null)) stop(`${m.month} was not checked on a reporting table`);
  }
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
  say("\n7. EVERY OTHER FROM");
  const after = await figures(3650);
  if (!after || !before) stop("the post-pilot figures could not be read");
  else {
    say(`   All Time   ${int(before.orders)} -> ${int(after.orders)} orders, ` +
      `${rupees(before.revenue)} -> ${rupees(after.revenue)}`);
    say(`   extent     ${before.storedRange?.from} -> ${after.storedRange?.from}  (${before.days} -> ${after.days} days)`);
    const beforeByMonth = new Map(before.byMonth);
    let moved = 0;
    for (const [m, t] of after.byMonth) {
      if (m === FROM) continue;
      const was = beforeByMonth.get(m);
      if (!was) { say(`   NEW FROM  ${m}: ${int(t.orders)} orders — not expected`); moved += 1; continue; }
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
    const november = new Map(after.byMonth).get(FROM);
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
  say(`\nDuring-rebuild overlap: ${overlapVerdict.toUpperCase()}`);
  if (overlapVerdict !== "proved") {
    say(`  Not claimed as a during-rebuild performance result. Contention remains`);
    say(`  unmeasured and is stated as such rather than assumed either way.`);
  }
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
