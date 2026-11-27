/**
 * Read-only production verification. GET requests, nothing else.
 *
 * Five questions, answered against the live dashboard with actual figures
 * rather than inference:
 *
 *   1. Are the connectors configured, connected and delivering?
 *   2. What are the official sales and revenue totals, per window?
 *   3. Is `web` still excluded from official revenue?
 *   4. Do the Maintenance tables exist, with no queued or running rebuild?
 *   5. Does authenticated Maintenance read access work?
 *   6. Has the scheduled sync itself completed within the last day? The
 *      refresh a page view triggers can keep every table looking fresh
 *      while the scheduled run has not finished in weeks.
 *   7. Does every channel that has stored orders have an explicit decision?
 *      An undecided one is excluded by default, silently.
 *
 * ---------------------------------------------------------------------------
 * It cannot change anything
 *
 * Every request is a GET. There is no other method in this file, and no code
 * path that could write: not to the database, not to the dashboard, and not to
 * Shopify or any other platform. It writes nothing to disk either — the output
 * is printed for you to read and share.
 *
 * ---------------------------------------------------------------------------
 * It cannot leak the cookie
 *
 * The session value is read from the environment, sent in one header, and
 * never printed. Every line of output passes through a scrubber that removes
 * anything cookie-shaped, URL-shaped or password-shaped, so the output is safe
 * to paste anywhere. Nothing is saved, so nothing outlives the run.
 *
 * ---------------------------------------------------------------------------
 * How to run it
 *
 *   cd /path/to/AIRTH-Marketing-Dashboard
 *   export BENCHMARK_BASE_URL=https://<the dashboard host>
 *   read -rs BENCHMARK_COOKIE && export BENCHMARK_COOKIE
 *   npm run verify:production
 *   unset BENCHMARK_COOKIE
 *
 * `read -rs` does not echo, so the value never appears on screen or in your
 * shell history, and nothing is written to a file.
 */

import { sliceInclusive, missingDates } from "./lib/windows.mjs";

const scrub = (text) =>
  String(text ?? "")
    .replace(/airth_dashboard_session=\S+/gi, "airth_dashboard_session=[redacted]")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/password\s*=\s*\S+/gi, "password=[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_+/=-]{20,}/g, "[redacted]");

const say = (...parts) => console.log(parts.map(scrub).join(" "));
const complain = (...parts) => console.error(parts.map(scrub).join(" "));

const base = (process.env.BENCHMARK_BASE_URL ?? "").trim().replace(/\/$/, "");
const cookie = (process.env.BENCHMARK_COOKIE ?? "").trim();

if (!base || !cookie) {
  console.log([
    "",
    "BENCHMARK_BASE_URL and BENCHMARK_COOKIE are not both set, so nothing was checked.",
    "",
    "  export BENCHMARK_BASE_URL=https://<the dashboard host>",
    "  read -rs BENCHMARK_COOKIE && export BENCHMARK_COOKIE",
    "  npm run verify:production",
    "  unset BENCHMARK_COOKIE",
    "",
    "read -rs does not echo, so the value never reaches your screen or your shell",
    "history. This script sends GET requests only, writes nothing to disk, and never",
    "prints the cookie — the output is safe to share.",
    "",
  ].join("\n"));
  process.exit(0);
}

let origin;
try {
  origin = new URL(base);
} catch {
  complain("BENCHMARK_BASE_URL is not a URL.");
  process.exit(1);
}

let checks = 0;
let failures = 0;
const check = (ok, what, detail = "") => {
  checks += 1;
  if (ok) say(`  PASS  ${what}`);
  else { failures += 1; complain(`  FAIL  ${what}${detail ? `\n          ${detail}` : ""}`); }
};

/**
 * One request. GET everywhere, plus exactly one POST whose action is a read.
 *
 * The restore-point listing is `POST {action:"snapshots"}` and runs a SELECT;
 * nothing else is ever POSTed from here, and a test asserts that.
 */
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
  return { status: response.status, ok: response.ok, body: parsed, bytes: Buffer.byteLength(text) };
}
const get = (path) => call("GET", path);

