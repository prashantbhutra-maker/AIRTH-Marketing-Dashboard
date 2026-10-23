"use client";

import { useEffect, useState } from "react";
import type { NewsItem } from "@/lib/dashboard/types";
import { Panel, Unavailable } from "../ui";

type Payload = {
  available: boolean;
  topic: string;
  topics: string[];
  counts: Record<string, number>;
  lastFetched: string | null;
  newestStory: string | null;
  items: NewsItem[];
};

const EMPTY: Payload = { available: false, topic: "", topics: [], counts: {}, lastFetched: null, newestStory: null, items: [] };

/** Stored topic keys are not what anyone would call these sections. */
const LABELS: Record<string, string> = {
  all: "All",
  "air-quality": "Air quality",
  competitor: "Competitors",
  policy: "Government",
  health: "Health",
  brand: "AIRTH",
  retail: "Category",
};

// Brand and retail stories still arrive and still show under All; they have
// no tab of their own because neither had enough in a week to be worth one.
const ORDER = ["all", "air-quality", "competitor", "policy", "health"];

const WINDOWS: Array<{ days: number; label: string }> = [
  { days: 2, label: "48 hours" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
];

function ago(iso: string | null): string {
  if (!iso) return "never";
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(minutes)) return "unknown";
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function published(iso: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    .format(new Date(iso));
}

export function News() {
  const [topic, setTopic] = useState("all");
  const [days, setDays] = useState(7);
  const [sort, setSort] = useState<"relevance" | "newest">("relevance");

  const requestKey = `${topic}|${days}|${sort}`;
  const [result, setResult] = useState<{ key: string; data: Payload }>({ key: "", data: EMPTY });
  const answered = result.key === requestKey;
  const data = answered ? result.data : EMPTY;
  const loading = !answered;

  useEffect(() => {
    let cancelled = false;
    const query = new URLSearchParams({ limit: "120", days: String(days), sort });
    // "all" is sent explicitly: an absent topic means the balanced three-per-
    // topic view the Insights panel uses, which is not what a tab called All
    // should show.
    query.set("topic", topic === "all" ? "all" : topic);
    fetch(`/api/news?${query}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => { if (!cancelled) setResult({ key: requestKey, data: body.ok ? body : EMPTY }); })
      .catch(() => { if (!cancelled) setResult({ key: requestKey, data: EMPTY }); });
    return () => { cancelled = true; };
  }, [topic, days, sort, requestKey]);

  const total = Object.values(data.counts).reduce((sum, value) => sum + value, 0);

  return <div className="page-stack">
    <Panel
      title="News"
      subtitle={`Crawled from 17 feeds · newest story ${ago(data.newestStory)} · last crawl ${ago(data.lastFetched)} · refreshes when this screen is opened and the crawl is over five hours old`}
    >
      <div className="geo-toolbar">
        {ORDER.map((key) => {
          const count = key === "all" ? total : (data.counts[key] ?? 0);
          return <button key={key} className={topic === key ? "active" : ""} onClick={() => setTopic(key)}>
            {LABELS[key]}{count > 0 && <small> {count}</small>}
          </button>;
        })}
      </div>
      {/* Relevance ranks what matters most, which is the right default and the
          wrong way to answer "is this current" — a story from this morning
          sits below yesterday's heavily covered one and the screen reads as a
          stale crawler. */}
      <div className="geo-toolbar">
        <span>Order by</span>
        <button className={sort === "relevance" ? "active" : ""} onClick={() => setSort("relevance")}>Most relevant</button>
        <button className={sort === "newest" ? "active" : ""} onClick={() => setSort("newest")}>Newest first</button>
      </div>
      <div className="geo-toolbar">
        <span>Published within</span>
        {WINDOWS.map((window) => <button
          key={window.days}
          className={days === window.days ? "active" : ""}
          onClick={() => setDays(window.days)}
        >{window.label}</button>)}
      </div>
    </Panel>

    {!data.available && !loading
      ? <Unavailable
          title={`No ${LABELS[topic] ?? ""} news in this window`}
          text="Nothing crawled matched this section inside the selected period. Widen the window, or try another section — the crawler keeps three years of history."
        />
      : topic === "air-quality"
        ? <ByRegion items={data.items} />
        : <Stories items={data.items} />}
  </div>;
}

/**
 * Air quality news split by state, national stories first.
 *
 * Grouped only for this section. A competitor launch or a court order is
 * national whatever dateline it carries, while "Delhi air turns severe" is
 * actionable precisely because of where it is — it tells you which zone's
 * customers are about to care.
 */
function ByRegion({ items }: { items: NewsItem[] }) {
  const national = items.filter((item) => !item.state);
  const byState = new Map<string, NewsItem[]>();
  for (const item of items) {
    if (!item.state) continue;
    const list = byState.get(item.state);
    if (list) list.push(item);
    else byState.set(item.state, [item]);
  }
  // Busiest region first: where the most is being written is where the most is
  // happening.
  const regions = [...byState.entries()].sort((a, b) => b[1].length - a[1].length);

  return <>
    {national.length > 0 && <Panel title="National" subtitle={`${national.length} ${national.length === 1 ? "story" : "stories"} with no single state`}>
      <Stories items={national} bare />
    </Panel>}
    {regions.map(([state, list]) => <Panel key={state} title={state} subtitle={`${list.length} ${list.length === 1 ? "story" : "stories"}`}>
      <Stories items={list} bare />
    </Panel>)}
  </>;
}

function Stories({ items, bare = false }: { items: NewsItem[]; bare?: boolean }) {
  const list = <div className="news-list">
    {items.map((item) => <a key={item.url} href={item.url} target="_blank" rel="noreferrer noopener">
      <time>{published(item.publishedAt)}</time>
      {item.title}
      <span>
        {item.coverage > 1 ? `${item.source} +${item.coverage - 1} more` : item.source}
        {item.state ? ` · ${item.state}` : ""}
      </span>
    </a>)}
  </div>;

  if (bare) return list;
  return <Panel title="Stories" subtitle={`${items.length} ${items.length === 1 ? "story" : "stories"}`}>
    {list}
    <p className="muted">
      Headlines and links only — article text is never stored. Ranked by relevance to an air
      purification business, then by how many outlets ran the story, then by recency.
    </p>
  </Panel>;
}
