/**
 * Why do recent windows have fewer dates than calendar days? Read-only.
 *
 * The production verification of 27 November 2026 found that the last 7, 30,
 * 90 and 365 days held 3, 22, 82 and 357 dated rows — four calendar days absent
 * in the last week and eight in the last month, none older — and that the week
 * showed two orders against 948 for the month. Three explanations are
 * possible, and they call for different responses:
 *
 *   missing data     the syncs did not write those days — a production defect
 *   genuine absence  Shopify had no orders, GA4 no sessions and the ad
 *                    platforms no spend on those days, so the rollup correctly
 *                    has nothing to show
 *   test logic       the verifier asserted something the rollup never promised
 *
 * The third is already known to be true in part: daily_rollup's date spine is
 * the union of the dates its three tables hold, with no generate_series, so a
 * day with nothing in commerce_daily, sessions_daily or platform_daily has no
 * row. That makes "covers exactly N days" wrong in principle. It does not make
 * the absent days harmless — a live store has sessions every day, so a day
 * absent from every table is an anomaly until the data says otherwise.
 *
 * This script gets the data, from three GET routes:
 *   /api/metrics/daily?days=365  the rollup, the last sync run per connector,
 *                                the freshness job's state
 *   /api/health                  hours since each platform last wrote a row
 *   /api/admin/reconcile         a fresh read-only Shopify fetch beside what is
 *                                stored, per date, plus Overview against Order
 *                                Geography for the same dates
 *
 * It writes nothing anywhere and never prints the cookie. One thing to know:
 * /api/metrics/daily is the dashboard's own data route, and like every page
 * load it may schedule the application's routine three-day refresh after it
 * responds (lib/sync/ensure-fresh.ts). This script adds no write of its own,
 * and it does not suspend the dashboard's normal behaviour either. The rollup
 * is read a second time at the end so that any change during the run is
 * reported rather than hidden.
 *
 *   export BENCHMARK_BASE_URL=https://airth-marketing-dashboard.vercel.app
 *   read -rs BENCHMARK_COOKIE && export BENCHMARK_COOKIE
 *   npm run investigate:window
 *   unset BENCHMARK_COOKIE
 */

const scrub = (text) =>
  String(text ?? "")
    .replace(/airth_dashboard_session=\S+/gi, "airth_dashboard_session=[redacted]")
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/([?&](?:token|key|access_token|api_key|secret|password)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_+/=-]{20,}/g, "[redacted]");
const say = (...parts) => console.log(parts.map(scrub).join(" "));
const complain = (...parts) => console.error(parts.map(scrub).join(" "));

const base = (process.env.BENCHMARK_BASE_URL ?? "").trim().replace(/\/$/, "");
const cookie = (process.env.BENCHMARK_COOKIE ?? "").trim();
if (!base || !cookie) {
  console.log([
    "",
    "BENCHMARK_BASE_URL and BENCHMARK_COOKIE are not both set, so nothing was read.",
    "",
    "  export BENCHMARK_BASE_URL=https://airth-marketing-dashboard.vercel.app",
    "  read -rs BENCHMARK_COOKIE && export BENCHMARK_COOKIE",
    "  npm run investigate:window",
    "  unset BENCHMARK_COOKIE",
    "",
    "GET requests only. Writes nothing. The cookie is never printed.",
    "",
  ].join("\n"));
  process.exit(0);
}
const origin = new URL(base);

