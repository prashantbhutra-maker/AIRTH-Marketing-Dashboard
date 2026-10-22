/**
 * News crawler — demand signals, not just background reading.
 *
 * AIRTH sells air purification, so air quality is not ambient context here: it
 * is the demand driver. A severe-AQI week in Delhi and a spike in Delhi orders
 * are the same story, and the point of this crawler is to put the two beside
 * each other.
 *
 * Each item is classified two ways:
 *
 *   topic  — what kind of story it is (air quality, health, policy, retail)
 *   state  — where in India it applies, or national when it applies everywhere
 *
 * Only headline, source, link and a one-line excerpt are stored. Article bodies
 * are never fetched or reproduced.
 *
 * Nothing here is presented as causing a sales movement. It explains what was
 * happening in a market that week; the correlation is for a person to judge.
 */

import { request, settleWithConcurrency } from "@/lib/http/client";
import { readCredential } from "@/lib/config/credentials";
import { statesInText, type IndianState } from "@/lib/metrics/geography";
import { dedupeStories, storyKey } from "@/lib/metrics/dedupe";

/**
 * Feeds chosen for AIRTH's actual business: air quality, respiratory health,
 * policy, and the category. Override entirely with NEWS_FEEDS.
 *
 * A general India-retail feed used to sit at the end of this list and supplied
 * most of what the screen showed: Swiggy expanding on trains, a Pernod Ricard
 * IPO, the malls of 2047. None of it moves air purifier demand, and it crowded
 * out the stories that do. Retail context is not worth a feed of its own here.
 */
const DEFAULT_FEEDS = [
  // Air quality — the core demand driver for air purification
  "https://news.google.com/rss/search?q=air+quality+india+AQI&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=air+pollution+india+PM2.5&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=%22dust+storm%22+OR+%22dust+pollution%22+OR+haze+india&hl=en-IN&gl=IN&ceid=IN:en",
  // Weather that precedes air quality events, and the monsoon that suppresses them
  "https://news.google.com/rss/search?q=monsoon+alert+OR+%22heavy+rain%22+OR+%22weather+warning%22+india+IMD&hl=en-IN&gl=IN&ceid=IN:en",
  // Respiratory and infectious illness — protective demand
  "https://news.google.com/rss/search?q=respiratory+illness+OR+asthma+OR+bronchitis+india&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=%22infection+spread%22+OR+outbreak+OR+influenza+OR+%22viral+fever%22+india&hl=en-IN&gl=IN&ceid=IN:en",
  // Policy that changes behaviour and therefore demand
  "https://news.google.com/rss/search?q=GRAP+OR+%22stubble+burning%22+OR+%22pollution+curbs%22+delhi+NCR&hl=en-IN&gl=IN&ceid=IN:en",
  // Category and competitors
  "https://news.google.com/rss/search?q=%22air+purifier%22+OR+%22indoor+air+quality%22+india&hl=en-IN&gl=IN&ceid=IN:en",

  // The brand itself. Nothing was watching for this, so a review, a viral
  // complaint or a mention by a large publication would have passed unseen.
  "https://news.google.com/rss/search?q=%22AIRTH%22+AND+%28purifier+OR+%22air+quality%22+OR+%22air+purification%22%29&hl=en-IN&gl=IN&ceid=IN:en",

  // Competitors by name. One category query surfaced a single Xiaomi launch
  // and nothing else in a year — brand launches are reported under the brand,
  // not under the category.
  "https://news.google.com/rss/search?q=%28%22air+purifier%22+OR+%22air+purifiers%22%29+AND+%28Dyson+OR+Philips+OR+Havells+OR+Blueair+OR+Coway%29&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=%28%22air+purifier%22+OR+%22air+purifiers%22%29+AND+%28Honeywell+OR+Atomberg+OR+%22Eureka+Forbes%22+OR+Qubo+OR+Sharp%29&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=%28%22air+purifier%22+OR+%22air+purifiers%22%29+AND+%28Xiaomi+OR+Mijia+OR+Realme+OR+boAt+OR+Amazon+OR+Flipkart%29+india&hl=en-IN&gl=IN&ceid=IN:en",

  // The category as a business: who is entering, raising, discounting, and
  // what the market is said to be worth.
  "https://news.google.com/rss/search?q=%22air+purifier%22+AND+%28launch+OR+%22price+cut%22+OR+discount+OR+funding+OR+%22market+share%22+OR+sales%29+india&hl=en-IN&gl=IN&ceid=IN:en",

  // Government action, named by the bodies that actually take it. A single
  // "pollution policy" query returns commentary about policy; CAQM, CPCB and
  // the NGT return the directive itself, which is the thing that changes what
  // people do this week — a construction ban or a school closure moves
  // purifier demand in a way an op-ed does not.
  "https://news.google.com/rss/search?q=CAQM+OR+%22Commission+for+Air+Quality+Management%22+OR+CPCB+directive&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=%22pollution+control+board%22+AND+%28notice+OR+directive+OR+order+OR+ban+OR+penalty%29+india&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=%22National+Green+Tribunal%22+OR+%28%22Supreme+Court%22+AND+pollution%29+india&hl=en-IN&gl=IN&ceid=IN:en",
  "https://news.google.com/rss/search?q=%22clean+air%22+AND+%28scheme+OR+subsidy+OR+mission+OR+NCAP+OR+%22action+plan%22%29+india&hl=en-IN&gl=IN&ceid=IN:en",
];

