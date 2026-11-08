/**
 * Times what the dashboard actually loads, per tab, per window.
 *
 * The question this exists to answer is "did restoring eleven more months of
 * history make the dashboard slower", and the only honest way to answer it is
 * to measure the same thing twice — once before the rebuild and once after.
 * Arguing from the query plans is not the same, and arguing from a cached tab
 * switch is worse: switching tabs re-reads nothing, because the client caches
 * each dataset per range.
 *
 * So this measures COLD. Every request carries a cache-buster, and the first
 * hit of each endpoint is reported separately from the median of the rest, so
 * a serverless cold start is visible rather than averaged away.
 *
 * ---------------------------------------------------------------------------
 * Strictly read-only
 *
 * GET, and nothing else — there is no code path here that can send another
 * method. It reads the dashboard's own metrics endpoints and writes only a
 * JSON file on this machine. It cannot touch Shopify, and it cannot write to
 * the database.
 *
 * ---------------------------------------------------------------------------
 * How to run it
 *
 *   1. Sign in to the dashboard in a browser, then copy the value of the
 *      `airth_dashboard_session` cookie.
 *
 *   2. Put it in .env.bench.local, which git ignores:
 *
 *        BENCHMARK_BASE_URL=https://your-dashboard-host
 *        BENCHMARK_COOKIE=<the cookie value>
 *
 *   3. npm run benchmark -- --label before
 *      ... run the rebuild ...
 *      npm run benchmark -- --label after
 *      npm run benchmark -- --compare before after
 *
 * The cookie is a credential and is never printed: every line of output goes
 * through a scrubber.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const OUT_DIR = join(root, "benchmarks");

// ===========================================================================
// Nothing here may leak the cookie
// ===========================================================================

const scrub = (text) =>
  String(text ?? "")
    .replace(/airth_dashboard_session=\S+/gi, "airth_dashboard_session=[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_+/=-]{20,}/g, "[redacted]");

const say = (...parts) => console.log(parts.map(scrub).join(" "));
const complain = (...parts) => console.error(parts.map(scrub).join(" "));

// ===========================================================================
// What a dashboard load actually asks for
// ===========================================================================

/**
 * The windows the presets use, and All Time.
 *
 * All Time is `null` and resolved from the stored extent the daily route
 * reports, rather than from a constant — which is how the route itself decides
 * it, and the only way this measures the window a reader actually gets.
 */
const WINDOWS = [
  { id: "7d", days: 7 },
  { id: "30d", days: 30 },
  { id: "90d", days: 90 },
  { id: "365d", days: 365 },
  { id: "all", days: null },
];

/**
 * One entry per screen, naming the requests that screen makes.
 *
 * Taken from LOADERS in lib/dashboard/use-section-data.ts and the history
 * fetch in use-dashboard-data.ts, so this measures the real set rather than a
 * guess at it. A screen that fetches nothing is listed with no requests, so
 * the list stays a readable map of the dashboard.
 */
const SCREENS = [
  { tab: "Overview / Sales", requests: [(w) => ({ name: "history", path: `/api/metrics/daily?days=${w.days}` })] },
  { tab: "Geography", requests: [(w) => ({ name: "geo", path: `/api/metrics/geo?${range(w)}` })] },
  {
    tab: "Order Geography",
    requests: [(w) => ({ name: "order-geography", path: `/api/metrics/order-geography?${range(w)}` })],
  },
  { tab: "Traffic", requests: [(w) => ({ name: "traffic", path: `/api/metrics/traffic?${range(w)}` })] },
  { tab: "Campaigns", requests: [(w) => ({ name: "campaigns", path: `/api/metrics/campaigns?${range(w)}` })] },
  {
    tab: "Checkout funnel",
    requests: [(w) => ({ name: "checkout-funnel", path: `/api/metrics/checkout-funnel?${range(w)}` })],
  },
  { tab: "Search terms", requests: [(w) => ({ name: "search-terms", path: `/api/metrics/search-terms?${range(w)}` })] },
  { tab: "Air quality", requests: [(w) => ({ name: "air-quality", path: `/api/metrics/air-quality?${range(w)}` })] },
  { tab: "Realtime", requests: [() => ({ name: "realtime", path: `/api/metrics/realtime` })], onceOnly: true },
];