async function get(path) {
  const response = await fetch(new URL(path, origin), {
    method: "GET",
    headers: { Cookie: `airth_dashboard_session=${cookie}`, "Cache-Control": "no-cache" },
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* reported raw below */ }
  return { status: response.status, ok: response.ok, body, raw: text.slice(0, 300) };
}

/** Refuses to print zeros for fields that are not there. */
function shape(object, keys, what) {
  const missing = keys.filter((key) => !(key in (object ?? {})));
  if (missing.length) {
    complain(`${what} lacks ${missing.join(", ")} — the route's shape is not the one this script was written ` +
      `against. Stopping rather than printing zeros that would read as findings.`);
    process.exit(1);
  }
}

const DAY = 86_400_000;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const todayIn = (zone) => new Intl.DateTimeFormat("en-CA", {
  timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());
const weekday = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
const rupees = (n) => `₹${Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const int = (n) => String(Math.round(Number(n) || 0));
const span = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };
const sum = (rows, key) => rows.reduce((acc, row) => acc + (Number(row?.[key]) || 0), 0);

async function readDaily() {
  const res = await get("/api/metrics/daily?days=365");
  if (res.status === 401) { complain("Session refused (401). Copy a fresh cookie and re-run."); process.exit(1); }
  if (!res.ok || !Array.isArray(res.body?.daily)) { complain(`/api/metrics/daily: ${res.status} ${res.raw}`); process.exit(1); }
  if (res.body.daily.length) {
    shape(res.body.daily[0], ["date", "orders", "revenue", "revenueSource", "sessions", "spend", "meta", "google"], "daily[0]");
  }
  return res.body;
}

/** Which tables gave this day its row, as far as the rollup's columns can tell. */
function contributors(row) {
  const parts = [];
  if (row.revenueSource && row.revenueSource !== "none") parts.push(`commerce(${row.revenueSource})`);
  if (Number(row.sessions) > 0) parts.push("sessions");
  const ads = Number(row.spend) + Number(row.meta?.impressions ?? 0) + Number(row.google?.impressions ?? 0)
    + Number(row.meta?.clicks ?? 0) + Number(row.google?.clicks ?? 0);
  if (ads > 0) parts.push("ads");
  return parts.length ? parts.join("+") : "a zero-valued row only";
}

async function main() {
  say(`\nWindow investigation — ${origin.host} — ${new Date().toISOString()}`);
  say("Read-only: three GET routes, nothing written by this script.\n");

  // ----------------------------------------------------------- 1. the store
  const daily = await readDaily();
  const rows = daily.daily;
  const byDate = new Map(rows.map((row) => [row.date, row]));
  const todayIst = todayIn("Asia/Kolkata");
  const todayUtc = new Date().toISOString().slice(0, 10);
  const lastRow = rows.length ? rows[rows.length - 1].date : null;
  const behind = lastRow ? Math.round((Date.parse(todayIst) - Date.parse(lastRow)) / DAY) : null;

  say("1. The store's own view");
  say(`   server generatedAt      ${daily.generatedAt}`);
  say(`   today (IST, reporting)  ${todayIst}      today (UTC) ${todayUtc}`);
  say(`   stored range            ${daily.storedRange?.from} .. ${daily.storedRange?.to}  (${daily.storedDaysAvailable} calendar days)`);
  say(`   rows returned           ${rows.length}  (${daily.availableRange?.from} .. ${daily.availableRange?.to})`);
  say(`   newest dated row        ${lastRow}` +
    (behind === null ? "" : behind === 0 ? "   = today IST" : behind < 0 ? `   ${-behind} day(s) AHEAD of today IST` : `   ${behind} day(s) BEHIND today IST`));
  if (daily.freshness) {
    const f = daily.freshness;
    say(`   freshness job           last success ${f.lastSuccessAt ?? "never"}` +
      (f.minutesSinceSuccess === null || f.minutesSinceSuccess === undefined ? "" : ` (${f.minutesSinceSuccess} min ago)`) +
      `  stale=${f.stale}`);
  } else {
    say("   freshness job           no state reported");
  }

  // --------------------------------------------- 2. the verifier's windows
  // Exactly the slicing verify:production uses: anchored on the newest row,
  // back N-1 days. This reproduces the four failed checks from the same data.
  say("\n2. The four windows as the verifier slices them (anchored on the newest row)");
  const verifierView = {};
  for (const n of [7, 30, 90, 365]) {
    if (!lastRow) break;
    const from = addDays(lastRow, -(n - 1));
    const inWindow = rows.filter((row) => row.date >= from && row.date <= lastRow);
    const absent = span(from, lastRow).filter((d) => !byDate.has(d));
    verifierView[n] = { from, to: lastRow, rows: inWindow.length, absent, orders: sum(inWindow, "orders"), revenue: sum(inWindow, "revenue") };
    say(`   ${String(n).padStart(3)} days  ${from} .. ${lastRow}  ${String(inWindow.length).padStart(3)} rows, ${absent.length} absent` +
      `  orders ${int(verifierView[n].orders).padStart(6)}  revenue ${rupees(verifierView[n].revenue)}`);
    if (absent.length) say(`             absent: ${absent.join(", ")}`);
  }

  // ------------------------------------- 3. the calendar, anchored on today
  // The dashboard anchors its presets on min(newest row, today IST). Anchoring
  // on today instead shows a trailing gap — days after the newest row — which
  // neither the dashboard nor the verifier can see.
  const end = todayIst;
  const start30 = addDays(end, -29);
  const start7 = addDays(end, -6);
  const calendar = span(start30, end);
  const absent = calendar.filter((d) => !byDate.has(d));
  say(`\n3. Every calendar day ${start30} .. ${end} (today IST): ${calendar.length} days, ${calendar.length - absent.length} with a row, ${absent.length} absent`);
  say("   " + "date".padEnd(12) + "day".padEnd(5) + "orders".padStart(7) + "revenue".padStart(16) +
    "sessions".padStart(9) + "spend".padStart(11) + "  row comes from");
  for (const d of calendar) {
    const row = byDate.get(d);
    const label = d.padEnd(12) + weekday(d).padEnd(5);
    if (!row) {
      say("   " + label + "—".padStart(7) + "NO ROW".padStart(16) + "—".padStart(9) + "—".padStart(11) +
        (d === todayIst ? "  (today — partial day, a row appears after the first sync of the day)" : "  nothing in any table"));
      continue;
    }
    say("   " + label + int(row.orders).padStart(7) + rupees(row.revenue).padStart(16) +
      int(row.sessions).padStart(9) + rupees(row.spend).padStart(11) + `  ${contributors(row)}`);
  }
  const absentNotToday = absent.filter((d) => d !== todayIst);
  const emptyPresent = calendar.filter((d) => { const r = byDate.get(d); return r && !Number(r.orders) && !Number(r.sessions) && !Number(r.spend); });
  say(`\n   absent days (no row in commerce_daily, sessions_daily or platform_daily): ${absent.join(", ") || "none"}`);
  say(`   of which today IST (expected until the day's first sync): ${absent.includes(todayIst) ? todayIst : "—"}`);
  say(`   present but all-zero rows: ${emptyPresent.join(", ") || "none"}`);
  if (absentNotToday.length) {
    const days = absentNotToday.map((d) => new Date(`${d}T00:00:00Z`).getUTCDay());
    say(`   pattern: ${days.every((w) => w === 0 || w === 6) ? "every absent day is a weekend" : "absent days include weekdays"}; ` +
      `${absentNotToday.filter((d) => d >= start7).length} fall in the last 7 days; ` +
      `${absentNotToday.filter((d) => d < addDays(end, -14)).length} are older than the 14-day commerce refetch window`);
  }

  // ------------------------------------------------------------ 4. the syncs
  say("\n4. Did the syncs run? Last run per connector (sync_runs; skipped runs excluded)");
  const status = Array.isArray(daily.sourceStatus) ? daily.sourceStatus : [];
  if (!status.length) say("   (no sync runs reported)");
  for (const s of status) {
    say(`   ${String(s.source).padEnd(18)} ${s.available ? "ok    " : "FAILED"}  ${String(s.lastRefreshed ?? "?").slice(0, 19)}Z  rows written ${String(s.rowCount).padStart(6)}` +
      (s.sheet ? `  ${s.sheet}` : ""));
  }
  const health = await get("/api/health");
  const connectors = Array.isArray(health.body?.connectors) ? health.body.connectors : [];
  say("\n   Hours since each platform last WROTE a row (MAX(synced_at); 'silent' past 36h):");
  if (!connectors.length) say(`   (health unavailable: ${health.status})`);
  const seen = new Set();
  for (const c of connectors) {
    if (seen.has(c.platform)) continue;
    seen.add(c.platform);
    say(`   ${String(c.platform).padEnd(12)} connected=${String(c.connected).padEnd(5)} tracked=${String(c.tracked).padEnd(5)} ` +
      `age=${c.ageHours === null || c.ageHours === undefined ? "—".padEnd(6) : (Number(c.ageHours).toFixed(1) + "h").padEnd(6)} silent=${c.silent}`);
  }
  say("   A fresh write time says a sync ran; it does not say the rows it wrote were complete.");

  // ------------------------------------ 5. Shopify itself, fresh, read-only
  say(`\n5. Shopify, read-only, for ${start30} .. ${end} (one fetch, no write)`);
  const rec = await get(`/api/admin/reconcile?start=${start30}&end=${end}`);
  let reconciled = null;
  if (!rec.ok || !rec.body?.ok) {
    complain(`   reconcile could not run: ${rec.status} ${rec.raw}`);
  } else {
    const r = rec.body;
    shape(r, ["fetched", "stored", "byDate", "possibleDiscrepancies", "fallbackDates", "warnings", "screens"], "reconcile");
    shape(r.fetched, ["orders", "countedOrders", "revenue", "countedRevenue"], "reconcile.fetched");
    shape(r.stored, ["orders", "revenue"], "reconcile.stored");
    if (r.byDate.length) shape(r.byDate[0], ["date", "shopifyOrders", "shopifyRevenue", "storedOrders", "storedRevenue", "orderGap", "revenueGap"], "reconcile.byDate[0]");
    shape(r.screens, ["ledger", "geography", "disagreeing"], "reconcile.screens");
    reconciled = r;

    say(`   Shopify, fetched        ${r.fetched.orders} orders in range (${r.fetched.countedOrders} counted: approved channel, not cancelled), ${rupees(r.fetched.countedRevenue)} counted`);
    say(`   stored, Shopify-sourced ${r.stored.orders} orders, ${rupees(r.stored.revenue)}   (every channel; the dashboard counts approved channels only)`);
    say(`   gap (counted − stored)  ${r.fetched.countedOrders - r.stored.orders} orders, ${rupees(r.fetched.countedRevenue - r.stored.revenue)}`);
    const rollup30 = calendar.map((d) => byDate.get(d)).filter(Boolean);
    say(`   dashboard rollup, same ${calendar.length} days: ${int(sum(rollup30, "orders"))} orders, ${rupees(sum(rollup30, "revenue"))}`);
    if (r.shopifyCount) {
      const c = r.shopifyCount;
      say(`   Shopify's own count     ${c.count} (${c.precision}${c.conclusive ? "" : " — not exact"}) over a search one day wider at each end, test orders included`);
      say(`   fetch completeness      count ${c.count} vs fetched ${r.fetched.orders}: ` +
        (c.count < r.fetched.orders ? "count BELOW fetched — cannot happen if both are right"
          : c.count - r.fetched.orders > Math.max(10, 0.2 * r.fetched.orders) ? "count well above fetched — the fetch may be INCOMPLETE; the sync uses this same fetch"
            : "consistent within the wider search's margin"));
    } else {
      say("   Shopify's own count     unavailable");
    }
    for (const w of r.warnings) say(`   warning                 ${w}`);

    // The channels the orders came through, and whether each one counts. On
    // 27 November 2026 this table was the whole answer: an uncounted channel
    // under a new name carried nearly every order.
    say(`\n   Shopify's orders by channel over these ${calendar.length} days (counted = in the approved list):`);
    say("   " + "channel".padEnd(28) + "counted".padEnd(9) + "orders".padStart(7) + "revenue".padStart(17) + "cancelled".padStart(10));
    const byChannel = Array.isArray(r.byChannel) ? r.byChannel : [];
    const countedTotal = byChannel.filter((c) => c.counted).reduce((a, c) => a + Number(c.shopifyOrders), 0);
    for (const c of byChannel) {
      say("   " + String(c.channel).padEnd(28) + (c.counted ? "yes" : "NO").padEnd(9) + int(c.shopifyOrders).padStart(7) +
        rupees(c.shopifyRevenue).padStart(17) + int(c.shopifyCancelled).padStart(10));
    }
    for (const c of byChannel.filter((c) => !c.counted && Number(c.shopifyOrders) > countedTotal)) {
      say(`   !! "${c.channel}" is NOT counted yet carries more orders than every counted channel together. ` +
        `If it is a sales channel under a new name, the collapse in counted orders is this, not an empty store.`);
    }
    const chans = await get("/api/admin/sales-channels");
    const undecided = (Array.isArray(chans.body?.channels) ? chans.body.channels : []).filter((c) => c.listed === false && Number(c.orders) > 0);
    say(`\n   Channels with stored orders that nobody has decided about (excluded by default): ${undecided.length}`);
    for (const c of undecided) {
      say(`   ${String(c.channel).padEnd(28)} ${int(c.orders)} orders, ${rupees(c.revenue)} stored over the last ${chans.body?.summaryDays ?? "?"} days and NOT counted`);
    }

    // The absent days, one by one.
    const lines = new Map(r.byDate.map((line) => [line.date, line]));
    say(`\n   The ${absentNotToday.length} absent day(s) against Shopify (counted = approved channel, not cancelled):`);
    say("   " + "date".padEnd(12) + "shopify counted".padStart(16) + "shopify revenue".padStart(17) + "stored".padStart(8) + "  verdict");
    const verdicts = { missing: [], none: [], excluded: [], contradiction: [] };
    for (const d of absentNotToday) {
      const line = lines.get(d);
      if (!line) {
        verdicts.none.push(d);
        say("   " + d.padEnd(12) + "0".padStart(16) + rupees(0).padStart(17) + "0".padStart(8) + "  genuinely no Shopify orders that day (none returned for this date)");
        continue;
      }
      let verdict;
      if (Number(line.storedOrders) > 0) { verdict = "CONTRADICTION — commerce_daily has Shopify rows but the rollup has no row; the view needs looking at"; verdicts.contradiction.push(d); }
      else if (Number(line.shopifyOrders) > 0) { verdict = "MISSING DATA — Shopify has orders, store has nothing"; verdicts.missing.push(d); }
      else { verdict = "Shopify has orders that day, none in a counted channel — see the channel table above"; verdicts.excluded.push(d); }
      say("   " + d.padEnd(12) + int(line.shopifyOrders).padStart(16) + rupees(line.shopifyRevenue).padStart(17) + int(line.storedOrders).padStart(8) + `  ${verdict}`);
    }
    say(`\n   => missing data: ${verdicts.missing.length}   genuinely empty: ${verdicts.none.length}   uncounted only: ${verdicts.excluded.length}   contradictions: ${verdicts.contradiction.length}`);

    // The whole last week, day by day, both sides.
    say(`\n6. The last 7 days (${start7} .. ${end}), Shopify beside the store, day by day`);
    say("   " + "date".padEnd(12) + "shopify counted".padStart(16) + "stored".padStart(8) + "rollup".padStart(8) + "sessions".padStart(9) + "  note");
    let weekShopify = 0, weekStored = 0, weekRollup = 0;
    for (const d of span(start7, end)) {
      const line = lines.get(d);
      const row = byDate.get(d);
      const sOrders = Number(line?.shopifyOrders ?? 0), stOrders = Number(line?.storedOrders ?? 0), rOrders = Number(row?.orders ?? 0);
      weekShopify += sOrders; weekStored += stOrders; weekRollup += rOrders;
      const note = !row ? (d === todayIst ? "no row yet (today)" : "NO ROW") : sOrders !== stOrders ? `short by ${sOrders - stOrders}` : "agree";
      say("   " + d.padEnd(12) + int(sOrders).padStart(16) + int(stOrders).padStart(8) + (row ? int(rOrders) : "—").padStart(8) + (row ? int(row.sessions) : "—").padStart(9) + `  ${note}`);
    }
    say(`   totals     Shopify counted ${weekShopify}   stored ${weekStored}   rollup ${weekRollup}`);
    say(`   ${weekShopify === weekStored ? "AGREE — the low weekly figure is what Shopify itself returns for these dates" : `DISAGREE by ${weekShopify - weekStored} orders — the store is short of orders Shopify has`}`);
    if (verifierView[7]) {
      say(`   (the verifier's 7-day slice, ${verifierView[7].from} .. ${verifierView[7].to}: ${int(verifierView[7].orders)} orders, ${rupees(verifierView[7].revenue)})`);
    }

    say(`\n7. Dates in the 30 days where Shopify and the store disagree: ${r.possibleDiscrepancies.length}`);
    for (const x of r.possibleDiscrepancies) say(`   ${x.date}  ${x.orderGap >= 0 ? "+" : ""}${x.orderGap} orders  ${rupees(x.revenueGap)}`);
    if (r.fallbackDates.length) say(`   dates served from Shiprocket rather than Shopify: ${r.fallbackDates.join(", ")}`);

    const sc = r.screens;
    say("\n8. Overview (ledger) against Order Geography for the same 30 days");
    say(`   ledger     ${sc.ledger.orders} orders, ${rupees(sc.ledger.revenue)}`);
    say(`   geography  ${sc.geography.orders} orders, ${rupees(sc.geography.revenue)}`);
    say(`   ${sc.disagreeing.length === 0 ? "AGREE on every date" : `${sc.disagreeing.length} date(s) disagree: ` +
      sc.disagreeing.map((x) => `${x.date} ${x.orderGap >= 0 ? "+" : ""}${x.orderGap}`).join(", ")}`);
  }

  // --------------------------------- 9. did anything move while we looked?
  const again = await readDaily();
  const byDateAfter = new Map(again.daily.map((row) => [row.date, row]));
  const absentAfter = calendar.filter((d) => !byDateAfter.has(d));
  const gained = absent.filter((d) => byDateAfter.has(d));
  const lost = absentAfter.filter((d) => !absent.includes(d));
  say("\n9. The rollup read again at the end");
  if (!gained.length && !lost.length) {
    say(`   unchanged: the same ${absent.length} day(s) are absent as at the start`);
  } else {
    if (gained.length) say(`   ${gained.length} day(s) gained a row during this run: ${gained.join(", ")} — the dashboard's own refresh ran meanwhile`);
    if (lost.length) say(`   ${lost.length} day(s) LOST their row during this run: ${lost.join(", ")}`);
  }
  if (reconciled === null) say("\n   The Shopify comparison did not run, so sections 5–8 are missing above.");
  say("\nDone. This script wrote nothing.\n");
}

main().catch((error) => { complain(`\nFailed: ${scrub(error?.message ?? error)}`); process.exit(1); });
