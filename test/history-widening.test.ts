/**
 * All Time must widen once, not eighty-seven times.
 *
 * The daily response reported one range, `availableRange`, built from the
 * first and last row of the window it had just fetched. The All Time preset
 * read it as the extent of history. So a 320-day fetch said history began 320
 * days ago, the widening asked for 327, that fetch said 327, and the screen
 * crawled seven days per round trip — measured in production at 55 requests
 * and still climbing after eleven seconds, with a Vercel invocation and a Neon
 * query each time.
 *
 * The loop is a feedback cycle between a route and an effect, so the test is a
 * model of that cycle rather than a rendered component: fetching N days
 * reveals min(N, extent) days of history, and the next request is derived from
 * whichever range the client believes in. Run it against the loaded window and
 * it crawls; run it against the stored extent and it settles.
 *
 * The source assertions beneath it are what tie the model to the real code.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const ZONE = process.env.TZ ?? "(unset)";

const client = readFileSync(new URL("../app/dashboard-client.tsx", import.meta.url), "utf8");
const route = readFileSync(new URL("../app/api/metrics/daily/route.ts", import.meta.url), "utf8");
const postgres = readFileSync(new URL("../lib/sources/postgres.ts", import.meta.url), "utf8");
const hook = readFileSync(new URL("../lib/dashboard/use-dashboard-data.ts", import.meta.url), "utf8");

/** As the hook computes it: days back to `date`, plus a margin. */
const INITIAL_DAYS = 120;
const MAX_DAYS = 3650;
const MARGIN = 7;

/**
 * The widening cycle, parameterised by which range the client trusts.
 *
 * `storedExtent` is how many days of history the database really holds.
 * Fetching `days` reveals min(days, storedExtent) of it — which is exactly why
 * believing the loaded window makes the answer chase the question.
 */
function widenUntilSettled(
  believes: "loaded-window" | "stored-extent" | "selected-range",
  storedExtent: number,
  startAt = INITIAL_DAYS,
  selectedRangeDays = 10_000,
) {
  let days = startAt;
  let requests = 0;
  const asked: number[] = [];

  for (let guard = 0; guard < 2_000; guard += 1) {
    requests += 1;
    asked.push(days);
    const loadedDays = Math.min(days, storedExtent);

    const earliestNeeded =
      believes === "loaded-window" ? loadedDays
      : believes === "stored-extent" ? storedExtent
      : Math.min(selectedRangeDays, storedExtent);

    const wanted = Math.min(MAX_DAYS, earliestNeeded + MARGIN);
    // setDays((current) => (wanted > current ? wanted : current))
    if (wanted <= days) return { requests, days, asked, settled: true };
    days = wanted;
  }
  return { requests, days, asked, settled: false };
}

test(`[${ZONE}] believing the loaded window makes All Time crawl`, () => {
  // The bug, reproduced. Two years of history, the initial 120-day window, and
  // a client that reads the extent off what it already has.
  const bug = widenUntilSettled("loaded-window", 815);
  assert.ok(
    bug.requests > 50,
    `the loop must be reproduced, got ${bug.requests} requests`,
  );
  // And it crawls by the margin, which is the signature seen in production:
  // days=320, 328, 336 ... each request revealing seven more days.
  const steps = bug.asked.slice(1).map((d, i) => d - bug.asked[i]);
  // Every step but the last advances by the margin alone — the last is
  // whatever remains once the extent is reached, which is how it finally
  // stops. Production showed 320, 328, 336 and so on; eight rather than seven
  // because the real calculation ceils a millisecond difference.
  assert.ok(
    steps.slice(0, -1).every((step) => step === MARGIN),
    `widenings should advance by the margin alone, got ${[...new Set(steps.slice(0, -1))].join(", ")}`,
  );
  assert.ok(
    steps.length > 50,
    `and there should be dozens of them, got ${steps.length}`,
  );
});

test(`[${ZONE}] believing the stored extent settles in one widening`, () => {
  const fixed = widenUntilSettled("stored-extent", 815);
  assert.ok(fixed.settled, "it must settle");
  assert.equal(
    fixed.requests, 2,
    `one request to discover the extent and one widened fetch, got ${fixed.requests}`,
  );
  assert.deepEqual(fixed.asked, [INITIAL_DAYS, 815 + MARGIN], "straight from 120 to the full extent");
});

