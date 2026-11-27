/**
 * One scheduled job that syncs everything.
 *
 * Vercel's Hobby plan allows two cron jobs. Rather than picking two of five
 * connectors and leaving the rest stale, this runs them all in sequence over a
 * short window — which fits comfortably inside the function limit and means a
 * scheduled run leaves nothing behind.
 *
 * Every connector is settled independently. One platform being down must not
 * stop the others from updating, and the response says exactly which failed so
 * the Data health screen can show it.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireCron } from "@/lib/api/guard";
import { recordSync, succeededWithin } from "@/lib/db/client";
import { syncCommerce } from "@/lib/sync/commerce";
import { syncAnalytics } from "@/lib/sync/analytics";
import { syncAds } from "@/lib/sync/ads";
import { syncAirQuality } from "@/lib/sync/air-quality";
import { syncZoneAirResponse } from "@/lib/sync/zone-air-response";
import { syncRealtime } from "@/lib/sync/analytics";
import { claimSync, releaseSync } from "@/lib/sync/coordination";
import { runRebuildSlice, MINIMUM_SLICE_MS } from "@/lib/sync/rebuild-worker";
import { activeJob } from "@/lib/sync/rebuild";
import { FRESHNESS_JOB } from "@/lib/sync/ensure-fresh";
import { shiftDays, today } from "@/lib/metrics/range";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Trailing window for analytics and ads. GA4 finishes processing within 48 hours. */
const DEFAULT_DAYS = 3;

/**
 * Trailing window for commerce, which restates for much longer than it is fetched.
 *
 * COD orders are confirmed by phone the day after they are placed and a share
 * of them are cancelled on that call; Shiprocket also flips orders to RTO well
 * after the fact. At three days a cancellation made on the fifth day was never
 * looked at again, so that day's revenue stayed as first recorded — permanently
 * overstated, and no error anywhere to show for it.
 *
 * Fourteen days measured at 18.5s against a 60s limit, so the room is there.
 */
const COMMERCE_DAYS = 14;

/**
 * What the rebuild may use, and what is held back for everything after it.
 *
 * The function is stopped at 60 seconds. The syncs above measure about 20, so
 * what is left is given to the rebuild minus a margin for the response — and
 * if that is under MINIMUM_SLICE_MS the rebuild gets nothing this firing
 * rather than a month it cannot finish.
 */
const CRON_LIMIT_MS = 60_000;
const CRON_MARGIN_MS = 6_000;

/**
 * What the run needs after the fetch phase, and the fetch budget that leaves.
 *
 * Measured before Diwali: the whole commerce step took 18.5s for 14 days, the
 * fetches being most of it, and every connector together "about 20s". So the
 * work after the fetches — Shopify's writes, Shiprocket's row, analytics, ads
 * and air quality in parallel, the zone response and realtime — measured under
 * ten seconds; 24s is more than twice that, and the rebuild slice only takes
 * what is left beyond its own 15s minimum. The budget is what the limit leaves
 * after the margin and this allowance: 60 − 6 − 24 = 30 seconds.
 *
 * Why a budget at all: a 14-day Shopify fetch measured 1.8s on 27 November
 * 2026, but Shiprocket walks its orders newest-first, a hundred a page, with a
 * pause between pages and thirty seconds per attempt, and nothing bounded the
 * walk. When Diwali volume arrived it stopped fitting, and from 13 November
 * every scheduled run was stopped inside the commerce step — before it could
 * record anything, so nothing after it ran, and every table's delivery age
 * stayed fresh on the dashboard's own page-view refresh. Each fetch now runs
 * under its own deadline: a slow one fails cleanly and alone, its rows are left
 * as they were, and the rest of the run goes ahead.
 */