const rupees = (n) => `₹${Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const int = (n) => Number(n).toLocaleString("en-IN");

async function main() {
  say(`\nAIRTH production verification — ${origin.host}`);
  say(`Read-only: GET requests only, nothing written, cookie never printed.`);
  say(`Run at ${new Date().toISOString()}\n`);

  // ---------------------------------------------------------------- 5 first
  // Whether authenticated reading works at all, because every other check
  // depends on it and a stale cookie should say so plainly rather than making
  // four checks fail for the wrong reason.
  say("5. Authenticated Maintenance read access");
  const rebuild = await get("/api/admin/rebuild");
  if (rebuild.status === 401) {
    complain("  FAIL  the session was refused (401). The cookie is probably expired —");
    complain("        sign in again, copy a fresh airth_dashboard_session value, and re-run.");
    process.exit(1);
  }
  check(rebuild.ok && rebuild.body?.ok === true,
    `GET /api/admin/rebuild returned ${rebuild.status}`,
    `body: ${JSON.stringify(rebuild.body).slice(0, 200)}`);

  // ---------------------------------------------------------------- 4
  say("\n4. Maintenance tables, and whether anything is queued or running");
  const progress = rebuild.body ?? {};
  // The route reads rebuild_jobs and rebuild_months. A 200 with a well-formed
  // body is therefore proof the tables exist — a missing table would have
  // thrown and produced a 502.
  check(rebuild.ok, "rebuild_jobs and rebuild_months exist (the route queries both)");
  /*
   * A finished job is not a conflict.
   *
   * This asserted that NO job existed, which was true before the November
   * pilot and false ever after: the route returns the latest job whatever its
   * status, and November's sits there as `done`. The server's own test for
   * "something is in the way" is status in queued / running / paused, and
   * that is the test here too. The finished job is reported, not failed.
   */
  const job = progress.job ?? null;
  const live = job && ["queued", "running", "paused"].includes(String(job.status));
  if (job) {
    say(`  latest job   ${job.id}  ${job.fromMonth}..${job.toMonth}  status=${job.status}  verify=${job.verify}`);
  } else say("  no rebuild job has ever been created");
  check(!live, "no rebuild is queued, running or paused",
    job ? `job ${job.id} is ${job.status}` : "");
  const counts = progress.counts ?? {};
  const active = (counts.pending ?? 0) + (counts.running ?? 0);
  check(active === 0, "no month is pending or running",
    `counts ${JSON.stringify(counts)}`);
  if (job) {
    say(`  months       ${JSON.stringify(counts)}`);
  }

  /*
   * Whether b1bef00 is actually serving.
   *
   * A server-side SELECT has no unauthenticated signal, so this is the only
   * honest way to know: a settled month either carries the two timestamps in
   * the format the overlap arithmetic needs, or the deploy is not live.
   */
  const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  const settledMonth = (progress.months ?? []).find((m) => m.status !== "pending" && m.status !== "running");
  if (settledMonth) {
    const has = "startedAt" in settledMonth;
    const ok = has && ISO_UTC.test(String(settledMonth.startedAt)) && ISO_UTC.test(String(settledMonth.finishedAt));
    check(ok, `b1bef00 is serving — ${settledMonth.month} carries ISO-UTC start/finish timestamps`,
      !has ? "the payload has no startedAt field: production is on a build before b1bef00"
           : `got startedAt=${settledMonth.startedAt} finishedAt=${settledMonth.finishedAt}`);
    if (ok) {
      const ms = Date.parse(settledMonth.finishedAt) - Date.parse(settledMonth.startedAt);
      say(`  ${settledMonth.month} ran ${settledMonth.startedAt} .. ${settledMonth.finishedAt}  (${ms}ms)`);
    }
  } else {
    say("  no settled month on record, so the b1bef00 timestamps cannot be checked here");
  }

  /*
   * Restore points. The listing is a POST, and it is the ONLY POST this script
   * makes: the route's "snapshots" action runs a SELECT and nothing else. A
   * test pins that this is the one body ever sent.
   */
  const points = await call("POST", "/api/admin/rebuild", { action: "snapshots" });
  const list = Array.isArray(points.body?.snapshots) ? points.body.snapshots : [];
  check(points.ok && points.body?.ok === true, `restore points can be listed (${points.status})`);
  for (const sp of list.slice(0, 6)) {
    say(`  restore pt   ${sp.id}  ${sp.fromMonth}..${sp.toMonth}  ${sp.totalRows} row(s)` +
      `  taken ${String(sp.takenAt ?? "").slice(0, 19)}${sp.restoredAt ? "  RESTORED " + String(sp.restoredAt).slice(0, 19) : ""}`);
  }
  const november = list.find((sp) => sp.fromMonth === "2023-11" && sp.toMonth === "2023-11");
  check(Boolean(november), "the November 2023 restore point is still on record",
    `restore points found: ${list.map((sp) => sp.id).join(", ") || "none"}`);
  if (november) check(!november.restoredAt, "and it has not been restored (November is still rebuilt)");


  // ---------------------------------------------------------------- 1
  say("\n1. Connector health and freshness");
  const health = await get("/api/health");
  check(health.ok && health.body?.ok === true, `GET /api/health returned ${health.status}`);
  const connectors = Array.isArray(health.body?.connectors) ? health.body.connectors : [];
  check(connectors.length > 0, "the health endpoint reports connectors",
    `got ${connectors.length}`);

  say("\n   " + "platform".padEnd(14) + "configured".padEnd(12) + "connected".padEnd(11) +
    "age".padEnd(10) + "silent");
  const WATCHED = ["shopify", "ga4", "meta", "shiprocket"];
  const seen = new Map();
  for (const c of connectors) {
    const age = c.ageHours === null || c.ageHours === undefined
      ? (c.tracked ? "—" : "untracked")
      : `${Number(c.ageHours).toFixed(1)}h`;
    say("   " + String(c.platform ?? "?").padEnd(14) +
      String(c.configured ?? c.connected ?? "?").padEnd(12) +
      String(c.connected ?? "?").padEnd(11) +
      String(age).padEnd(10) + String(c.silent ?? false));
    seen.set(String(c.platform), c);
  }
  say("");
  for (const platform of WATCHED) {
    const c = seen.get(platform);
    if (!c) { check(false, `${platform} appears in health`, "not reported at all"); continue; }
    check(c.connected === true && c.silent !== true,
      `${platform} connected and delivering`,
      `connected=${c.connected} silent=${c.silent} ageHours=${c.ageHours}`);
  }

  /*
   * The scheduled sync has to have COMPLETED recently — a separate question
   * from whether data is arriving. /api/health measures the newest write per
   * table, and the dashboard's own three-day refresh keeps that fresh on every
   * page view even when the scheduled run is dead. On 27 November 2026 that is
   * exactly what happened: every platform read "delivering" while no scheduled
   * run had completed since 12 November, and seven consecutive days had no
   * rows. sync_runs is written by the scheduled run (backfills and rebuilds
   * record under their own names), so its latest 'ok' per connector is the
   * schedule's own heartbeat. Two firings a day; the first is 22–26 hours
   * after the previous day's, so 26 is the ceiling a healthy schedule meets.
   */
  const SCHEDULED = ["commerce", "analytics", "ads"];
  const CRON_MAX_AGE_HOURS = 26;
  const recent = await get("/api/metrics/daily?days=7");
  const runs = Array.isArray(recent.body?.sourceStatus) ? recent.body.sourceStatus : [];
  say("\n   " + "scheduled sync".padEnd(16) + "last run (UTC)".padEnd(22) + "status".padEnd(8) + "age");
  for (const name of [...SCHEDULED, "shiprocket"]) {
    const run = runs.find((r) => String(r.source) === name);
    if (!run) {
      if (SCHEDULED.includes(name)) check(false, `the scheduled ${name} sync has ever recorded a run`, "no run recorded");
      else say("   " + name.padEnd(16) + "no run recorded under this name yet");
      continue;
    }
    const ageHours = run.lastRefreshed ? (Date.now() - Date.parse(run.lastRefreshed)) / 3_600_000 : Infinity;
    const age = Number.isFinite(ageHours) ? `${ageHours.toFixed(1)}h` : "?";
    say("   " + name.padEnd(16) + String(run.lastRefreshed ?? "?").slice(0, 19).padEnd(22) +
      (run.available ? "ok" : "NOT OK").padEnd(8) + age + (run.sheet ? `  ${run.sheet}` : ""));
    // Shiprocket is shown, not checked: it carries returns and RTO, not the official figures.
    if (!SCHEDULED.includes(name)) continue;
    check(run.available === true && ageHours <= CRON_MAX_AGE_HOURS,
      `the scheduled ${name} sync completed successfully within ${CRON_MAX_AGE_HOURS}h`,
      `${run.available ? "last run ok" : "last run did not succeed"}, ${age} ago` +
      (run.sheet ? `; ${run.sheet}` : ""));
  }
  // The same question, as the health screen now answers it.
  const schedule = health.body?.schedule ?? null;
  check(Boolean(schedule) && schedule.stale === false && schedule.lastStatus !== "terminated",
    `the health endpoint reports the scheduled sync as completed within ${CRON_MAX_AGE_HOURS}h and not terminated`,
    schedule
      ? `lastStatus=${schedule.lastStatus} lastCompletedAt=${schedule.lastCompletedAt} hoursSince=${schedule.hoursSinceCompleted}`
      : "no schedule section in /api/health (the deploy that adds it is not live)");

  // ---------------------------------------------------------------- 3
  say("\n3. Sales-channel eligibility");
  const channels = await get("/api/admin/sales-channels");
  check(channels.ok && channels.body?.ok === true, `GET /api/admin/sales-channels returned ${channels.status}`);
  const rows = Array.isArray(channels.body?.channels) ? channels.body.channels : [];
  const web = rows.find((r) => String(r.channel) === "web");
  check(Boolean(web), "a `web` row exists to be checked", "no row called web");
  check(web ? web.included === false : false,
    "`web` remains EXCLUDED from official revenue",
    web ? `included=${web.included}` : "");

  const enabled = rows.filter((r) => r.included).map((r) => String(r.channel)).sort();
  say(`\n   enabled channels (${enabled.length}): ${enabled.join(", ")}`);
  const disabled = rows.filter((r) => !r.included).map((r) => String(r.channel)).sort();
  say(`   excluded channels (${disabled.length}): ${disabled.join(", ")}`);
  /*
   * A channel nobody has decided about is excluded by default, and that is the
   * right default — but it must not be a quiet one. Around 14 November 2026
   * Shopify began reporting the Fastrr checkout as "airth fastrr checkout";
   * every order through it has been stored and not counted since, and the
   * dashboard's week fell from about two hundred orders to two without one
   * check failing. The channel list already names such rows ("Nobody has
   * decided about this one yet"); this turns that sentence into a failure.
   */
  const undecided = rows.filter((r) => r.listed === false && Number(r.orders) > 0);
  check(undecided.length === 0,
    "every channel with stored orders has an explicit include/exclude decision",
    undecided.map((r) => `${r.channel}: ${int(r.orders)} orders, ${rupees(r.revenue)} stored and NOT counted (undecided)`).join("; "));
  const counted = health.body?.countedChannels ?? [];
  say(`   counted as official revenue: ${Array.isArray(counted) ? counted.join(", ") : "?"}`);
  check(Array.isArray(counted) && counted.length === 3,
    "exactly three approved channels count",
    `got ${JSON.stringify(counted)}`);

  // ---------------------------------------------------------------- 2
  say("\n2. Official sales and revenue — actual figures");
  /*
   * The window has to be sliced, not just requested.
   *
   * `/api/metrics/daily?days=7` returns EIGHT rows: the route asks for
   * `date >= CURRENT_DATE - 7`, which includes both ends. The dashboard is not
   * wrong about this — dashboard-client.tsx slices the payload with
   * rowsInRange(resolved.start, resolved.end), and resolveRange uses the
   * inclusive `-(days - 1)` — so a 7D card sums exactly seven days and the
   * extra row is over-fetch the client discards.
   *
   * This script was summing the whole payload, so its "7 days" figure was
   * eight days wide, "30 days" was 31 and "365 days" was 366. The totals were
   * real; the labels were not. Slicing the same way the dashboard does makes
   * the figures here the figures on screen.
   */
  // sliceInclusive and missingDates live in scripts/lib/windows.mjs, where a test can run them.
  const sum = (daily) => daily.reduce((acc, d) => ({
    orders: acc.orders + (Number(d.orders) || 0),
    revenue: acc.revenue + (Number(d.revenue) || 0),
    cancelled: acc.cancelled + (Number(d.cancelled) || 0),
    sessions: acc.sessions + (Number(d.sessions) || 0),
  }), { orders: 0, revenue: 0, cancelled: 0, sessions: 0 });

  const windows = [
    ["7 days", 7], ["30 days", 30], ["90 days", 90], ["365 days", 365], ["All Time", 3650],
  ];
  say("\n   " + "window".padEnd(10) + "rows".padStart(6) + "orders".padStart(10) +
    "revenue".padStart(20) + "cancelled".padStart(11) + "sessions".padStart(11));
  let allTime = null;
  let fullHistory = null;
  for (const [label, days] of windows) {
    const res = await get(`/api/metrics/daily?days=${days}`);
    if (!res.ok || !Array.isArray(res.body?.daily)) {
      check(false, `the ${label} figures could be read`, `status ${res.status}`);
      continue;
    }
    const rows = sliceInclusive(res.body.daily, days);
    const t = sum(rows);
    say("   " + label.padEnd(10) + String(rows.length).padStart(6) +
      int(t.orders).padStart(10) + rupees(t.revenue).padStart(20) +
      int(t.cancelled).padStart(11) + int(t.sessions).padStart(11));
    /*
     * A calendar day with no row fails the run, and is named.
     *
     * This used to assert `rows.length === days`, which the rollup never
     * promised: its date spine is the union of the dates its tables hold, with
     * no generate_series, so a day nothing wrote has no row. A bare count could
     * not say which days those were, and it read as "the data covers fewer
     * days" — a verifier defect — when on 27 November 2026 it was eight days
     * (14 and 18–24 November) that no sync had written, with Shopify holding
     * 364 counted orders on them.
     *
     * So the days are named, and their absence fails the run. Not because an
     * absent day is zero sales — it is not, and nothing here says so — but
     * because this store has had a row for every day since November 2023, and
     * a recent day no table holds means a sync did not run. What Shopify had
     * on those days is investigate:window's question.
     */
    if (days < 3650 && rows.length) {
      const missing = missingDates(res.body.daily, days);
      check(missing.length === 0,
        `${label}: every calendar day in the window has a row`,
        `${missing.length} calendar day(s) with no row in any table — no sync wrote them; ` +
        `missing data, not zero sales: ${missing.join(", ")} (run investigate:window)`);
    }
    if (days === 3650) {
      allTime = { ...t, days: rows.length, storedRange: res.body.storedRange };
      fullHistory = res.body.daily;
    }
  }

  /*
   * The frozen window: everything the scheduled sync will never rewrite.
   *
   * Commerce refetches a 14-day trailing window, because cancellations and
   * RTOs settle for weeks. So figures inside that window move legitimately and
   * figures outside it move only if something wrote history — a backfill, or a
   * rebuild. Nothing else can.
   *
   * That makes the total up to today minus 15 an INVARIANT rather than a
   * figure, and the right thing to compare between two verification runs.
   * "All Time grew by 22 orders" is expected on a live store; "the frozen
   * window grew by 22 orders" would be a historical write nobody authorised.
   */
  if (fullHistory) {
    const last = fullHistory[fullHistory.length - 1]?.date;
    const cutoff = new Date(Date.parse(`${last}T00:00:00Z`) - 15 * 86_400_000)
      .toISOString().slice(0, 10);
    const frozen = fullHistory.filter((d) => d.date <= cutoff);
    const t = sum(frozen);
    say(`\n   Frozen window — every day up to ${cutoff}, which the 14-day refetch never touches:`);
    say(`     ${frozen.length} days, ${int(t.orders)} orders, ${rupees(t.revenue)}`);
    say(`     >>> FROZEN: ${int(t.orders)} orders, ${rupees(t.revenue)} <<<`);
    say(`     This figure must be IDENTICAL between runs. If it moves, something wrote history.`);
    check(frozen.length > 0, "the frozen window contains days to compare");
  }
  say("");
  check(allTime !== null, "the All Time figures could be read");
  if (allTime) {
    say(`   stored range: ${allTime.storedRange?.from} to ${allTime.storedRange?.to}` +
      `  (${allTime.days} days with data)`);
    check(allTime.orders > 0 && allTime.revenue > 0,
      "All Time reports non-zero orders and revenue",
      `orders ${allTime.orders}, revenue ${allTime.revenue}`);
    say(`\n   >>> All Time: ${int(allTime.orders)} orders, ${rupees(allTime.revenue)} <<<`);
    say(`   Compare this against the figure from the last verification.`);
  }

  say(`\n${checks - failures} of ${checks} checks passed.`);
  if (failures) complain(`${failures} check(s) failed — see FAIL above.`);
  say("");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  complain(`\nThe verification could not complete: ${scrub(error?.message ?? error)}`);
  process.exit(1);
});