test(`[${ZONE}] the fix holds as history grows`, () => {
  // Not a hardcoded 815: the extent is read, so a longer history is reached in
  // the same single step. AIRTH's data keeps growing and this must not need
  // revisiting.
  for (const extent of [30, 400, 815, 1_200, 3_000]) {
    const fixed = widenUntilSettled("stored-extent", extent);
    assert.ok(fixed.settled, `${extent} days must settle`);
    assert.ok(
      fixed.requests <= 2,
      `${extent} days should take at most two requests, took ${fixed.requests}`,
    );
  }
  // And beyond the clamp it stops at the clamp rather than looping on it.
  const huge = widenUntilSettled("stored-extent", 9_000);
  assert.ok(huge.settled, "an extent past MAX_DAYS must still settle");
  assert.equal(huge.days, MAX_DAYS, "clamped, not looping");
});

test(`[${ZONE}] a second All Time selection asks for nothing`, () => {
  // Already loaded: the widening is a no-op because setDays only ever grows.
  const again = widenUntilSettled("stored-extent", 815, 815 + MARGIN);
  assert.equal(again.requests, 1, "one check, no fetch");
  assert.equal(again.days, 815 + MARGIN, "and the window is unchanged");
});

test(`[${ZONE}] an unreadable extent falls back to something stable`, () => {
  // storedRange can be null — no database, an empty table, a failed read. The
  // fallback is the selected range's own start, which does not move as data
  // loads. A fallback derived from the loaded window would put the loop back
  // exactly when the extent could not be read.
  const safe = widenUntilSettled("selected-range", 815, INITIAL_DAYS, 400);
  assert.ok(safe.settled, "it must settle");
  assert.ok(safe.requests <= 2, `at most two requests, got ${safe.requests}`);

  // Empty history: nothing to widen to, and no retry.
  const empty = widenUntilSettled("stored-extent", 0);
  assert.ok(empty.settled, "an empty database must not loop");
  assert.ok(empty.requests <= 2, `got ${empty.requests}`);
});

test(`[${ZONE}] every preset settles, short and long`, () => {
  // Today through All Time. Each is a selected range in days; none may crawl.
  for (const [label, selected] of [
    ["Today", 1], ["Yesterday", 2], ["7D", 7], ["14D", 14],
    ["30D", 30], ["90D", 90], ["1Y", 365], ["custom 18 months", 548],
  ] as const) {
    const run = widenUntilSettled("selected-range", 815, INITIAL_DAYS, selected);
    assert.ok(run.settled, `${label} must settle`);
    assert.ok(run.requests <= 2, `${label} took ${run.requests} requests`);
    // A preset inside the initial window must not widen at all.
    if (selected + MARGIN <= INITIAL_DAYS) {
      assert.equal(run.requests, 1, `${label} is inside the initial window and must not widen`);
      assert.equal(run.days, INITIAL_DAYS, `${label} must not change the loaded window`);
    }
  }
});

// ------------------------------------------------- tying the model to the code

test(`[${ZONE}] All Time reads the stored extent, not the loaded window`, () => {
  assert.match(
    client, /payload\.storedRange\?\.from \|\| resolved\.requiredStart/,
    "the All Time preset must widen to the stored extent",
  );
  assert.ok(
    !/preset === "all"[\s\S]{0,400}payload\.availableRange/.test(client),
    "and must not read the loaded window to decide how far back to go",
  );
});

test(`[${ZONE}] the route reports both ranges, and the extent ignores days`, () => {
  assert.match(route, /storedRange: storedRange \?\? undefined/, "the route must report the stored extent");
  assert.match(route, /availableRange: daily\.value\.length/, "and still report the loaded window");

  // The extent must not take a day count, or it is the loaded window again
  // under a new name.
  const fn = postgres.slice(
    postgres.indexOf("export async function dailyExtent"),
    postgres.indexOf("export async function daily("),
  );
  assert.match(fn, /dailyExtent\(\): Promise/, "dailyExtent takes no arguments");
  assert.match(fn, /MIN\(date\)::text AS from_date, MAX\(date\)::text AS to_date/, "two aggregates");
  assert.ok(!/days/.test(fn), "and no day count anywhere in it");
  // Null, not a guess: a wrong extent here is what caused the loop.
  assert.match(fn, /return null;/, "an unreadable extent is null");
});

test(`[${ZONE}] the stale-response guard still covers the widening`, () => {
  // Widening and the realtime poll can both start a history request, so the
  // sequence token added for the poll is what stops a narrow response landing
  // after a wide one and shrinking every chart.
  assert.match(hook, /const seq = \+\+historySeq\.current;/, "the token is taken per request");
  assert.match(hook, /if \(!current\(\)\) return;\n\n      setPayload/, "and checked before writing");
});

// ------------------------------------------- the ceiling, and saying so

