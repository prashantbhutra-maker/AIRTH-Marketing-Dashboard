/**
 * Keeps the news crawl current without a cron that can run every five hours.
 *
 * Vercel's Hobby plan allows two cron jobs and will only trigger them once a
 * day. Both are spoken for — /api/cron/all and /api/cron/news — so a
 * five-hourly schedule cannot come from Vercel at all. Rather than pretend
 * otherwise, freshness is pulled: opening the News screen checks how old the
 * crawl is and starts another when it has aged past the interval.
 *
 * That makes the guarantee honest but conditional — news refreshes when
 * somebody looks, plus once a day from the cron. For a true five-hourly crawl
 * independent of visitors, .github/workflows/refresh-news.yml calls
 * /api/cron/news on a schedule; this remains as the backstop when that is not
 * set up, and as the thing that makes a freshly-opened screen current.
 *
 * Coordination lives in the database for the same reason as ensureFresh: every
 * serverless instance has its own memory, so an in-process guard lets ten
 * instances crawl seventeen feeds simultaneously.
 */

import { getSql } from "@/lib/db/client";
import { claimSync, releaseSync, isFresh } from "./coordination";

export const NEWS_JOB = "news-refresh";

/** The interval asked for. Opening the screen after this triggers a crawl. */
const MAX_AGE_MINUTES = 5 * 60;

/** Floor between attempts, so a failing crawl is not retried on every visit. */
const MIN_INTERVAL_MINUTES = 30;

/**
 * How long a read waits before serving what is already stored.
 *
 * Shorter than the crawl takes on purpose. Seventeen feeds do not finish in a
 * second and the reader should not sit through them — yesterday's headlines
 * now beat today's headlines in twenty seconds, and the next visit gets the
 * fresh ones.
 */
const MAX_WAIT_MS = 1_500;

const store = globalThis as typeof globalThis & { __airthNewsInflight?: Promise<void> };

/**
 * Starts a crawl if the stored news has aged past the interval.
 *
 * Never throws and never blocks for long: stale news is still news, and a
 * failed crawl must not take down a screen that has plenty to show.
 */
export async function ensureNewsFresh(crawl: () => Promise<unknown>): Promise<boolean> {
  if (!getSql()) return false;

  if (store.__airthNewsInflight) {
    await Promise.race([store.__airthNewsInflight, new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
    return true;
  }

  if (await isFresh(NEWS_JOB, MAX_AGE_MINUTES)) return false;
  if (!(await claimSync(NEWS_JOB, MIN_INTERVAL_MINUTES))) return false;

  store.__airthNewsInflight = crawl()
    .then(() => releaseSync(NEWS_JOB, true))
    .catch(async (error) => {
      console.error("[news] refresh failed:", error);
      await releaseSync(NEWS_JOB, false, error);
    })
    .finally(() => {
      store.__airthNewsInflight = undefined;
    });

  await Promise.race([store.__airthNewsInflight, new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
  return true;
}
