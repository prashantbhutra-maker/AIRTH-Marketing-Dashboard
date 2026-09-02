/**
 * Runs the test suite once per timezone.
 *
 * TZ=UTC is Vercel. TZ=Asia/Kolkata is a laptop in India. A date bug that only
 * appears in one of them is the exact failure this repo has already shipped
 * four times, so both must pass before anything is green.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

const zones = ["UTC", "Asia/Kolkata"];
const files = readdirSync(import.meta.dirname)
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => `${import.meta.dirname}/${name}`);

if (!files.length) {
  console.error("No test files found.");
  process.exit(1);
}

let failed = false;
for (const TZ of zones) {
  console.log(`\n──────── TZ=${TZ} ────────`);
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--experimental-strip-types",
      // Loads DATABASE_URL when it exists, so the tests that need a database
      // actually run rather than silently skipping. Absent on a fresh clone,
      // where those tests skip by design.
      "--env-file-if-exists=.env.local",
      "--import", `${import.meta.dirname}/register.mjs`,
      ...files,
    ],
    { stdio: "inherit", env: { ...process.env, TZ } },
  );
  if (result.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
