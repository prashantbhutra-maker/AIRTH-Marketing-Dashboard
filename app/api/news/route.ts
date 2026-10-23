/**
 * Market and category news, grouped by what it is about.
 *
 * Context for interpreting a spike or a slump — never presented as a cause.
 * The crawler stores headline, source, and link; it does not reproduce article
 * bodies.
 *
 * Opening this triggers a crawl when the stored news has aged past five hours.
 * Vercel's Hobby plan allows two cron jobs and only fires them once a day, so
 * a five-hourly schedule cannot come from Vercel; the refresh is pulled by the
 * read instead, time-boxed so nobody waits on seventeen feeds.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { getNews } from "@/lib/sources";
import { newsByTopic, newsCounts, newsFreshness, newestStoryAt } from "@/lib/sources/postgres";
import { ensureNewsFresh } from "@/lib/sync/ensure-news";
import { syncNews } from "@/lib/sync/news";

export const dynamic = "force-dynamic";
/** The crawl can outlive a read; the read does not wait for it either way. */
export const maxDuration = 60;

/**
 * Topics offered as sections, in the order the screen shows them.
 *
 * Brand and retail are classified and stored, and appear under All — they
 * simply do not get a tab. A tab that reads "AIRTH 0" most weeks is a
 * standing invitation to check something that is almost never there, and an
 * empty section looks like a broken filter rather than a quiet week.
 */
const TOPICS = ["air-quality", "competitor", "policy", "health"];

export async function GET(request: NextRequest) {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const params = request.nextUrl.searchParams;
    const requested = Number(params.get("limit") || 20);
    const limit = Math.min(120, Math.max(1, Number.isFinite(requested) ? requested : 20));
    const days = Math.min(365, Math.max(1, Number(params.get("days") || 30)));
    const asked = params.get("topic") ?? "";
    const sort = params.get("sort") === "newest" ? "newest" : "relevance";

    // Never blocks for long, and never throws: stale news is still news, and a
    // failed crawl must not empty a screen that has plenty to show.
    await ensureNewsFresh(() => syncNews()).catch(() => false);

    // No topic parameter at all keeps the original balanced behaviour — three
    // stories per topic — because the Insights panel calls this route that way
    // and a busy competitor week would otherwise bury the AQI news it exists
    // to sit beside. The News screen asks for "all" explicitly when it wants
    // the full unbalanced list.
    const balanced = asked === "";
    const topic = TOPICS.includes(asked) ? asked : "";

    const [items, counts, lastFetched, newestStory] = await Promise.all([
      balanced ? getNews(limit) : newsByTopic(topic, limit, days, sort),
      newsCounts(days).catch(() => ({})),
      newsFreshness().catch(() => null),
      newestStoryAt().catch(() => null),
    ]);

    return NextResponse.json(
      {
        ok: true,
        topic,
        topics: TOPICS,
        counts,
        sort,
        lastFetched,
        // When the crawl last ran is not the same question as how recent the
        // news is, and only the second one tells you the crawler is working.
        newestStory,
        days,
        items,
        available: items.length > 0,
      },
      // Short, because this is the screen people refresh when something is
      // happening outside.
      { headers: { "Cache-Control": "private, max-age=120, stale-while-revalidate=600" } },
    );
  } catch (error) {
    return failure(error);
  }
}