const range = (w) => new URLSearchParams({ start: w.start, end: w.end }).toString();

// ===========================================================================
// Arguments
// ===========================================================================

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? null : args[at + 1] ?? "";
};
const compare = args.indexOf("--compare");
/*
 * Six: one cold, five warm.
 *
 * It was three, and three was not enough to say anything. The cold sample is
 * dropped, leaving two — and the "median" of two values is their mean, so a
 * single slow sample moved the reported figure by half its excess. That is
 * exactly what produced the one flagged result in the first comparison: Air
 * Quality 365d read 518ms because one warm sample came back near 700 while
 * the other was normal. The payload was byte-identical and the same route's
 * other four windows did not move.
 *
 * A benchmark that cannot tell a 200ms hiccup from a regression will cry wolf
 * during the pilot, when a real regression is the thing worth catching.
 */
const REPEATS = Number(flag("repeats") ?? 6) || 6;

/** How much slower a request may get before it is called a regression. */
const REGRESSION_RATIO = 1.25;
const REGRESSION_FLOOR_MS = 150;

// ===========================================================================
// --compare: two runs, side by side
// ===========================================================================

if (compare !== -1) {
  const [beforeLabel, afterLabel] = [args[compare + 1], args[compare + 2]];
  if (!beforeLabel || !afterLabel) {
    complain("Usage: npm run benchmark -- --compare <before-label> <after-label>");
    process.exit(1);
  }
  const load = (label) => {
    try {
      return JSON.parse(readFileSync(join(OUT_DIR, `${label}.json`), "utf8"));
    } catch {
      complain(`No benchmark called ${label}. Run it first.`);
      process.exit(1);
    }
  };
  const before = load(beforeLabel);
  const after = load(afterLabel);

  say(`\n${beforeLabel} (${before.takenAt}) -> ${afterLabel} (${after.takenAt})\n`);
  /*
   * Compared on the BEST sample, not the median.
   *
   * Nothing makes a request artificially fast, so a minimum that moves has
   * moved for a reason — while a median still carries whatever interference
   * landed in the sample. The first comparison flagged one request at +61%
   * whose payload was byte-identical and whose own other four windows had not
   * budged; it was one slow sample inside a two-sample mean.
   *
   * A regression now has to clear three bars: the best sample is slower by the
   * ratio AND by the floor, and the increase is larger than the run's own
   * measured spread. The third is what separates a real change from a busy
   * minute.
   */
  say(
    "  " + "tab".padEnd(19) + "window".padEnd(7) +
    "best was".padStart(10) + "best now".padStart(10) + "change".padStart(10) +
    "spread".padStart(9),
  );
  const regressions = [];
  for (const row of after.rows) {
    const was = before.rows.find((r) => r.tab === row.tab && r.window === row.window && r.name === row.name);
    if (!was || row.error || was.error) continue;
    // Fall back to the median for a run recorded before minMs existed.
    const wasMin = was.minMs ?? was.medianMs;
    const nowMin = row.minMs ?? row.medianMs;
    const delta = nowMin - wasMin;
    const ratio = wasMin > 0 ? nowMin / wasMin : 1;
    const noise = Math.max(row.spreadMs ?? 0, was.spreadMs ?? 0);
    const flagged = delta > REGRESSION_FLOOR_MS && ratio > REGRESSION_RATIO && delta > noise;
    if (flagged) regressions.push({ ...row, wasMs: wasMin, nowMs: nowMin, ratio, noise });
    say(
      "  " + row.tab.padEnd(19) + row.window.padEnd(7) +
      `${wasMin}ms`.padStart(10) + `${nowMin}ms`.padStart(10) +
      `${delta >= 0 ? "+" : ""}${delta}ms`.padStart(10) +
      `±${noise}ms`.padStart(9) + (flagged ? "  REGRESSION" : ""),
    );
  }
  /*
   * The figures, compared directly.
   *
   * This is the check that "official sales have not changed" deserves, rather
   * than inferring it from two payloads being the same size. It reads the
   * totals each run summed from the daily route, per window.
   */
  say("\n  Figures, per window (All Time is the one that must not move):");
  let moved = 0;
  for (const window of ["7d", "30d", "90d", "365d", "all"]) {
    const a = after.rows.find((r) => r.window === window && r.totals);
    const b = before.rows.find((r) => r.window === window && r.totals);
    if (!a || !b) continue;
    const same = a.totals.orders === b.totals.orders
      && Math.abs(a.totals.revenue - b.totals.revenue) < 0.01;
    if (!same) moved += 1;
    say(
      `    ${window.padEnd(6)}` +
      `${b.totals.orders} orders / ₹${b.totals.revenue.toLocaleString("en-IN")}` +
      `  ->  ${a.totals.orders} orders / ₹${a.totals.revenue.toLocaleString("en-IN")}` +
      (same ? "   unchanged" : "   CHANGED"),
    );
  }
  if (moved) {
    say(
      `    ${moved} window(s) changed. On a live store the recent windows move as orders ` +
      `arrive — what must not move is a window that ends before both runs.`,
    );
  }

  say("");
  if (regressions.length) {
    complain(`${regressions.length} request(s) got more than ${Math.round((REGRESSION_RATIO - 1) * 100)}% slower:`);
    for (const r of regressions) {
      complain(
        `  ${r.tab} ${r.window} ${r.name}: ${r.wasMs}ms -> ${r.nowMs}ms (${r.ratio.toFixed(2)}x), ` +
        `beyond the ±${r.noise}ms this run measured`,
      );
    }
    process.exit(1);
  }
  say("No regression beyond the threshold.\n");
  process.exit(0);
}