const MAX_ITEMS_PER_FEED = 25;

export type NewsTopic = "brand" | "air-quality" | "health" | "policy" | "competitor" | "retail" | "other";

/**
 * Below this, a story is not about this business.
 *
 * Scoring zero and being stored anyway is what filled the screen: half the
 * table was topic "other" at relevance 0, and the genuinely useful stories sat
 * underneath it. A crawler that keeps everything it finds has not classified
 * anything — it has only sorted it.
 */
export const MIN_RELEVANCE = 10;

/**
 * Places that mean the story is not about this market.
 *
 * The feeds already ask Google for the India edition, which is not the same as
 * asking for Indian stories: a Singapore haze alert and an American magazine's
 * air purifier roundup both match "air quality" and both arrived.
 */
const FOREIGN = /\b(singapore|indonesia|malaysia|thailand|vietnam|philippines|cambodia|myanmar|burma|china|chinese|beijing|shanghai|hong kong|taiwan|japan|japanese|tokyo|korea|seoul|pakistan|bangladesh|nepal|sri lanka|afghanistan|iran|iraq|saudi|qatar|dubai|u\.?a\.?e\.?|emirates|united states|u\.?s\.?a\.?|america|american|canada|mexico|brazil|u\.?k\.?|britain|british|london|england|ireland|france|paris|germany|berlin|italy|spain|netherlands|poland|russia|moscow|ukraine|turkey|egypt|nigeria|kenya|south africa|australia|australian|sydney|melbourne|new zealand|europe|european|southeast asia|middle east)\b/i;

/**
 * Evidence the story is about India.
 *
 * Deliberately broader than the state list: a CAQM directive names no city, a
 * figure in crore names no state, and both are unmistakably Indian.
 */
const INDIAN_PLACE = /\b(india|indian|bharat|delhi|ncr|new delhi|mumbai|bombay|bengaluru|bangalore|chennai|kolkata|calcutta|hyderabad|pune|ahmedabad|surat|jaipur|lucknow|kanpur|nagpur|indore|bhopal|patna|chandigarh|ludhiana|amritsar|guwahati|bhubaneswar|kochi|coimbatore|visakhapatnam|vadodara|thane|noida|gurugram|gurgaon|ghaziabad|faridabad|punjab|haryana|rajasthan|gujarat|maharashtra|karnataka|kerala|telangana|odisha|assam|bihar|jharkhand|chhattisgarh|uttarakhand|himachal|goa|manipur|meghalaya|tripura|nagaland|mizoram|sikkim|arunachal|uttar pradesh|madhya pradesh|tamil nadu|andhra pradesh|west bengal|jammu|kashmir|puducherry)\b/i;

/** Indian institutions and units, which place a story with no city in it. */
const INDIAN_CONTEXT = /\b(caqm|cpcb|moefcc|ngt|national green tribunal|pollution control board|grap|graded response|stubble burning|parali|odd[- ]even|niti aayog|lok sabha|rajya sabha|crore|lakh|rupees?|₹|imd|india meteorological|swachh|ncap)\b/i;

