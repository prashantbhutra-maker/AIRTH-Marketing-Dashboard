/**
 * The air-quality repair is all or nothing.
 *
 * Approved on 28 November 2026: fill 13–25 November for all 27 zones, 351
 * rows, or write nothing. The connector skips a zone whose request fails, which
 * is right for the daily run and wrong for a repair. These tests drive the real
 * connector against a stubbed provider and a real Postgres, and count rows in
 * the table — so "nothing was written" is measured, not inferred.
 */

import assert from "node:assert/strict";
import { before, beforeEach, afterEach, test } from "node:test";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { SqlClient } from "@/lib/db/client";
import { syncAirQuality, IncompleteAirQualityError, UnknownWriteOutcomeError, UnexpectedWriteStateError, completenessProblems } from "@/lib/sync/air-quality";
import { AIR_ZONES } from "@/lib/metrics/air-zones";
import { CONNECTORS } from "@/lib/sync/registry";

const ZONE = process.env.TZ ?? "(unset)";

type Instance = {
  exec(statement: string): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};
let db: Instance | null = null;
let unavailable = "";
const adapt = (d: Instance): SqlClient => {
  const tagged = async (strings: TemplateStringsArray, ...params: unknown[]) =>
    (await d.query(strings.reduce((a, p, i) => a + p + (i < params.length ? `$${i + 1}` : ""), ""), params)).rows;
  return Object.assign(tagged, { query: async (t: string, p?: unknown[]) => (await d.query(t, p ?? [])).rows }) as unknown as SqlClient;
};
before(async () => {
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const schema = (await readFile(new URL("../lib/db/schema.sql", import.meta.url), "utf8"))
      .split(/;\s*$/m).map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")));
    db = (await new PGlite()) as unknown as Instance;
    for (const statement of schema) await db.exec(statement);
  } catch (error) {
    unavailable = error instanceof Error ? error.message : String(error);
  }
});
const skip = (t: { skip(r: string): void }) => (unavailable ? (t.skip(`PGlite unavailable: ${unavailable}`), true) : false);