/** The route's clamp and its truncation bit, as app/api/metrics/daily computes them. */
function serve(requestedDays: number, storedExtentDays: number) {
  // The route's rule, as it now stands: the ceiling is what is stored, with
  // ABSOLUTE_MAX_DAYS only as a bound on a hand-typed `days`.
  const SANITY = Number(/const ABSOLUTE_MAX_DAYS = (\d+)/.exec(route)![1]);
  const MIN = 7;
  const ceiling = Math.min(SANITY, Math.max(MIN, storedExtentDays));
  const days = Math.min(ceiling, Math.max(MIN, requestedDays));
  const servedDays = Math.min(days, storedExtentDays);
  return {
    days,
    servedDays,
    ceiling,
    // storedDays > ceiling, which can only happen past the sanity bound
    historyTruncated: storedExtentDays > ceiling && storedExtentDays > servedDays,
    sanity: SANITY,
  };
}

test(`[${ZONE}] neither sanity bound is the thing that binds`, () => {
  // This used to assert the route served less than the client asked for: the
  // route capped at three years while the client asked for ten, so the route
  // was the binding limit. That is no longer the design — the binding limit is
  // the stored extent, and the two constants exist only to stop an absurd
  // hand-typed `days`. They must therefore agree, or All Time would be cut by
  // whichever is smaller.
  const clientMax = Number(/const MAX_DAYS = (\d+)/.exec(hook)![1]);
  const sanity = Number(/const ABSOLUTE_MAX_DAYS = (\d+)/.exec(route)![1]);
  assert.equal(clientMax, sanity, "the two sanity bounds must match");

  // And neither may bind at a realistic extent.
  const atRebuiltHistory = serve(10_000, 1_110);
  assert.equal(atRebuiltHistory.servedDays, 1_110, "the full rebuilt history is served");
  assert.equal(atRebuiltHistory.historyTruncated, false);
});

test(`[${ZONE}] the stored extent is served in full, at any size`, () => {
  // The old ceiling was 1,095 and stored history was 815, so nothing was cut
  // and the fault was latent. The rebuild takes history back to 2023-11-01,
  // which is already past 1,100 — the extent the old clamp would have cut.
  for (const extent of [829, 1_104, 1_500, 3_000]) {
    const served = serve(extent + MARGIN, extent);
    assert.equal(served.servedDays, extent, `${extent} days must be served whole`);
    assert.equal(served.historyTruncated, false, `${extent} days must not report truncation`);
  }
});

test(`[${ZONE}] past the sanity bound, truncation is still reported rather than implied`, () => {
  // Ten years of history. Decades away, but the flag must still be honest
  // rather than removed, and the widening must still settle.
  const absurd = serve(20_000, 4_000);
  assert.equal(absurd.servedDays, absurd.sanity, "only the sanity bound is served");
  assert.equal(absurd.historyTruncated, true, "and that is reported, not inferred");

  const settles = widenUntilSettled("stored-extent", 4_000);
  assert.ok(settles.settled, "a bounded extent must still settle");
  assert.ok(settles.requests <= 2, `got ${settles.requests} requests`);
});

