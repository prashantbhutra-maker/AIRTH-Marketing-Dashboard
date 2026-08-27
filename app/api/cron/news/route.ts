/** Scheduled sync: the news crawler. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync, requireSql } from "@/lib/db/client";
import { upsert } from "@/lib/db/upsert";
import { fetchNews } from "@/lib/connectors/news";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  try {
    const result = await recordSync("news", async () => {
      const sql = requireSql();
      const { records, failures } = await fetchNews();

      // Keyed on the event, not the article URL. Two crawls of the same launch
      // pick different representative URLs, which is how the table ended up
      // holding fourteen rows for one Xiaomi announcement.
      const rowsWritten = await upsert(sql, {
        table: "news_items",
        columns: [
          "story_key", "url", "title", "source", "summary",
          "topic", "state", "relevance", "coverage", "published_at",
        ],
        conflict: ["story_key"],
        touchColumn: "fetched_at",
        rows: records.map((record) => [
          record.storyKey, record.url, record.title, record.source, record.summary,
          record.topic, record.state, record.relevance, record.coverage, record.publishedAt,
        ]),
      });

      // Retire rows written before story keys existed; they are the duplicates.
      await sql`DELETE FROM news_items WHERE story_key IS NULL`;

      // Context older than a quarter is no longer useful for reading a movement.
      await sql`DELETE FROM news_items WHERE published_at < now() - interval '90 days'`;

      const byTopic: Record<string, number> = {};
      for (const record of records) byTopic[record.topic] = (byTopic[record.topic] ?? 0) + 1;
      const placed = records.filter((record) => record.state).length;

      return {
        result: { items: records.length, placed, byTopic, failures },
        rowsWritten,
      };
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