// ------------------------------------------------------------ the provider
// Hourly PM2.5 for whatever dates are asked, per zone. A behaviour can be set
// per zone (keyed by latitude) to fail in each of the ways a provider does.
type Behaviour = "ok" | "http500" | "timeout" | "errorBody" | { shortDate: string } | { nullDate: string } | { hours: number; date: string } | { oneNull: string };
let behaviours = new Map<number, Behaviour>();
let calls = 0;
let seenUrls: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  behaviours = new Map();
  calls = 0;
  seenUrls = [];
  globalThis.fetch = (async (input: string | URL) => {
    calls++;
    seenUrls.push(String(input));
    const url = new URL(String(input));
    assert.equal(url.host, "air-quality-api.open-meteo.com", "only the provider is called");
    const lat = Number(url.searchParams.get("latitude"));
    const b = behaviours.get(lat) ?? "ok";
    if (b === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
    if (b === "http500") return new Response("upstream error", { status: 500 });
    if (b === "errorBody") return Response.json({ error: true, reason: "Parameter latitude is out of range" });
    const time: string[] = []; const pm25: Array<number | null> = []; const pm10: Array<number | null> = [];
    for (let d = new Date(`${url.searchParams.get("start_date")}T00:00:00Z`); d <= new Date(`${url.searchParams.get("end_date")}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
      const day = d.toISOString().slice(0, 10);
      const hours = typeof b === "object" && "shortDate" in b && b.shortDate === day ? 10
        : typeof b === "object" && "hours" in b && b.date === day ? b.hours : 24;
      for (let h = 0; h < hours; h++) {
        time.push(`${day}T${String(h).padStart(2, "0")}:00`);
        const nullHere = (typeof b === "object" && "nullDate" in b && b.nullDate === day) ||
          (typeof b === "object" && "oneNull" in b && b.oneNull === day && h === 13);
        pm25.push(nullHere ? null : 40 + h);
        pm10.push(70 + h);
      }
    }
    return Response.json({ hourly: { time, pm2_5: pm25, pm10 } });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const DELHI = 28.61;
const PATNA = 25.59;
const count = async (from: string, to: string) =>
  Number((await db!.query(`SELECT count(*)::int AS n FROM air_quality_daily WHERE date BETWEEN $1 AND $2`, [from, to])).rows[0].n);
const neighbours = async () =>
  (await db!.query(`SELECT to_char(date,'YYYY-MM-DD') AS d, zone, pm25_mean::float AS m, synced_at::text AS s FROM air_quality_daily WHERE date IN ('2026-11-12','2026-11-26') ORDER BY 1, 2`)).rows;
const reset = async () => {
  await db!.exec(`DELETE FROM air_quality_daily`);
  // The two days either side of the repair, as production holds them.
  await db!.exec(`INSERT INTO air_quality_daily (date, zone, state, pm25_mean, pm25_peak, pm10_mean, category, synced_at)
    VALUES ('2026-11-12','Delhi','Delhi',165.2,254.3,190.1,'Very Poor','2026-11-12T01:59:00Z'),
           ('2026-11-26','Delhi','Delhi',119.8,161.1,150.0,'Poor','2026-11-28T01:58:42Z')`);
};
const strict = (start: string, end: string, extra: Record<string, unknown> = {}) =>
  syncAirQuality(start, end, { strict: true, expectEmpty: true, client: adapt(db!), today: "2026-11-28", ...extra });
const refusal = async (start: string, end: string) => {
  try { await strict(start, end); } catch (error) { return error; }
  return null;
};

// ===========================================================================

test(`[${ZONE}] the approved repair writes exactly 351 rows and touches nothing either side`, async (t) => {
  if (skip(t)) return;
  await reset();
  const before = await neighbours();
  const result = await strict("2026-11-13", "2026-11-25");
  assert.equal(result.rowsWritten, 351, "13 dates × 27 zones");
  assert.equal(result.zones, AIR_ZONES.length);
  assert.deepEqual(result.warnings, []);
  assert.equal(await count("2026-11-13", "2026-11-25"), 351);
  const perDate = (await db!.query(`SELECT count(*)::int AS n FROM air_quality_daily WHERE date BETWEEN '2026-11-13' AND '2026-11-25' GROUP BY date`)).rows;
  assert.ok(perDate.length === 13 && perDate.every((r) => r.n === 27), "27 zones on every date");
  assert.deepEqual(await neighbours(), before, "12 and 26 November are untouched, synced_at included");
  assert.equal(calls, AIR_ZONES.length, "one request per zone, as before");
});

for (const [label, b, expect] of [
  ["a zone's request fails", "http500", /request failed — Delhi: .*HTTP 500/],
  ["a zone's request times out", "timeout", /request failed — Delhi: \[air-quality\] Timed out after 30000ms/],
  ["the provider answers with an error body", "errorBody", /request failed — Delhi: Open-Meteo: Parameter latitude is out of range/],
  ["one date comes back with only 10 hourly values", { shortDate: "2026-11-19" }, /Delhi 2026-11-19: no day returned/],
  ["one date's PM2.5 values are all null", { nullDate: "2026-11-24" }, /Delhi 2026-11-24: no day returned/],
  ["one date has 23 hours — enough for the daily run's 18, not for a repair", { hours: 23, date: "2026-11-20" }, /Delhi 2026-11-20: only 23 of 24 hourly PM2.5 values/],
  ["one date has 24 hours but one value is null", { oneNull: "2026-11-21" }, /Delhi 2026-11-21: only 23 of 24 hourly PM2.5 values/],
] as const) {
  test(`[${ZONE}] when ${label}, the repair writes nothing and says why`, async (t) => {
    if (skip(t)) return;
    await reset();
    const before = await neighbours();
    behaviours.set(DELHI, b as Behaviour);
    const error = await refusal("2026-11-13", "2026-11-25");
    assert.ok(error instanceof IncompleteAirQualityError, `expected a refusal, got ${String(error)}`);
    assert.match(error.message, expect);
    assert.match(error.message, /nothing was written/);
    assert.equal(await count("2026-11-13", "2026-11-25"), 0, "zero rows in the target range — the other 26 zones are not written either");
    assert.deepEqual(await neighbours(), before, "and nothing outside it moved");
  });
}

test(`[${ZONE}] several failures are all named, zone by zone`, async (t) => {
  if (skip(t)) return;
  await reset();
  behaviours.set(DELHI, "http500");
  behaviours.set(PATNA, { shortDate: "2026-11-13" });
  const error = await refusal("2026-11-13", "2026-11-25");
  assert.ok(error instanceof IncompleteAirQualityError);
  assert.match(error.message, /Delhi/);
  assert.match(error.message, /Patna 2026-11-13/);
  assert.equal(error.problems.filter((p) => p.startsWith("Delhi ")).length, 0, "a failed zone is named once, not once per date");
  assert.equal(await count("2026-11-13", "2026-11-25"), 0);
});

test(`[${ZONE}] a range reaching today is refused before any request`, async (t) => {
  if (skip(t)) return;
  await reset();
  const before = await neighbours();
  for (const end of ["2026-11-28", "2026-11-29"]) {
    const error = await refusal("2026-11-25", end);
    assert.ok(error instanceof IncompleteAirQualityError);
    assert.match(error.message, /forecasts/);
  }
  assert.deepEqual(seenUrls, [], "no provider request was made");
  // 26 November holds the seeded production row; nothing else may appear.
  assert.equal(await count("2026-11-25", "2026-11-25") + await count("2026-11-27", "2026-11-29"), 0);
  assert.deepEqual(await neighbours(), before, "and the existing 26 November row is unchanged");
});

test(`[${ZONE}] rows the provider should not have sent stop the repair`, () => {
  const row = (zone: string, date: string, pm25Mean: number | null = 50) =>
    ({ date, zone, state: "", pm25Mean, pm25Peak: pm25Mean, pm10Mean: 60, category: "Satisfactory", hours: 24 });
  const zones = [{ zone: "Delhi" }];
  assert.deepEqual(completenessProblems([row("Delhi", "2026-11-13")], [], "2026-11-13", "2026-11-13", zones), []);
  assert.match(completenessProblems([row("Delhi", "2026-11-13"), row("Delhi", "2026-11-14")], [], "2026-11-13", "2026-11-13", zones).join(";"), /outside the requested range/);
  assert.match(completenessProblems([row("Delhi", "2026-11-13"), row("Delhi", "2026-11-13")], [], "2026-11-13", "2026-11-13", zones).join(";"), /returned 2 times/);
  assert.match(completenessProblems([row("Delhi", "2026-11-13", -1)], [], "2026-11-13", "2026-11-13", zones).join(";"), /invalid PM2.5/);
  assert.match(completenessProblems([row("Delhi", "2026-11-13"), row("Atlantis", "2026-11-13")], [], "2026-11-13", "2026-11-13", zones).join(";"), /not a configured zone/);
});

test(`[${ZONE}] the daily run keeps its tolerance: one failed zone does not cost the other 26`, async (t) => {
  if (skip(t)) return;
  await reset();
  behaviours.set(DELHI, "http500");
  const result = await syncAirQuality("2026-11-26", "2026-11-28", { client: adapt(db!) });
  assert.equal(result.rowsWritten, 26 * 3);
  assert.match(result.warnings.join(";"), /Delhi/);
});

test(`[${ZONE}] only the manual backfill is strict; the scheduled run and rebuilds are unchanged`, () => {
  const registry = readFileSync(new URL("../lib/sync/registry.ts", import.meta.url), "utf8");
  assert.match(registry, /"air-quality": \(start: string, end: string\) => syncAirQuality\(start, end\),/,
    "the registry (rebuilds) calls the lenient sync with two arguments, as before");
  assert.equal(CONNECTORS["air-quality"].length, 2);
  const route = readFileSync(new URL("../app/api/admin/backfill/route.ts", import.meta.url), "utf8");
  assert.match(route, /connector === "air-quality"\s*\? \(s: string, e: string\) => syncAirQuality\(s, e, \{ strict: true, expectEmpty: body\.expectEmpty === true \}\)\s*: CONNECTORS\[connector\];/,
    "the backfill route is strict for air quality and passes every other connector through unchanged");
  const cron = readFileSync(new URL("../app/api/cron/all/route.ts", import.meta.url), "utf8");
  assert.match(cron, /step\("air-quality", \(\) => syncAirQuality\(startDate, endDate\)\)/, "the cron passes no options");
  const connector = readFileSync(new URL("../lib/connectors/air-quality.ts", import.meta.url), "utf8");
  assert.match(connector, /timeoutMs: 30_000,\s*attempts: 3,/, "request limits are as they were");
});

// ===========================================================================
// What a rebuild month does: unchanged, lenient, a missing zone still writes the rest.

test(`[${ZONE}] a rebuild month through the registry keeps the lenient behaviour`, async (t) => {
  if (skip(t)) return;
  await reset();
  behaviours.set(DELHI, { hours: 20, date: "2026-11-14" });
  // The registry entry is the scheduled run's sync; it reads the real database
  // client, so the behaviour is pinned through the same function with the
  // test's client, called exactly as the entry calls it.
  const result = await syncAirQuality("2026-11-13", "2026-11-14", { client: adapt(db!) });
  assert.equal(result.rowsWritten, 54, "a 20-hour day passes the daily run's 18-hour rule, as before");
});

// ===========================================================================
// The range must be empty, and a lost acknowledgement is not a failure.

test(`[${ZONE}] a range that already holds a row is refused before any request`, async (t) => {
  if (skip(t)) return;
  await reset();
  await db!.exec(`INSERT INTO air_quality_daily (date, zone, state, pm25_mean, pm25_peak) VALUES ('2026-11-20','Delhi','Delhi',1,1)`);
  const error = await refusal("2026-11-13", "2026-11-25");
  assert.ok(error instanceof IncompleteAirQualityError);
  assert.match(error.message, /already holds 1 row\(s\)/);
  assert.equal(calls, 0, "no provider request");
  assert.equal(await count("2026-11-13", "2026-11-25"), 1, "and the existing row is all that is there");
});

test(`[${ZONE}] a re-run after a committed repair is refused, not repeated`, async (t) => {
  if (skip(t)) return;
  await reset();
  await strict("2026-11-13", "2026-11-25");
  const stamp = (await db!.query(`SELECT max(synced_at)::text AS s FROM air_quality_daily WHERE date BETWEEN '2026-11-13' AND '2026-11-25'`)).rows[0].s;
  const error = await refusal("2026-11-13", "2026-11-25");
  assert.ok(error instanceof IncompleteAirQualityError);
  assert.match(error.message, /already holds 351 row\(s\)/);
  const after = (await db!.query(`SELECT max(synced_at)::text AS s FROM air_quality_daily WHERE date BETWEEN '2026-11-13' AND '2026-11-25'`)).rows[0].s;
  assert.equal(after, stamp, "the committed rows are not rewritten, so the rollback fingerprint still holds");
});

/** A client that runs the INSERT, then loses the reply — the ambiguous case. */
const losesReplyAfterCommit = (d: Instance): SqlClient => {
  const base = adapt(d);
  const query = async (text: string, params?: unknown[]) => {
    const rows = (await d.query(text, params ?? [])).rows;
    if (/^\s*INSERT INTO air_quality_daily/i.test(text)) throw new Error("fetch failed: connection reset");
    return rows;
  };
  return Object.assign((strings: TemplateStringsArray, ...params: unknown[]) => (base as unknown as (s: TemplateStringsArray, ...p: unknown[]) => Promise<unknown>)(strings, ...params), { query, transaction: undefined }) as unknown as SqlClient;
};
/** A client whose INSERT fails before reaching the database. */
const failsBeforeCommit = (d: Instance): SqlClient => {
  const base = adapt(d);
  const query = async (text: string, params?: unknown[]) => {
    if (/^\s*INSERT INTO air_quality_daily/i.test(text)) throw new Error("fetch failed: socket hang up");
    return (await d.query(text, params ?? [])).rows;
  };
  return Object.assign((strings: TemplateStringsArray, ...params: unknown[]) => (base as unknown as (s: TemplateStringsArray, ...p: unknown[]) => Promise<unknown>)(strings, ...params), { query }) as unknown as SqlClient;
};

test(`[${ZONE}] a lost reply after the write committed is UNKNOWN, not failure — and not retried`, async (t) => {
  if (skip(t)) return;
  await reset();
  const error = await syncAirQuality("2026-11-13", "2026-11-25", { strict: true, expectEmpty: true, client: losesReplyAfterCommit(db!), today: "2026-11-28" })
    .then(() => null, (e) => e);
  assert.ok(error instanceof UnknownWriteOutcomeError, `expected UNKNOWN, got ${String(error)}`);
  assert.match(error.message, /may have committed\. Do not retry\. Re-read the range/);
  assert.equal(await count("2026-11-13", "2026-11-25"), 351, "it did commit — which is exactly why 'zero rows' may not be assumed");
  assert.equal(calls, AIR_ZONES.length, "and nothing was fetched or sent twice");
});

test(`[${ZONE}] a write that failed before reaching the database is also UNKNOWN to the caller; the re-read shows zero`, async (t) => {
  if (skip(t)) return;
  await reset();
  const error = await syncAirQuality("2026-11-13", "2026-11-25", { strict: true, expectEmpty: true, client: failsBeforeCommit(db!), today: "2026-11-28" })
    .then(() => null, (e) => e);
  assert.ok(error instanceof UnknownWriteOutcomeError);
  assert.equal(await count("2026-11-13", "2026-11-25"), 0, "here the re-read finds nothing, so a retry may be considered");
});

test(`[${ZONE}] a write that reports success but leaves the wrong count stops for investigation`, async (t) => {
  if (skip(t)) return;
  await reset();
  // A client whose post-write count disagrees with what was written.
  const base = adapt(db!);
  let reads = 0;
  const lying = Object.assign(async (strings: TemplateStringsArray, ...params: unknown[]) => {
    const rows = await (base as unknown as (s: TemplateStringsArray, ...p: unknown[]) => Promise<Array<Record<string, unknown>>>)(strings, ...params);
    if (/SELECT count\(\*\)::int AS n FROM air_quality_daily/.test(strings.join("?")) && ++reads === 2) return [{ n: 350 }];
    return rows;
  }, { query: (base as unknown as { query: unknown }).query }) as unknown as SqlClient;
  const error = await syncAirQuality("2026-11-13", "2026-11-25", { strict: true, expectEmpty: true, client: lying, today: "2026-11-28" })
    .then(() => null, (e) => e);
  assert.ok(error instanceof UnexpectedWriteStateError);
  assert.match(error.message, /expected 351 rows in the range, found 350/);
});