test(`[${ZONE}] a clamped window stops claiming the figures will fill in`, () => {
  // The notice is the point. "Loading more history ... the figures will fill
  // in" is true while a wider request is in flight and a standing lie once the
  // ceiling is reached, because nothing further is coming.
  assert.match(
    client, /&& !payload\.historyTruncated,/,
    "wideningHistory must exclude the truncated case",
  );
  assert.match(
    client, /payload\.historyTruncated\n?\s*\/\* Named explicitly/,
    "and the truncated case gets its own notice",
  );
  assert.match(client, /The database holds \$\{payload\.storedDaysAvailable/, "naming the real extent");
  assert.match(client, /CSV exports cover the full range/, "and where the full data is still available");

  assert.match(route, /historyTruncated: Boolean\(/, "the route decides it, not the client");
  assert.match(route, /storedDays > ceiling/, "from the extent against the derived ceiling");
  assert.match(route, /storedRange\.from < daily\.value\[0\]\.date/, "and the rows actually served");
});

test(`[${ZONE}] the extent query does not take a day count and reads the same view`, () => {
  // Reading the three base tables directly would be faster and would fork the
  // view's date axis — add a fourth source and the extent silently narrows.
  // The view is one definition; the cost is measured from the `extent`
  // Server-Timing phase after deployment.
  const fn = postgres.slice(
    postgres.indexOf("export async function dailyExtent"),
    postgres.indexOf("export async function daily("),
  );
  assert.match(fn, /FROM daily_rollup/, "the extent comes from the same view the series does");
  assert.ok(!/commerce_daily|sessions_daily|platform_daily/.test(fn), "not from its base tables");
  assert.match(route, /timed\("extent"/, "and its cost is measured");
});

// ---------------------------------------------------------------------------
// All Time must cover all of time
//
// The ceiling was a flat 1,095 days, chosen when stored history was 815. It is
// 829 now, and the rebuild takes history back to November 2023 — already past
// 1,100. The clamp would then have bitten silently: the screen asks for the
// full extent, is handed three years, and shows "loading more history" forever
// for history that is never coming.
// ---------------------------------------------------------------------------

test(`[${ZONE}] the route has no fixed day ceiling`, () => {
  const route = readFileSync(new URL("../app/api/metrics/daily/route.ts", import.meta.url), "utf8");
  const code = route
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");

  assert.ok(!/const MAX_DAYS\s*=\s*1095/.test(code), "the 1,095-day limit must be gone");
  assert.ok(
    !/Math\.min\(\s*1095/.test(code) && !/\b1095\b/.test(code),
    "and no literal 1095 may remain in the clamp",
  );
});

test(`[${ZONE}] the ceiling comes from what is stored, not from a constant`, () => {
  const route = readFileSync(new URL("../app/api/metrics/daily/route.ts", import.meta.url), "utf8");
  // The extent must be read BEFORE the clamp, or the clamp cannot depend on it.
  const extentAt = route.indexOf("getDailyExtent()");
  const ceilingAt = route.indexOf("const ceiling =");
  const daysAt = route.indexOf("const days =");
  assert.ok(extentAt > 0 && ceilingAt > 0 && daysAt > 0, "all three must be present");
  assert.ok(extentAt < ceilingAt, "the stored extent must be read before the ceiling is derived");
  assert.ok(ceilingAt < daysAt, "and the ceiling must be derived before days is clamped");

  assert.match(route, /Math\.min\(ABSOLUTE_MAX_DAYS, Math\.max\(MIN_DAYS, storedDays/,
    "the ceiling must be the stored extent, bounded only for sanity");
});

test(`[${ZONE}] the sanity bound is far beyond any real history`, () => {
  const route = readFileSync(new URL("../app/api/metrics/daily/route.ts", import.meta.url), "utf8");
  const bound = Number(/const ABSOLUTE_MAX_DAYS = (\d+)/.exec(route)?.[1]);
  assert.ok(Number.isFinite(bound), "it must be readable");
  // Shopify's history begins 2023-11-01. The bound must not bind for years.
  const sinceHistoryBegan = Math.round(
    (Date.now() - Date.parse("2023-11-01T00:00:00Z")) / 86_400_000,
  );
  assert.ok(
    bound > sinceHistoryBegan * 3,
    `${bound} days is only ${(bound / sinceHistoryBegan).toFixed(1)}x the ${sinceHistoryBegan} ` +
    `days of history that already exist; it will bind too soon`,
  );

  // And the client must not clamp below the server, or All Time would be cut
  // on the way out instead of on the way back.
  const hook = readFileSync(new URL("../lib/dashboard/use-dashboard-data.ts", import.meta.url), "utf8");
  const clientMax = Number(/const MAX_DAYS = (\d+)/.exec(hook)?.[1]);
  assert.ok(clientMax >= bound, `client clamps at ${clientMax}, server at ${bound}`);
});

test(`[${ZONE}] truncation is only possible when the sanity bound binds`, () => {
  const route = readFileSync(new URL("../app/api/metrics/daily/route.ts", import.meta.url), "utf8");
  const flag = route.slice(route.indexOf("historyTruncated: Boolean("));
  // It must compare the stored extent against the derived ceiling, not against
  // a constant — otherwise it reports a clamp that no longer exists.
  assert.match(flag, /storedDays\s*&&\s*storedDays > ceiling/,
    "truncation must mean the stored history exceeds the ceiling");
  assert.ok(!/days >= MAX_DAYS/.test(flag), "the old condition must be gone");
});

test(`[${ZONE}] widening still asks once, not once per day of history`, () => {
  // The performance fix this must not undo. The hook asks for the stored
  // range's start in one go; it must never derive the next request from the
  // last response's earliest row, which is what produced 55 requests.
  const hook = readFileSync(new URL("../lib/dashboard/use-dashboard-data.ts", import.meta.url), "utf8");
  const widen = hook.slice(hook.indexOf("ensureHistoryFrom"), hook.indexOf("ensureHistoryFrom") + 900);
  assert.ok(!/Math\.min\(/.test(widen), "nothing in the widening path may narrow the window");

  const client = readFileSync(new URL("../app/dashboard-client.tsx", import.meta.url), "utf8");
  assert.match(
    client, /payload\.storedRange\?\.from/,
    "All Time must ask for the stored range's own start, in one request",
  );
});
