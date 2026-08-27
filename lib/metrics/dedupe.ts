/**
 * Collapsing the same story reported by many outlets.
 *
 * A single event — Xiaomi launching air purifiers in India — arrives as eight
 * separate items with eight different headlines and eight URLs. Deduplicating
 * by URL, as the crawler originally did, keeps all eight, and the feed becomes
 * one story repeated instead of eight things worth knowing.
 *
 * How many outlets covered a story is itself useful, so rather than discarding
 * the duplicates their count is kept: broad coverage means a bigger event.
 */

/** Words that carry no distinguishing signal in Indian retail and AQI coverage. */
const STOPWORDS = new Set([
  "with", "from", "that", "this", "have", "been", "will", "says", "said", "after",
  "into", "india", "indian", "new", "the", "and", "for", "are", "its", "their",
  "more", "than", "over", "amid", "here", "what", "when", "your", "you", "about",
  "report", "reports", "update", "updates", "news", "latest", "today",
]);

/**
 * Reduces a headline to its distinguishing words.
 *
 * Google News appends " - Publisher", which would otherwise make two reports of
 * one story look different purely because the outlets differ.
 */
function signature(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/ - [^-]{2,60}$/, "")
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 3 && !STOPWORDS.has(word)),
  );
}

/** Overlap between two token sets, 0 to 1. */
function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/**
 * Proper nouns and product terms — the words that identify *which* story this
 * is. Two headlines sharing these on the same day are the same event even when
 * the rest of the wording differs entirely.
 */
function entities(tokens: Set<string>): Set<string> {
  const KNOWN = [
    "xiaomi", "mijia", "dyson", "philips", "havells", "blueair", "coway", "honeywell",
    "atomberg", "eureka", "forbes", "daikin", "purifier", "purifiers", "grap",
    "stubble", "smog", "delhi", "mumbai", "bengaluru", "gurugram", "noida",
  ];
  return new Set([...tokens].filter((token) => KNOWN.includes(token)));
}

/**
 * A stable identifier for the underlying event, not the article.
 *
 * Deduplicating within one crawl is not enough: each crawl picked a different
 * representative URL for the same launch, and the database accumulated fourteen
 * rows describing one event. This key is computed the same way every time, so a
 * later crawl of the same story overwrites the earlier row instead of adding to
 * it.
 *
 * Entity-based when the headline names a brand or place, since wording drifts
 * between outlets while the subject does not. Falls back to the strongest
 * shared words otherwise. Both are scoped to a week, so genuinely separate
 * events about the same subject stay separate.
 */
export function storyKey(title: string, publishedAt: string | null): string {
  const tokens = signature(title);
  const ents = [...entities(tokens)].sort();
  const week = weekOf(publishedAt);

  if (ents.length >= 2) return `${ents.slice(0, 4).join("-")}|${week}`;

  const strongest = [...tokens].sort().slice(0, 5);
  return `${strongest.join("-") || "untitled"}|${week}`;
}

/** ISO-ish year and week number. Groups an event's coverage across a few days. */
function weekOf(publishedAt: string | null): string {
  if (!publishedAt) return "noweek";
  const date = new Date(publishedAt);
  if (Number.isNaN(date.getTime())) return "noweek";
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  const week = Math.floor((date.getTime() - start) / (7 * 86_400_000));
  return `${date.getUTCFullYear()}w${week}`;
}

export type Deduplicable = {
  title: string;
  publishedAt: string | null;
  relevance: number;
  source: string;
};

export type Deduped<T> = T & {
  /** How many outlets ran this story. 1 means a single report. */
  coverage: number;
};

/**
 * Groups near-identical stories and returns one representative each.
 *
 * Two items are the same story when their headlines overlap substantially, or
 * when they were published on the same day and name the same brand or product.
 * The second rule is what catches "Xiaomi Debuts Mijia" and "Xiaomi launches
 * Mijia Smart Air Purifier 6" — the same event, almost no shared wording.
 */
export function dedupeStories<T extends Deduplicable>(items: T[]): Deduped<T>[] {
  type Cluster = { tokens: Set<string>; entities: Set<string>; day: string; members: T[] };
  const clusters: Cluster[] = [];

  for (const item of items) {
    const tokens = signature(item.title);
    const ents = entities(tokens);
    const day = (item.publishedAt ?? "").slice(0, 10);

    const match = clusters.find((cluster) => {
      if (similarity(tokens, cluster.tokens) >= 0.4) return true;

      // Subject match within a few days. A product launch generates an
      // announcement, a launch story and a pricing story across several days —
      // one event as far as this dashboard is concerned. Three days is wide
      // enough to catch that and narrow enough not to merge separate events.
      if (day && cluster.day && ents.size >= 2) {
        const gap = Math.abs(Date.parse(day) - Date.parse(cluster.day)) / 86_400_000;
        if (gap <= 3) {
          let shared = 0;
          for (const entity of ents) if (cluster.entities.has(entity)) shared++;
          if (shared >= 2) return true;
        }
      }
      return false;
    });

    if (match) {
      match.members.push(item);
      // Widen the cluster so later variants still match.
      for (const token of tokens) match.tokens.add(token);
      for (const entity of ents) match.entities.add(entity);
    } else {
      clusters.push({ tokens, entities: ents, day, members: [item] });
    }
  }

  return clusters.map((cluster) => {
    // Keep the most relevant; break ties on the earliest report, which is
    // usually the original rather than an aggregator's rewrite.
    const best = [...cluster.members].sort(
      (a, b) =>
        b.relevance - a.relevance ||
        (a.publishedAt ?? "").localeCompare(b.publishedAt ?? ""),
    )[0];
    return { ...best, coverage: cluster.members.length };
  });
}