// ===========================================================================
// A measuring run
// ===========================================================================

const base = (process.env.BENCHMARK_BASE_URL ?? "").trim().replace(/\/$/, "");
const cookie = (process.env.BENCHMARK_COOKIE ?? "").trim();
const label = (flag("label") ?? "run").replace(/[^A-Za-z0-9._-]/g, "-");

if (!base || !cookie) {
  console.log([
    "",
    "BENCHMARK_BASE_URL and BENCHMARK_COOKIE are not both set, so nothing was measured.",
    "",
    "  1. Sign in to the dashboard, then copy the airth_dashboard_session cookie value.",
    "  2. Put both lines in .env.bench.local, which git ignores:",
    "",
    "       BENCHMARK_BASE_URL=https://<the dashboard host>",
    "       BENCHMARK_COOKIE=<the cookie value>",
    "",
    "  3. npm run benchmark -- --label before",
    "",
    "Every request is a GET against the dashboard's own metrics endpoints. Nothing is",
    "written anywhere but a JSON file in ./benchmarks.",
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
if (!/^https?:$/.test(origin.protocol)) {
  complain("BENCHMARK_BASE_URL must be http or https.");
  process.exit(1);
}

/**
 * One GET, timed, with the response read to completion.
 *
 * Reading the body matters: a measurement that stops at the headers times the
 * query and not the payload, and the payload is what a 1,100-day history
 * actually costs. The cache-buster keeps a CDN or the platform's own cache
 * from answering instead of the database.
 */
async function timed(path) {
  const url = new URL(path, origin);
  url.searchParams.set("_bench", String(Date.now()));
  const began = performance.now();
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Cookie: `airth_dashboard_session=${cookie}`, "Cache-Control": "no-cache" },
    });
  } catch (error) {
    return { ok: false, ms: Math.round(performance.now() - began), error: scrub(error?.message) };
  }
  const text = await response.text();
  const ms = Math.round(performance.now() - began);
  if (!response.ok) {
    return { ok: false, ms, status: response.status, error: `HTTP ${response.status}` };
  }
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON; size still counts */ }
  return {
    ok: true,
    ms,
    bytes: Buffer.byteLength(text),
    // The route's own breakdown, where it reports one. Far more useful than
    // wall time alone: it separates the query from the round trip.
    timings: body?.timings ?? null,
    // The daily route names these { from, to }. Reading { start, end } here
    // would fall through to today's date and measure All Time as one day —
    // a benchmark quietly measuring the wrong thing, which is worse than one
    // that fails.
    storedRange: body?.storedRange ?? null,
    availableRange: body?.availableRange ?? null,
    dayCount: Array.isArray(body?.daily) ? body.daily.length : null,
    /*
     * The figures, not just the timings.
     *
     * The first baseline recorded how long each request took and how large the
     * payload was, and nothing about the numbers inside it — so "revenue is
     * unchanged" could only be inferred from the payload being the same size.
     * Summing them here makes every run a financial baseline too, which is
     * what the pilot comparison actually needs.
     */
    totals: Array.isArray(body?.daily) ? body.daily.reduce((acc, day) => ({
      orders: acc.orders + (Number(day.orders) || 0),
      revenue: Math.round((acc.revenue + (Number(day.revenue) || 0)) * 100) / 100,
      sessions: acc.sessions + (Number(day.sessions) || 0),
      cancelled: acc.cancelled + (Number(day.cancelled) || 0),
      spend: Math.round((acc.spend + (Number(day.spend) || 0)) * 100) / 100,
    }), { orders: 0, revenue: 0, sessions: 0, cancelled: 0, spend: 0 }) : null,
  };
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