/** Indian outlets, so domestic coverage that names no place is still kept. */
const INDIAN_SOURCE = /\b(ndtv|times of india|hindustan times|business standard|economic times|the hindu|indian express|news18|india today|mint|livemint|moneycontrol|firstpost|scroll|theprint|the print|deccan|telegraph india|zee|aaj tak|abp|republic|wion|dna india|outlook india|financial express|the week|frontline|awaz|tribune india|amar ujala|dainik|jagran)\b/i;

/**
 * Whether a story belongs to this market.
 *
 * Order matters. A foreign place named without any Indian one disqualifies the
 * story whatever outlet carried it — Firstpost reporting Indonesian wildfires
 * is Indian journalism about somewhere else, and an air purifier brand in
 * Delhi cannot act on it.
 *
 * With no geography at all the story is dropped unless an Indian outlet ran
 * it. An American magazine's "best air purifiers" roundup names no country and
 * is not about this market; a Mint piece that names none almost certainly is.
 */
export function isIndian(title: string, summary: string, source: string): boolean {
  const text = `${title} ${summary}`;
  const indian = INDIAN_PLACE.test(text) || INDIAN_CONTEXT.test(text);
  if (FOREIGN.test(text) && !indian) return false;
  if (indian) return true;
  return INDIAN_SOURCE.test(source);
}

export type NewsRecord = {
  url: string;
  title: string;
  source: string;
  summary: string;
  topic: NewsTopic;
  /** Null means national or unplaceable. */
  state: IndianState | null;
  /** 0–100. How much this should matter to an air purification brand. */
  relevance: number;
  publishedAt: string | null;
  /** How many outlets ran this story. Broad coverage means a bigger event. */
  coverage: number;
  /** Stable id for the underlying event, so re-crawls update rather than append. */
  storyKey: string;
};

function feeds(): string[] {
  const configured = readCredential("NEWS_FEEDS");
  if (!configured) return DEFAULT_FEEDS;
  return configured
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^https?:\/\//.test(value));
}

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

