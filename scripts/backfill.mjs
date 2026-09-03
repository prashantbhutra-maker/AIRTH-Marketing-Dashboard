/**
 * Backfills history one month at a time.
 *
 *   node --env-file=.env.local --experimental-strip-types \
 *        --import ./test/register.mjs scripts/backfill.mjs commerce 2024-08 2026-04
 *
 * First argument is the connector: commerce, analytics, or ads.
 *
 * Month by month because a single two-year request times out upstream and, if
 * it fails, loses everything. Every write is an upsert on the natural key, so
 * this is safe to stop, re-run, and overlap with the scheduled syncs.
 *
 * Seasonality is the reason this matters: for an air-purifier brand a November
 * day and an August day are not the same kind of day, so a baseline built only
 * from summer makes the whole pollution season read as one continuous spike.
 * Commerce and analytics must cover the same span, or a spike inside the
 * backfilled period cannot be split into more visitors versus better
 * conversion — the first question worth asking about it.
 */
const [, , connector = "commerce", from = "2024-08", to = "2026-04"] = process.argv;

const SYNCS = {
  commerce: async () => (await import("../lib/sync/commerce.ts")).syncCommerce,
  analytics: async () => (await import("../lib/sync/analytics.ts")).syncAnalytics,
  ads: async () => (await import("../lib/sync/ads.ts")).syncAds,
  "air-quality": async () => (await import("../lib/sync/air-quality.ts")).syncAirQuality,
};

if (!SYNCS[connector]) {
  console.error(`Unknown connector "${connector}". Expected one of: ${Object.keys(SYNCS).join(", ")}`);
  process.exit(1);
}
const sync = await SYNCS[connector]();

const months = [];
for (let [y, m] = from.split("-").map(Number); `${y}-${String(m).padStart(2, "0")}` <= to; ) {
  months.push([y, m]);
  if (++m > 12) { m = 1; y++; }
}

const pad = (n) => String(n).padStart(2, "0");
let totalRows = 0, failures = 0;

console.log(`Backfilling ${connector}: ${months.length} months, ${from} -> ${to}\n`);

for (const [y, m] of months) {
  const start = `${y}-${pad(m)}-01`;
  const end = `${y}-${pad(m)}-${new Date(Date.UTC(y, m, 0)).getUTCDate()}`;
  const label = `${y}-${pad(m)}`;
  const began = process.hrtime.bigint();
  try {
    const result = await sync(start, end);
    const seconds = Number(process.hrtime.bigint() - began) / 1e9;
    const rows = result.rowsWritten ?? result.orders ?? 0;
    totalRows += Number(rows) || 0;
    console.log(`  ${label}  ${String(rows).padStart(6)} rows  ${seconds.toFixed(1)}s` +
      (result.warnings?.length ? `  ! ${result.warnings.slice(0, 2).join("; ").slice(0, 80)}` : ""));
  } catch (error) {
    failures++;
    console.log(`  ${label}  FAILED  ${String(error.message).slice(0, 100)}`);
  }
}

console.log(`\nDone. ${totalRows} rows written, ${failures} month(s) failed.`);
if (failures) console.log("Re-run the same command; upserts make it safe to repeat.");
