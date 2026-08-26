/**
 * News crawler — market context for the Insights screen.
 *
 * Reads public RSS/Atom feeds and stores headline, source, and link only. It
 * does not fetch or reproduce article bodies: the dashboard needs enough to
 * recognise "there was a festival announcement that week", not a copy of
 * someone else's writing.
 *
 * News is never presented as the cause of a revenue movement. The Insights
 * screen labels it context, and no recommendation is derived from it.
 */

import { request, settleWithConcurrency } from "@/lib/http/client";
import { readCredential } from "@/lib/config/credentials";

/** Indian retail, D2C, and consumer-demand coverage. Override with NEWS_FEEDS. */
const DEFAULT_FEEDS = [
  "https://economictimes.indiatimes.com/industry/services/retail/rssfeeds/13357556.cms",
  "https://retail.economictimes.indiatimes.com/rss/topstories",
  "https://www.business-standard.com/rss/companies-101.rss",
];

const MAX_ITEMS_PER_FEED = 15;

export type NewsRecord = {
  url: string;
  title: string;
  source: string;
  summary: string;
  topic: string;
  publishedAt: string | null;
};

function feeds(): string[] {
  const configured = readCredential("NEWS_FEEDS");
  if (!configured) return DEFAULT_FEEDS;
  return configured
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^https?:\/\//.test(value));
}

/** Decodes the five XML entities plus numeric references found in feed titles. */
function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripTags(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/** Extracts a tag's contents, unwrapping CDATA. */
function tag(block: string, name: string): string | null {
  const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(block);
  if (!match) return null;
  const raw = match[1].trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  return (cdata ? cdata[1] : raw).trim();
}

/**
 * Parses RSS and Atom with regex rather than an XML library.
 *
 * Deliberate: the shapes needed are shallow and fixed, feeds are frequently
 * malformed in ways a strict parser rejects outright, and this avoids a
 * dependency for one scheduled job. It extracts what it recognises and skips
 * anything it does not.
 */
function parseFeed(xml: string, feedUrl: string): NewsRecord[] {
  const sourceName =
    tag(xml, "title") ?? (() => {
      try {
        return new URL(feedUrl).hostname.replace(/^www\./, "");
      } catch {
        return feedUrl;
      }
    })();

  const blocks = xml.match(/<(item|entry)[\s\S]*?<\/\1>/gi) ?? [];
  const records: NewsRecord[] = [];

  for (const block of blocks.slice(0, MAX_ITEMS_PER_FEED)) {
    const title = tag(block, "title");
    // Atom puts the link in an href attribute; RSS uses element text.
    const link =
      tag(block, "link") ||
      /<link[^>]*href=["']([^"']+)["']/i.exec(block)?.[1] ||
      tag(block, "guid");

    if (!title || !link || !/^https?:\/\//.test(link)) continue;

    const published = tag(block, "pubDate") ?? tag(block, "published") ?? tag(block, "updated");
    const parsed = published ? new Date(published) : null;

    records.push({
      url: link.trim(),
      title: stripTags(title).slice(0, 300),
      source: stripTags(sourceName).slice(0, 120),
      // A one-line excerpt only — enough to disambiguate a headline, not a copy.
      summary: stripTags(tag(block, "description") ?? tag(block, "summary") ?? "").slice(0, 280),
      topic: "retail",
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null,
    });
  }

  return records;
}

/**
 * Fetches every configured feed.
 *
 * Feeds fail independently and often — a dead feed should cost its own items,
 * not the whole crawl, so failures are settled rather than thrown.
 */
export async function fetchNews(): Promise<{ records: NewsRecord[]; failures: string[] }> {
  const urls = feeds();

  const settled = await settleWithConcurrency(urls, 3, async (url) => {
    const response = await request({
      platform: "news",
      url,
      timeoutMs: 15_000,
      attempts: 2,
      headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
    });
    return parseFeed(await response.text(), url);
  });

  const records: NewsRecord[] = [];
  const failures: string[] = [];
  const seen = new Set<string>();

  settled.forEach((result, index) => {
    if (!result.ok) {
      failures.push(`${urls[index]}: ${result.error.message}`);
      return;
    }
    for (const record of result.value) {
      // The same story often appears across several feeds; URL is the natural key.
      if (seen.has(record.url)) continue;
      seen.add(record.url);
      records.push(record);
    }
  });

  records.sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  return { records, failures };
}

export function configured(): boolean {
  return feeds().length > 0;
}