const stripTags = (value: string) =>
  decodeEntities(value.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

function tag(block: string, name: string): string | null {
  const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(block);
  if (!match) return null;
  const raw = match[1].trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  return (cdata ? cdata[1] : raw).trim();
}

/**
 * Topic and relevance, from keyword weight.
 *
 * Deliberately a lookup table rather than anything cleverer: it is auditable,
 * it cannot hallucinate a category, and when it gets something wrong the fix is
 * to edit one line here.
 */
const SIGNALS: Array<{ topic: NewsTopic; weight: number; terms: RegExp }> = [
  // The brand, weighted above everything else. A story about AIRTH is the one
  // piece of news nobody should have to go looking for, whether it is a review,
  // a listing, or a complaint being amplified.
  //
  // Bounded by word edges and paired with a category term, because "Airth" is
  // also a village in Scotland and a surname; unbounded it would fill the feed
  // with Scottish council notices.
  { topic: "brand", weight: 100, terms: /\bairth\b/i },

  // Direct demand drivers — the strongest signal for this business.
  // Plurals are matched explicitly: `\bair purifier\b` does not match
  // "air purifiers", which silently dropped competitor launch coverage.
  { topic: "air-quality", weight: 40, terms: /\b(aqi|air quality|pm\s?2\.?5|pm\s?10|smogs?|severe air|hazardous air|pollution|polluted|pollutants?)\b/i },
  { topic: "air-quality", weight: 35, terms: /\b(air[- ]purifiers?|air[- ]cleaners?|indoor air|hepa|air filtration|air filters?|clean air)\b/i },

  // Competitor and category moves. A rival launching or discounting in India
  // changes the market this week, not eventually. The brand list is explicit
  // rather than a generic "competitor" pattern: a named rival is a fact, and a
  // guess at one is noise nobody can audit.
  { topic: "competitor", weight: 45, terms: /\b(dyson|xiaomi|mi\b|mijia|philips|havells|blueair|coway|honeywell|sharp|daikin|eureka forbes|atomberg|qubo)\b/i },
  { topic: "competitor", weight: 20, terms: /\b(launch(es|ed)?|unveil(s|ed)?|debuts?|price cut|discount|new range)\b/i },

  // Policy that changes behaviour and therefore demand.
  { topic: "policy", weight: 30, terms: /\b(grap|graded response|stubble burning|parali|construction ban|odd[- ]even|pollution curbs?|emergency measures)\b/i },

  // The bodies that issue directives, and the words a directive is written in.
  // Weighted alongside GRAP because a CAQM order and a GRAP stage are the same
  // kind of event: an instruction that changes behaviour, not a discussion of
  // one. Matched on the issuing body rather than on "government", which
  // appears in every second Indian headline.
  // Weighted at 45, above the 40 carried by the word "pollution" itself. A
  // named body acting is a stronger classifier than the subject it acts on:
  // "National Green Tribunal seeks response on Yamuna pollution" is a
  // government story that happens to mention pollution, and at 32 it was
  // filed under air quality and lost in the largest section on the screen.
  { topic: "policy", weight: 45, terms: /\b(caqm|cpcb|moefcc|ngt|national green tribunal|pollution control board|central pollution control|supreme court|high court)\b/i },
  { topic: "policy", weight: 45, terms: /\b(ncap|national clean air|clean air programme|subsid(y|ies)|incentives?|tax (relief|cut)|gst (cut|relief))\b/i },

  // Ordinary Indian headline vocabulary, and worth little alone — guarded in
  // classify() so "RBI issues directive to banks" cannot reach this section.
  { topic: "policy", weight: 22, terms: /\b(directives?|advisor(y|ies)|notices?|guidelines?|mandates?|bans?|banned|curbs?|penalt(y|ies)|crackdown|shut(down|s)?|closure)\b/i },

  // Health pressure that drives protective purchases.
  { topic: "health", weight: 25, terms: /\b(respiratory|asthma|bronchitis|copd|lungs?|breathing difficult(y|ies)|viral infections?|influenza|h3n2|outbreaks?)\b/i },
  { topic: "health", weight: 15, terms: /\b(hospital admissions?|opd|health advisor(y|ies)|doctors? (warn|report))\b/i },

  // Weather that precedes air quality events.
  { topic: "air-quality", weight: 12, terms: /\b(winter smog|temperature inversion|wind speed|dust storms?|haze)\b/i },

  // General category context.
  { topic: "retail", weight: 8, terms: /\b(d2c|e-?commerce|consumer durables?|appliance sales|festive sales|quick commerce)\b/i },
];

export function classify(text: string): { topic: NewsTopic; relevance: number } {
  let relevance = 0;
  const hits = new Map<NewsTopic, number>();

  for (const signal of SIGNALS) {
    if (!signal.terms.test(text)) continue;
    relevance += signal.weight;
    hits.set(signal.topic, (hits.get(signal.topic) ?? 0) + signal.weight);
  }

  if (hits.size === 0) return { topic: "other", relevance: 0 };

  // A mention of AIRTH is reported whatever else the story is about. It is the
  // only topic where the subject alone decides.
  if (hits.has("brand")) {
    const categoryish = /\b(purifier|air quality|air purification|indoor air|pollution|hepa)\b/i;
    if (categoryish.test(text)) return { topic: "brand", relevance: 100 };
    // Without a category term it is probably the Scottish village.
    hits.delete("brand");
    relevance -= 100;
    if (hits.size === 0) return { topic: "other", relevance: 0 };
  }

  // A brand name alone is not category news — "Xiaomi launches a phone" should
  // not rank as competitor intelligence. Require an air-category term too.
  const categoryTerms = /\b(air[- ]purifiers?|air[- ]cleaners?|air filters?|indoor air|hepa|air quality|air filtration)\b/i;
  if (hits.has("competitor") && !categoryTerms.test(text)) {
    const weight = hits.get("competitor") ?? 0;
    hits.delete("competitor");
    relevance -= weight;
    if (hits.size === 0) return { topic: "other", relevance: 0 };
  }

  // Directive wording on its own is not air policy. "Issues directive",
  // "notice", "ban" and "crackdown" appear in every second Indian headline,
  // and a banking circular scoring 22 was enough to clear the relevance floor
  // and land in the Government section. The same shape as the competitor
  // guard above: the vocabulary is only meaningful inside the subject.
  const policyContext = /\b(caqm|cpcb|moefcc|ngt|green tribunal|pollution control board|grap|stubble|parali|air quality|aqi|pollution|polluted|smog|emissions?|clean air|odd[- ]even)\b/i;
  if (hits.has("policy") && !policyContext.test(text)) {
    const weight = hits.get("policy") ?? 0;
    hits.delete("policy");
    relevance -= weight;
    if (hits.size === 0) return { topic: "other", relevance: 0 };
  }

  // The topic contributing the most weight wins.
  const topic = [...hits.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { topic, relevance: Math.min(100, relevance) };
}

/**
 * Parses RSS and Atom with regex rather than an XML library.
 *
 * Deliberate: the shapes needed are shallow, feeds are frequently malformed in
 * ways a strict parser rejects outright, and this avoids a dependency for one
 * scheduled job. It takes what it recognises and skips the rest.
 */
function parseFeed(xml: string, feedUrl: string): NewsRecord[] {
  const feedTitle =
    tag(xml, "title") ??
    (() => {
      try {
        return new URL(feedUrl).hostname.replace(/^www\./, "");
      } catch {
        return feedUrl;
      }
    })();

  const blocks = xml.match(/<(item|entry)[\s\S]*?<\/\1>/gi) ?? [];
  const records: NewsRecord[] = [];

  for (const block of blocks.slice(0, MAX_ITEMS_PER_FEED)) {
    const rawTitle = tag(block, "title");
    const link =
      tag(block, "link") ||
      /<link[^>]*href=["']([^"']+)["']/i.exec(block)?.[1] ||
      tag(block, "guid");

    if (!rawTitle || !link || !/^https?:\/\//.test(link)) continue;

    const title = stripTags(rawTitle).slice(0, 300);
    const summary = stripTags(tag(block, "description") ?? tag(block, "summary") ?? "").slice(0, 280);
    const published = tag(block, "pubDate") ?? tag(block, "published") ?? tag(block, "updated");
    const parsed = published ? new Date(published) : null;

    // Google News appends " - Publisher" to titles; use it as the real source.
    const publisherMatch = / - ([^-]{2,60})$/.exec(title);
    const source = publisherMatch ? publisherMatch[1].trim() : stripTags(feedTitle).slice(0, 120);

    const haystack = `${title} ${summary}`;
    const { topic, relevance } = classify(haystack);
    const states = statesInText(haystack);

    records.push({
      url: link.trim(),
      title,
      source,
      summary,
      topic,
      coverage: 1,
      storyKey: storyKey(title, parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null),
      // One state only. A story naming several is national in effect.
      state: states.length === 1 ? states[0] : null,
      relevance,
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null,
    });
  }

  return records;
}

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
      // Anything the classifier could not connect to this business is dropped
      // rather than stored and sorted below the useful stories.
      if (record.relevance < MIN_RELEVANCE) continue;
      // Not this market. Dropped at ingest rather than filtered on read, so
      // the table holds only stories someone here could act on.
      if (!isIndian(record.title, record.summary, record.source)) continue;
      // The same story appears across feeds; the URL is the natural key.
      if (seen.has(record.url)) continue;
      seen.add(record.url);
      records.push(record);
    }
  });

  // Most relevant first, then most recent. A high-AQI story from yesterday
  // matters more than a generic retail piece from an hour ago.
  // Collapse the same event reported by many outlets. Deduplicating by URL
  // alone leaves one story repeated eight times where eight distinct stories
  // should be.
  const clustered = dedupeStories(records);

  // Then collapse again on the story key. Headline clustering can produce two
  // clusters that resolve to the same underlying event — and a batch carrying
  // the same key twice is rejected outright by the upsert.
  const byKey = new Map<string, (typeof clustered)[number]>();
  for (const record of clustered) {
    const existing = byKey.get(record.storyKey);
    if (!existing) {
      byKey.set(record.storyKey, record);
      continue;
    }
    // Keep the better-covered headline, but carry the combined outlet count.
    const winner = record.coverage > existing.coverage ? record : existing;
    byKey.set(record.storyKey, { ...winner, coverage: existing.coverage + record.coverage });
  }
  const unique = [...byKey.values()];

  unique.sort(
    (a, b) =>
      b.relevance - a.relevance ||
      b.coverage - a.coverage ||
      (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""),
  );

  return { records: unique, failures };
}

export function configured(): boolean {
  return feeds().length > 0;
}
