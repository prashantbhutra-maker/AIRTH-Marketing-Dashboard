/** Scheduled sync: the news crawler. */

import { NextRequest, NextResponse } from "next/server";
import { requireCron, failure } from "@/lib/api/guard";
import { recordSync, requireSql } from "@/lib/db/client";
import { upsert } from "@/lib/db/upsert";
import { fetchNews } from "@/lib/connectors/news";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET(request: NextRequest) {
  const denied = requireCron(request);
  if (denied) return denied;

  try {
    const result = await recordSync("news", async () => {
      const sql = requireSql();
      const { records, failures } = await fetchNews();

      const rowsWritten = await upsert(sql, {
        table: "news_items",
        columns: ["url", "title", "source", "summary", "topic", "published_at"],
        conflict: ["url"],
        rows: records.map((record) => [
          record.url, record.title, record.source, record.summary, record.topic, record.publishedAt,
        ]),
      });

      // Context older than a quarter is no longer useful for reading a movement.
      await sql`DELETE FROM news_items WHERE published_at < now() - interval '90 days'`;

      return { result: { items: records.length, failures }, rowsWritten };
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return failure(error, 500);
  }
}
