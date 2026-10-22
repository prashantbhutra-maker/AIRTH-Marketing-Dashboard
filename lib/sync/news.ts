/**
 * The news crawl, as a function rather than a route handler.
 *
 * Extracted so the scheduled cron and the pull-based refresh run exactly the
 * same code. Two copies of a crawl that dedupes, retires and prunes would
 * diverge, and the one that drifted would be the one nobody watched.
 */

import { requireSql } from "@/lib/db/client";
import { upsert } from "@/lib/db/upsert";
import { fetchNews, isIndian, MIN_RELEVANCE } from "@/lib/connectors/news";

export type NewsSyncResult = {
  items: number;
  placed: number;
  byTopic: Record<string, number>;
  failures: string[];
  rowsWritten: number;
};

export async function syncNews(): Promise<NewsSyncResult> {
      const sql = requireSql();
  const { records, failures } = await fetchNews();

  // Keyed on the event, not the article URL. Two crawls of the same launch
  // pick different representative URLs, which is how the table ended up
  // holding fourteen rows for one Xiaomi announcement.
  // A story key must appear once per statement. Postgres refuses to let one
  // ON CONFLICT touch the same row twice, and two feeds carrying the same
  // event in one crawl is the normal case, not the exception.
  const unique = new Map<string, (typeof records)[number]>();
  for (const record of records) {
    const existing = unique.get(record.storyKey);
    unique.set(
      record.storyKey,
      existing ? { ...record, coverage: existing.coverage + record.coverage } : record,
    );
  }
  const deduped = [...unique.values()];

  // A feed re-titling an article gives the same url a new story key. Without
  // clearing the old row it would sit beside the new one and the screen
  // would carry the story twice — the duplication this keying set out to end.
  if (deduped.length) {
    await sql`
      DELETE FROM news_items
      WHERE url = ANY(${deduped.map((record) => record.url)})
        AND story_key <> ALL(${deduped.map((record) => record.storyKey)})`;
  }

  const rowsWritten = await upsert(sql, {
    table: "news_items",
    columns: [
      "story_key", "url", "title", "source", "summary",
      "topic", "state", "relevance", "coverage", "published_at",
    ],
    conflict: ["story_key"],
    touchColumn: "fetched_at",
    rows: deduped.map((record) => [
      record.storyKey, record.url, record.title, record.source, record.summary,
      record.topic, record.state, record.relevance, record.coverage, record.publishedAt,
    ]),
  });

  // Retire rows written before story keys existed; they are the duplicates.
  await sql`DELETE FROM news_items WHERE story_key IS NULL`;

  // Clear stories kept under an earlier, looser classifier. Half the table
  // was retail filler at relevance zero — a food-delivery expansion, a
  // drinks IPO — sitting above the air quality stories that matter. Cleaned
  // here rather than by hand so the fix travels with the deploy.
  await sql`DELETE FROM news_items WHERE relevance < ${MIN_RELEVANCE}`;

  // Retire stories about other markets, kept before the India gate existed.
  //
  // Evaluated in TypeScript rather than as a SQL regex so there is one
  // implementation of the rule: a second copy in SQL would drift from the one
  // the crawler applies, and the screen would disagree with the ingest.
  // The table is small — roughly 600 rows a year — so reading it back costs
  // nothing next to the seventeen feeds just fetched.
  const stored = await sql`SELECT url, title, summary, source FROM news_items`;
  const foreign = stored
    .filter((row) => !isIndian(String(row.title ?? ""), String(row.summary ?? ""), String(row.source ?? "")))
    .map((row) => String(row.url));
  if (foreign.length) {
    await sql`DELETE FROM news_items WHERE url = ANY(${foreign})`;
  }

  // Kept for years, not a quarter.
  //
  // Ninety days is right for "what was happening around this spike" and
  // exactly wrong for the question worth asking: does coverage actually
  // move sales? Answering that needs the same base-rate test used for air
  // quality — how often sales rose on days with coverage against days
  // without — and that needs enough of both to be worth quoting. At 90
  // days the table held 154 rows over 54 distinct days, and the prune
  // guaranteed it would never hold more.
  //
  // The cost of keeping it is nothing: roughly 600 rows a year.
  await sql`DELETE FROM news_items WHERE published_at < now() - interval '3 years'`;

  const byTopic: Record<string, number> = {};
  for (const record of records) byTopic[record.topic] = (byTopic[record.topic] ?? 0) + 1;
  const placed = records.filter((record) => record.state).length;

  return { items: records.length, placed, byTopic, failures, rowsWritten };
}
