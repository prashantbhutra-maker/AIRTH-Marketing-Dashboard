/**
 * Backfills history one month at a time.
 *
 *   node --env-file=.env.local --experimental-strip-types \
 *        --import ./test/register.mjs scripts/backfill.mjs 2024-08 2026-04
 *
 * Month by month because a single two-year request times out upstream and, if
 * it fails, loses everything. Every write is an upsert on the natural key, so
 * this is safe to stop, re-run, and overlap with the scheduled syncs.
 *
 * Seasonality is the reason this matters: for an air-purifier brand a November
 * day and an August day are not the same kind of day, so a baseline built only
 * from summer makes the whole pollution season read as one continuous spike.
 */
const [, , from = "2024-08", to = "2026-04"] = process.argv;

const { syncCommerce } = await import("../lib/sync/commerce.ts");

const months = [];
for (let [y, m] = from.split("-").map(Number); `${y}-${String(m).padStart(2, "0")}` <= to; ) {
  months.push([y, m]);
  if (++m > 12) { m = 1; y++; }
}

const pad = (n) => String(n).padStart(2, "0");
let totalOrders = 0, failures = 0;

console.log(`Backfilling ${months.length} months: ${from} -> ${to}\n`);

for (const [y, m] of months) {
  const start = `${y}-${pad(m)}-01`;
  const end = `${y}-${pad(m)}-${new Date(Date.UTC(y, m, 0)).getUTCDate()}`;
  const label = `${y}-${pad(m)}`;
  const began = process.hrtime.bigint();
  try {
    const result = await syncCommerce(start, end);
    const seconds = Number(process.hrtime.bigint() - began) / 1e9;
    const orders = result.orders ?? result.rowsWritten ?? 0;
    totalOrders += Number(orders) || 0;
    console.log(`  ${label}  ${String(orders).padStart(5)} orders  ${seconds.toFixed(1)}s` +
      (result.warnings?.length ? `  ! ${result.warnings.slice(0, 2).join("; ").slice(0, 90)}` : ""));
  } catch (error) {
    failures++;
    console.log(`  ${label}  FAILED  ${String(error.message).slice(0, 100)}`);
  }
}

console.log(`\nDone. ${totalOrders} orders written, ${failures} month(s) failed.`);
if (failures) console.log("Re-run the same command; upserts make it safe to repeat.");
