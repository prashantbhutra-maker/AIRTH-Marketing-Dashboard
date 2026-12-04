/**
 * The GA4 comparison reads and never writes: run against a real Postgres, with
 * every reporting and bookkeeping table compared byte for byte afterwards.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as bridge from "./helpers/neon-bridge";
import * as p from "./helpers/providers";

p.testEnvironment();
import { ga4Check } from "@/lib/insights/ga4-check";

test("GA4 check: GA4 and stored figures side by side, the repair's own verdict, and not one byte written", async (t) => {
  let db: { exec(s: string): Promise<unknown>; query(q: string): Promise<{ rows: Array<Record<string, unknown>> }> };
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    db = (await new PGlite()) as never;
  } catch { t.skip("PGlite unavailable"); return; }
  for (const statement of await bridge.schemaStatements()) await db.exec(statement);
  bridge.install(bridge.pgliteBackend(db as never));
  bridge.resetProviders();
  await db.exec(`
    INSERT INTO sessions_daily (date, sessions) VALUES ('2026-11-13', 561);
    INSERT INTO geo_daily (date, state, city, channel, sessions) VALUES ('2026-11-13','Delhi','New Delhi','',582);
    INSERT INTO geo_daily (date, state, city, channel, orders, revenue) VALUES ('2026-11-13','Delhi','New Delhi','fastrr checkout',5,9000);
    INSERT INTO traffic_daily (date, source, medium, campaign, landing_page, channel, sessions) VALUES ('2026-11-13','facebook','paid','x','/','',562);`);
  const tables = (await db.query(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => String(r.t));
  const everything = async () => {
    const out: string[] = [];
    for (const table of tables) out.push(table + JSON.stringify((await db.query(`SELECT to_jsonb(x)::text AS r FROM ${table} x ORDER BY 1`)).rows));
    return out.join("\n");
  };
  const before = await everything();

  let behaviour: p.Ga4Behaviour = {};
  p.ga4(() => [{ date: "2026-11-13", sessions: 6380, places: [["Delhi", "New Delhi", 4000], ["Maharashtra", "Mumbai", 2380]] }, { date: "2026-11-14", sessions: 6200 }], () => behaviour);

  const good = await ga4Check("2026-11-13", "2026-11-14");
  assert.deepEqual(good.problems, []);
  assert.deepEqual(good.days.map((d) => [d.date, d.ga4.sessions, d.ga4.geography, d.ga4.geographyRows, d.ga4.traffic, d.stored.sessions, d.stored.geography, d.stored.traffic]), [
    ["2026-11-13", 6380, 6380, 2, 6380, 561, 582, 562],
    ["2026-11-14", 6200, 6200, 1, 6200, 0, 0, 0],
  ]);

  // Incomplete or mis-dated answers are reported, with the figures still shown.
  behaviour = { timeZone: "America/Los_Angeles", thresholded: true };
  const bad = await ga4Check("2026-11-13", "2026-11-15");
  assert.match(bad.problems.join("\n"), /America\/Los_Angeles/);
  assert.match(bad.problems.join("\n"), /thresholding/);
  assert.match(bad.problems.join("\n"), /2026-11-15: no daily sessions/);

  assert.equal(await everything(), before, "no table changed, bookkeeping included");
  assert.equal(bridge.batches.length, 0, "no transaction was sent");
});
