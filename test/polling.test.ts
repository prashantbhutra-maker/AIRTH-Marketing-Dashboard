/**
 * T-15: the realtime poll, and the race underneath it.
 *
 * Two things here. The poll interval is paced against the server's snapshot
 * gate, which is a tuning question with a right answer that can be read off
 * two constants. The second is a correctness bug the polling review turned up:
 * history requests had no sequence token, so the one that resolved last won
 * rather than the one that was asked last.
 *
 * The hook itself is not rendered here — there is no React test renderer in
 * this project and adding one for two assertions would be its own kind of
 * cost. So the race is proven against the same pattern the hook now uses, and
 * the hook is checked by reading it. Stated plainly because it is a weaker
 * test than running the component would be.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const ZONE = process.env.TZ ?? "(unset)";

const hook = readFileSync(new URL("../lib/dashboard/use-dashboard-data.ts", import.meta.url), "utf8");

// ------------------------------------------------------- the poll interval

test(`[${ZONE}] the poll is paced against the server's snapshot gate`, () => {
  const route = readFileSync(new URL("../app/api/metrics/realtime/route.ts", import.meta.url), "utf8");
  const poll = Number(/const REALTIME_POLL_MS = ([\d_]+)/.exec(hook)?.[1].replace(/_/g, ""));
  const gate = Number(/const STALE_AFTER_MS = ([\d_]+)/.exec(route)?.[1].replace(/_/g, ""));
  assert.ok(Number.isFinite(poll) && Number.isFinite(gate), "both constants must be readable");

  // The server cannot answer with anything new inside the gate, so a poll much
  // shorter than it buys invocations and no freshness: 360 an hour per open
  // tab to deliver about 80 distinct answers. Half the gate keeps a refresh
  // from waiting a whole cycle without asking four times per answer.
  assert.ok(poll >= gate / 2, `polling every ${poll}ms against a ${gate}ms gate wastes requests`);
  assert.ok(poll <= gate, `polling every ${poll}ms would let a ${gate}ms-old snapshot go unnoticed`);
});

test(`[${ZONE}] the screen states the freshness the gate can actually deliver`, () => {
  const overview = readFileSync(new URL("../app/components/sections/overview.tsx", import.meta.url), "utf8");
  // "Auto-refreshes every 10 seconds" was true of the request and false of the
  // data, which is the kind of claim that costs a dashboard its credibility
  // the first time someone checks.
  assert.ok(
    !/refreshes every 10 seconds/i.test(overview),
    "the panel must not promise a cadence the snapshot gate cannot deliver",
  );
  assert.match(overview, /about every 45 seconds/, "it states the gate instead");
});

// ------------------------------------------------- hidden tabs and returning

test(`[${ZONE}] a hidden tab stops asking, and asks once on return`, () => {
  // Polling a backgrounded tab spends battery and invocations on numbers
  // nobody is reading; coming back to a tab that has been quiet for an hour
  // must not show an hour-old figure until the next tick.
  assert.match(
    hook, /if \(document\.visibilityState === "visible"\) void loadRealtime\(\);/,
    "the tick must check visibility",
  );
  assert.match(
    hook, /addEventListener\("visibilitychange"/,
    "and returning to the tab must refresh immediately",
  );
  assert.match(
    hook, /removeEventListener\("visibilitychange"/,
    "with the listener removed on unmount, or tab switches accumulate pollers",
  );
});

test(`[${ZONE}] a failed poll does not become a request storm`, () => {
  // The catch path records the error and returns. No retry, no backoff loop,
  // no second fetch — the next scheduled tick is the retry, which is what
  // keeps a broken upstream from being hammered by every open tab.
  const realtime = hook.slice(hook.indexOf("const loadRealtime"), hook.indexOf("const refresh"));
  const fetches = (realtime.match(/fetch\(/g) ?? []).length;
  assert.equal(fetches, 1, "one fetch per poll, whatever happens");
  assert.ok(
    !/setTimeout\(|setInterval\(/.test(realtime),
    "and no retry timer inside the handler",
  );
});

// --------------------------------------------- the stale-response race

test(`[${ZONE}] the history request carries a sequence token`, () => {
  assert.match(hook, /const historySeq = useRef\(0\)/, "a token must exist");
  assert.match(hook, /const seq = \+\+historySeq\.current;/, "taken at the start of each request");
  assert.match(
    hook, /if \(!current\(\)\) return;\n\n      setPayload/,
    "and checked before the response is written, not after",
  );
  // The failure and completion paths matter as much: a superseded request
  // reporting an error, or flipping historyLoaded, speaks for a request the
  // screen is no longer waiting for.
  assert.match(hook, /if \(!current\(\)\) return;\n      setStatus\("error"\)/, "guarded on failure too");
  assert.match(hook, /if \(current\(\)\) setHistoryLoaded\(true\)/, "and on completion");
});

test(`[${ZONE}] the last request asked for wins, not the last to arrive`, async () => {
  // The real scenario: the user picks All Time, which fetches 1,095 days and
  // measures 636ms, and the realtime poll notices a finished sync and fetches
  // 120 days, which measures 258ms. The narrow one lands second.
  //
  // This is the hook's pattern, run standalone. Without the token the final
  // state is whatever resolved last; with it, whatever was asked last.
  const run = (useToken: boolean) => {
    let seqCounter = 0;
    let state: number | null = null;
    const load = async (days: number, latencyMs: number) => {
      const seq = ++seqCounter;
      await new Promise((r) => setTimeout(r, latencyMs));
      if (useToken && seq !== seqCounter) return;
      state = days;
    };
    // Asked first and slow, then asked second and fast — so the second to be
    // asked resolves first, and the first to be asked resolves last.
    const wide = load(1095, 40);
    const narrow = load(120, 5);
    return Promise.all([wide, narrow]).then(() => state);
  };

  assert.equal(
    await run(false), 1095,
    "without a token the slow first request overwrites the fast second one",
  );
  assert.equal(
    await run(true), 120,
    "with a token the request asked for last is the one that lands",
  );
});

test(`[${ZONE}] history is only ever widened, so the token cannot strand a range`, () => {
  // The token means last-asked-wins. That is only safe because nothing
  // narrows: ensureHistoryFrom widens when a picked range predates what is
  // loaded, and refresh re-asks for whatever is currently loaded. If something
  // later narrows the window, this test should fail and the guard needs the
  // wider request to win rather than the later one.
  assert.match(hook, /Widens the loaded history if `date` predates it/, "widening is the documented contract");
  const widen = hook.slice(hook.indexOf("ensureHistoryFrom"), hook.indexOf("ensureHistoryFrom") + 900);
  assert.ok(
    !/Math\.min\(/.test(widen),
    "nothing in the widening path may reduce the loaded span",
  );
});