const AFTER_FETCH_ALLOWANCE_MS = 24_000;
const COMMERCE_FETCH_BUDGET_MS = CRON_LIMIT_MS - CRON_MARGIN_MS - AFTER_FETCH_ALLOWANCE_MS;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  const began = Date.now();

  const requested = Number(request.nextUrl.searchParams.get("days") || DEFAULT_DAYS);
  const days = Math.min(30, Math.max(1, Number.isFinite(requested) ? requested : DEFAULT_DAYS));
  const endDate = today();
  const startDate = shiftDays(endDate, -(days - 1));

  // Claim so a scheduled run and a dashboard-triggered refresh cannot overlap.
  // Zero minutes: a cron firing is always allowed to proceed.
  await claimSync(FRESHNESS_JOB, 0);

  const outcome: Record<string, string> = {};
  const skipped = new Set<string>();
  const ran = new Set<string>();
  let anyFailed = false;

  /**
   * Never refetch what succeeded recently — which is what makes a second
   * firing a catch-up without needing to know that it is one.
   *
   * The nightly run can be skipped per connector: the shared-row lease is held
   * for the length of a commerce sync, and the geography self-repair starts one
   * from a page view. A collision there used to cost a full day of GA4,
   * because Hobby fires each cron entry once daily and nothing retried — the
   * data came back only when someone next opened the dashboard and the
   * pull-on-read path ran it.
   *
   * So vercel.json has a second entry on this same path, six hours later, and
   * this gate alone decides what each firing does. The first firing is always
   * 22 to 26 hours after the previous one, so every connector reads stale and
   * everything runs. The second is four to eight hours after the first, so
   * anything that succeeded is left alone and only what skipped or failed is
   * fetched.
   *
   * No flag and no query string. The first version of this read ?stale=1 from
   * the cron path, and query strings in a Vercel cron `path` are undocumented
   * — the reference shows plain paths and excludes query strings elsewhere. If
   * one were dropped, the catch-up would have run as a second full sync every
   * day, doubling the Shopify crawl silently. Driving it from state removes
   * the question: both entries are the same plain path, and the schedule that
   * fired is not something this route needs to know.
   */
  const FRESH_HOURS = 12;

  /** By hand, to force a refresh the gate would otherwise decline. Never used by cron. */
  const force = request.nextUrl.searchParams.get("force") === "1";

  // Recorded per connector, exactly as the individual cron routes do.
  //
  // Without this the one job that does nearly all the work was invisible: the
  // Data health screen read from sync_runs, this route never wrote to it, and
  // every connector it syncs appeared to have last succeeded whenever someone
  // last triggered it by hand. A sync you cannot see is one you cannot trust,
  // and it cost a diagnosis to notice.
  type StepResult = {
    rowsWritten?: number; officialFailed?: boolean; warnings?: string[]; skipped?: boolean;
    shiprocketError?: string | null; shiprocketOrders?: number;
  };
  const step = async (name: string, work: () => Promise<StepResult | unknown>): Promise<StepResult | undefined> => {
    if (!force && (await succeededWithin(name, FRESH_HOURS))) {
      outcome[name] = `fresh — succeeded within ${FRESH_HOURS}h`;
      return;
    }
    try {
      const settled = await recordSync(name, async () => {
        const result = (await work()) as StepResult | undefined;

        // Another writer held the lease. Nothing ran, so this is neither a
        // success to record nor a failure to back off from — it is reported
        // and the next scheduled run picks it up.
        if (result?.skipped) {
          skipped.add(name);
          // Passed on, so recordSync writes no run at all. Without it the Data
          // health screen would read a queued sync as a connector that
          // reported successfully.
          return { result, rowsWritten: 0, skipped: true };
        }

        // Raised after the writes, so Shopify's rows are kept and the run is
        // still marked failed. A sync whose source of truth did not answer has
        // not succeeded, however much other data it collected — recording it
        // as ok is how a three-week outage stayed invisible.
        if (result?.officialFailed) {
          throw new Error(result.warnings?.join("; ") || "the designated source of truth did not answer");
        }
        return { result, rowsWritten: Number(result?.rowsWritten) || 0 };
      });
      if (!skipped.has(name)) ran.add(name);
      outcome[name] = skipped.has(name) ? "skipped — another run holds the lease" : "ok";
      return settled;
    } catch (error) {
      anyFailed = true;
      outcome[name] = error instanceof Error ? error.message.slice(0, 200) : "failed";
      console.error(`[cron:all] ${name}:`, error);
    }
  };

  // Commerce first — ad attribution reads the orders it writes.
  const commerceStart = shiftDays(endDate, -(Math.max(days, COMMERCE_DAYS) - 1));
  const commerce = await step("commerce", () =>
    syncCommerce(commerceStart, endDate, { fetchBudgetMs: COMMERCE_FETCH_BUDGET_MS }));
  // Shiprocket's result under its own name. A commerce run that wrote Shopify's
  // rows and lost Shiprocket's was recorded as plain 'ok', which is how a
  // Shiprocket outage stays invisible; the official figures are unaffected, so
  // the run is still ok, and this row says the rest.
  if (commerce && !skipped.has("commerce")) {
    const reason = commerce.shiprocketError;
    if (reason) {
      await recordSync("shiprocket", async () => { throw new Error(reason); }).catch(() => undefined);
      outcome.shiprocket = `failed — ${reason.slice(0, 160)}`;
    } else {
      await recordSync("shiprocket", async () => ({ result: undefined, rowsWritten: Number(commerce.shiprocketOrders) || 0 }))
        .catch((error) => console.error("[cron:all] could not record shiprocket:", error));
      outcome.shiprocket = "ok";
    }
  }
  await Promise.all([
    step("analytics", () => syncAnalytics(startDate, endDate)),
    step("ads", () => syncAds(startDate, endDate)),
    // Reanalysis revises recent readings, so the same trailing window applies.
    step("air-quality", () => syncAirQuality(startDate, endDate)),
  ]);
  // After commerce and air quality, because it measures one against the other.
  // Run before them it would measure yesterday's data and store today's date
  // against it, which is worse than being a day behind: it would look current.
  // Recomputed whenever either of its inputs actually moved, rather than on
  // its own freshness: a firing that re-fetched commerce and then left this
  // alone would leave the zone coefficients measured against the data the
  // skipped run had.
  if (ran.has("commerce") || ran.has("air-quality")) {
    await step("zone-air-response", () => syncZoneAirResponse(endDate));
  } else {
    outcome["zone-air-response"] = "skipped — neither input moved";
  }

  await step("realtime", () => syncRealtime());

  // Commerce is the one that must work; the rest are enrichment. Recording
  // success on a partial run keeps the dashboard from re-syncing every visit
  // just because one optional platform is down.
  // Freshness is left untouched when commerce was skipped: marking it fresh
  // would be a lie, and marking it failed would back off a sync that is fine.
  if (!skipped.has("commerce")) {
    await releaseSync(FRESHNESS_JOB, outcome.commerce === "ok", outcome.commerce);
  }

  /*
   * The historical rebuild's guaranteed driver.
   *
   * The rebuild normally advances by continuation: each worker asks for the
   * next one after responding. That is a best effort — Next.js documents
   * `after()` as work scheduled after the response, not as a promise — so
   * something has to advance the job when the chain is broken, and this is it.
   * Twice a day is slow, and slow is the point: it is the floor, not the plan.
   *
   * Last, with whatever time is left, because the scheduled syncs are what
   * this job exists for. A rebuild is a one-time catch-up and must never cost
   * a day of fresh data.
   */
  let rebuild: Record<string, unknown> = { ran: false, why: "no rebuild job is active" };
  try {
    const job = await activeJob();
    if (job) {
      const budgetMs = CRON_LIMIT_MS - CRON_MARGIN_MS - (Date.now() - began);
      if (budgetMs < MINIMUM_SLICE_MS) {
        rebuild = {
          ran: false,
          why: `only ${Math.max(0, Math.round(budgetMs / 1000))}s left, which is too little to finish a month`,
          jobId: job.id,
        };
      } else {
        const slice = await runRebuildSlice({ budgetMs });
        rebuild = {
          ran: true,
          jobId: job.id,
          budgetMs,
          processed: slice.processed.map((m) => `${m.month}: ${m.status}`),
          remaining: slice.remaining,
          stopped: slice.stopped,
        };
      }
    }
  } catch (error) {
    // Never fatal. A broken rebuild must not make a scheduled sync report
    // failure — the syncs above are what the dashboard depends on daily.
    rebuild = { ran: false, error: error instanceof Error ? error.message.slice(0, 200) : "failed" };
    console.error("[cron:all] rebuild slice:", error);
  }

  return NextResponse.json({
    ok: !anyFailed,
    range: { startDate, endDate },
    outcome,
    rebuild,
    durationMs: Date.now() - began,
  });
}