/**
 * The comparison statistic is the MINIMUM, and that is a deliberate choice.
 *
 * A median still carries whatever interference happened to land in the sample
 * — another request on the same Neon compute, a noisy neighbour, a garbage
 * collection. The minimum is the cleanest estimate of what the server can
 * actually do: nothing makes a request artificially FAST, so a minimum that
 * moves has moved for a reason. Median and max are recorded alongside it, so
 * the spread is visible rather than hidden behind one number.
 */
const fastest = (values) => Math.min(...values);

async function main() {
  say(`\nMeasuring ${origin.host} — label "${label}", ${REPEATS} repeat(s) per request\n`);

  // All Time's window comes from the store, the way the route decides it.
  const probe = await timed("/api/metrics/daily?days=3650");
  if (!probe.ok) {
    complain(`Could not read the stored extent: ${probe.error}. Is the cookie current?`);
    process.exit(1);
  }
  const stored = probe.storedRange ?? probe.availableRange ?? null;
  if (!stored?.from || !stored?.to) {
    complain("The daily route reported no stored extent, so All Time cannot be measured honestly.");
    process.exit(1);
  }
  // Days served, not days requested: the route bounds the window by what is
  // actually stored, and that bound is the All Time a reader gets.
  const allDays = Number(probe.dayCount) || 0;
  say(`  Stored history: ${stored.from} to ${stored.to} (${allDays} days served)\n`);

  const windows = WINDOWS.map((w) => {
    const days = w.days ?? allDays;
    const end = stored.to;
    const start = w.days === null
      ? stored.from
      : new Date(Date.parse(`${end}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    return { ...w, days, start, end };
  });
  for (const w of windows) {
    say(`  ${w.id.padEnd(6)} ${w.start} to ${w.end}  (${w.days} days)`);
  }
  say("");

  const rows = [];
  say(
    "  " + "tab".padEnd(20) + "window".padEnd(7) + "request".padEnd(17) +
    "cold".padStart(8) + "best".padStart(8) + "median".padStart(8) +
    "spread".padStart(8) + "size".padStart(9),
  );
  for (const screen of SCREENS) {
    for (const window of windows) {
      for (const build of screen.requests) {
        const { name, path } = build(window);
        const samples = [];
        let cold = null;
        let failure = null;
        let bytes = 0;
        let timings = null;
        let totals = null;
        for (let attempt = 0; attempt < REPEATS; attempt += 1) {
          const result = await timed(path);
          if (!result.ok) { failure = result.error; break; }
          if (cold === null) cold = result.ms;
          samples.push(result.ms);
          bytes = result.bytes;
          timings = result.timings ?? timings;
          totals = result.totals ?? totals;
        }
        // The cold sample is excluded from the warm statistics and reported
        // on its own, because a serverless cold start is a different question
        // from how fast the query is.
        const warm = samples.slice(samples.length > 1 ? 1 : 0);
        const medianMs = warm.length ? median(warm) : 0;
        const minMs = warm.length ? fastest(warm) : 0;
        const maxMs = warm.length ? Math.max(...warm) : 0;
        rows.push({
          tab: screen.tab, window: window.id, name, days: window.days,
          coldMs: cold ?? 0, minMs, medianMs, maxMs, samples: warm,
          spreadMs: maxMs - minMs, bytes, timings, totals, error: failure,
        });
        say(
          "  " + screen.tab.padEnd(20) + window.id.padEnd(7) + name.padEnd(17) +
          (failure ? "—".padStart(8) : `${cold}ms`.padStart(8)) +
          (failure ? "—".padStart(8) : `${minMs}ms`.padStart(8)) +
          (failure ? "—".padStart(8) : `${medianMs}ms`.padStart(8)) +
          (failure ? "—".padStart(8) : `±${maxMs - minMs}ms`.padStart(8)) +
          (failure ? ` ${failure}` : `${(bytes / 1024).toFixed(0)}KB`.padStart(9)),
        );
        if (screen.onceOnly) break;
      }
      if (screen.onceOnly) break;
    }
  }

  // The headline: the slowest window of each tab, against the target.
  const TARGET_MS = 4_000;
  const worst = rows.filter((r) => !r.error).sort((a, b) => b.minMs - a.minMs).slice(0, 5);
  say("\n  Slowest five:");
  for (const row of worst) {
    say(`    ${row.tab} ${row.window} ${row.name}: ${row.minMs}ms best, ${row.medianMs}ms median` +
      (row.minMs > TARGET_MS ? `  OVER the ${TARGET_MS / 1000}s target` : ""));
  }
  const over = rows.filter((r) => !r.error && r.minMs > TARGET_MS);
  say(over.length
    ? `\n  ${over.length} request(s) over the ${TARGET_MS / 1000}s target.`
    : `\n  Every request inside the ${TARGET_MS / 1000}s target.`);

  const allTime = rows.find((r) => r.window === "all" && r.totals);
  if (allTime?.totals) {
    const t = allTime.totals;
    say(`\n  All Time figures: ${t.orders.toLocaleString("en-IN")} orders, ` +
      `₹${t.revenue.toLocaleString("en-IN")}, ${t.sessions.toLocaleString("en-IN")} sessions, ` +
      `${t.cancelled.toLocaleString("en-IN")} cancelled, ₹${t.spend.toLocaleString("en-IN")} spend`);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `${label}.json`);
  writeFileSync(file, `${JSON.stringify({
    label,
    takenAt: new Date().toISOString(),
    host: origin.host,
    storedRange: stored,
    storedDays: allDays,
    repeats: REPEATS,
    rows,
  }, null, 2)}\n`);
  say(`\n  Written to benchmarks/${label}.json\n`);
}

main().catch((error) => {
  complain(`\nThe benchmark failed: ${scrub(error?.message ?? error)}`);
  process.exit(1);
});
