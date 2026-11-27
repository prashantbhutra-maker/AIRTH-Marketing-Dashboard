export type Channel = {
  spend: number;
  verifiedRevenue: number;
  verifiedOrders: number;
  roas?: number;
  cac?: number;
  clicks?: number;
  impressions?: number;
};

export type Day = {
  date: string;
  /** 'shopify' | 'shiprocket' | 'none' — which source the day's figures came from. */
  revenueSource?: string;
  revenue: number;
  orders: number;
  sessions: number;
  spend: number;
  /** Orders cancelled on this date. Revenue already excludes them. */
  cancelled?: number;
  /** What those cancellations were worth. Shiprocket only — Shopify zeroes it. */
  cancelledRevenue?: number;
  /** Orders returned or marked RTO. */
  returned?: number;
  returnedRevenue?: number;
  cvr?: number;
  aov?: number;
  google: Channel;
  meta: Channel;
};

export type Realtime = {
  generatedAt?: string;
  ga4?: {
    available?: boolean;
    windowMinutes?: number;
    summary?: { activeUsers?: number; views?: number; events?: number; keyEvents?: number };
    cities?: Array<{ country: string; city: string; activeUsers: number; views: number; events: number; keyEvents: number }>;
    devices?: Array<{ device: string; activeUsers: number; views: number; events: number; keyEvents: number }>;
    events?: Array<{ eventName: string; eventCount: number }>;
    pages?: Array<{ page: string; activeUsers: number; views: number; events: number; keyEvents: number }>;
    limitations?: { states?: string; channels?: string };
  };
  fastrr?: {
    available?: boolean;
    funnel?: { cartInitiated?: number; phoneReceived?: number; paymentInitiated?: number; orderPlaced?: number };
    checkoutConversionRate?: number;
    paymentConversionRate?: number;
    /** Running totals for today, so a quiet half hour does not read as zero. */
    today?: { cartInitiated?: number; phoneReceived?: number; paymentInitiated?: number; orderPlaced?: number };
    todayCheckoutConversionRate?: number;
    lastEventAt?: string | null;
    recentStages?: Array<{ stage: string; count: number }>;
  };
  sourceStatus?: Array<{ source: string; available: boolean; sheets?: string[]; lastUpdated?: string }>;
};

export type SourceStatus = {
  source: string;
  sheet?: string;
  available: boolean;
  rowCount?: number;
  missingFields?: string[];
  filter?: string | null;
  lastRefreshed?: string;
  sheets?: string[];
};

/** How recently the store was refreshed. Null when never synced. */
export type Freshness = {
  job: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  minutesSinceSuccess: number | null;
};

export type Payload = {
  ok: boolean;
  freshness?: Freshness | null;
  daily?: Day[];
  data?: Day[];
  realtime?: Realtime;
  sourceStatus?: SourceStatus[];
  generatedAt?: string;
  /** The window currently loaded in memory: the first and last row held. */
  availableRange?: { from?: string; to?: string };
  /**
   * What the database holds, independent of how much is loaded.
   *
   * The two are not interchangeable. Reading the loaded window as the extent
   * of history is what made All Time widen eight days at a time, once per
   * round trip, for 55 requests and counting.
   */
  storedRange?: { from?: string; to?: string };
  /**
   * The server clamped the window below the stored history.
   *
   * Distinct from "a wider request is in flight": one fills in, the other
   * never will. Conflating them is how a correct notice becomes a permanent
   * false one.
   */
  historyTruncated?: boolean;
  /** Days the database actually holds, for a notice that can name the gap. */
  storedDaysAvailable?: number;
  error?: string;
};

export type Section = "dashboard" | "spikes" | "meta" | "google" | "traffic" | "cvr" | "orderGeo" | "checkout" | "air" | "news" | "outlook" | "shiprocket" | "ga4" | "insights" | "health" | "salesChannels" | "maintenance";
export type Preset = "today" | "yesterday" | "7d" | "14d" | "30d" | "90d" | "month" | "year" | "all" | "custom";

// ---------------------------------------------------------------------------
// Datasets the Apps Script connectors already produce but never exposed.
// These back the screens that currently render a "data contract" placeholder.
// ---------------------------------------------------------------------------

/** One city or state's demand and conversion for a single day. */
export type GeoRow = {
  date: string;
  state: string;
  city: string;
  sessions: number;
  orders: number;
  revenue: number;
};

/** Geography aggregated across a range, with the derived rates the UI ranks on. */
export type GeoSummary = {
  state: string;
  city: string;
  sessions: number;
  orders: number;
  revenue: number;
  /**
   * Null, and null for the foreseeable future.
   *
   * Orders here are keyed by delivery address and sessions by visitor
   * location, so their ratio is not a conversion rate. See lib/metrics/geo.ts
   * for why, and for what replaces it. Typed nullable rather than removed so
   * that the compiler names every screen that still wants to print it.
   */
  cvr: number | null;
  aov: number;
};

export type CampaignRow = {
  date: string;
  platform: "meta" | "google";
  accountId: string;
  campaignId: string;
  campaignName: string;
  adsetId: string;
  adsetName: string;
  adId: string;
  adName: string;
  spend: number;
  impressions: number;
  clicks: number;
  verifiedOrders: number;
  verifiedRevenue: number;
};

/** A campaign rolled up across a range, with efficiency derived once. */
export type CampaignSummary = {
  platform: "meta" | "google";
  campaignId: string;
  campaignName: string;
  spend: number;
  impressions: number;
  clicks: number;
  orders: number;
  revenue: number;
  roas: number;
  cac: number;
  ctr: number;
};

export type TrafficRow = {
  date: string;
  source: string;
  medium: string;
  /**
   * `campaign` and `landingPage` were here and are gone.
   *
   * They were part of the GROUP BY, carried across the wire and typed, and
   * nothing ever read them: the route's five outputs use date, source, medium,
   * sessions, orders and revenue, and the three channel-level ones go through
   * channelOf(source, medium). Grouping by two unread dimensions is what made
   * this the slowest endpoint on the dashboard — 756 source/medium pairs over a
   * year became far more rows than that once each was split by campaign and
   * landing page.
   *
   * Removed from the type rather than left unused, so the compiler is what
   * confirms no reader exists instead of a grep.
   */
  sessions: number;
  orders: number;
  revenue: number;
};

export type TrafficSummary = {
  source: string;
  medium: string;
  sessions: number;
  orders: number;
  revenue: number;
  cvr: number;
  revenuePerSession: number;
};

/** One channel's movement between two equal windows. */
export type ChannelShift = {
  channel: string;
  sessions: number;
  priorSessions: number;
  delta: number;
  changePct: number | null;
  shareOfMove: number;
  orders: number;
  priorOrders: number;
};

/** Sessions for one channel on one day. */
export type ChannelDayView = { date: string; channel: string; sessions: number };

/** One channel's last three days against the three before. */
export type ChannelTrendView = {
  channel: string;
  recent: number;
  earlier: number;
  delta: number;
  changePct: number | null;
};

/** Whether one data source is connected. Deliberately carries nothing else. */
export type ConnectorHealthView = {
  platform: string;
  label: string;
  connected: boolean;
  unconfigured: boolean;
  /** Whether delivery is measured for this source at all. */
  tracked: boolean;
  /** Hours since this source last delivered data. Null when it never has. */
  ageHours: number | null;
  /** Configured and well-formed, but nothing is arriving. */
  silent: boolean;
};

/**
 * Whether the scheduled sync itself is completing — a separate fact from
 * whether data is arriving, which a page view can keep fresh on its own.
 */
export type ScheduleHealthView = {
  lastCompletedAt: string | null;
  hoursSinceCompleted: number | null;
  lastStartedAt: string | null;
  lastStatus: "ok" | "failed" | "running" | "terminated" | "none";
  stale: boolean;
};

/** The most recent run of one connector, scheduled or on demand. */
export type SyncRunView = {
  connector: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  rowsWritten: number;
  durationMs: number | null;
  error: string | null;
  /** Hours since the run started, measured on the server. */
  ageHours: number | null;
};

export type NewsItem = {
  url: string;
  title: string;
  source: string;
  summary: string;
  topic: string;
  /** Indian state the story applies to. Null means national or unplaceable. */
  state: string | null;
  /** 0-100. How much this should matter to an air purification brand. */
  relevance: number;
  /** How many outlets ran this story. */
  coverage: number;
  publishedAt: string | null;
};

/** An actionable finding produced by the insight engine, not a raw metric. */
export type Recommendation = {
  id: string;
  kind: "scale" | "cut" | "investigate" | "watch";
  severity: "high" | "medium" | "low";
  title: string;
  body: string;
  /** Rupees at stake — gained if acted on, or bled if ignored. Null when not quantifiable. */
  impact: number | null;
  evidence: string[];
};

export type DateRange = { start: string; end: string };

/**
 * Browser-safe view of a credential's state.
 *
 * Mirrors CredentialStatus from lib/config/credentials, redeclared here so
 * client components never import the server module — that file reads process.env
 * and must not be pulled into a browser bundle.
 */
export type CredentialStatusView = {
  key: string;
  platform: string;
  label: string;
  required: boolean;
  present: boolean;
  valid: boolean;
  problem: string | null;
  preview: string | null;
  rotateAfterDays: number | null;
  source: string;
};

/** A search term or keyword rolled up across a range. Google Ads only. */
export type SearchTermSummaryView = {
  term: string;
  kind: "keyword" | "search_term";
  campaignName: string;
  matchType: string;
  spend: number;
  impressions: number;
  clicks: number;
  googleConversions: number;
  ctr: number;
  cpc: number;
};

/** Browser-safe view of one explained spike. Mirrors lib/insights/spikes. */
export type SpikeFactorView = {
  kind: string;
  label: string;
  detail: string;
  contribution: number | null;
  share: number | null;
  actionable: boolean;
};

/** One reading of a day against one kind of expectation. */
export type SpikeComparisonView = {
  expected: number;
  delta: number;
  score: number;
  changePct: number;
};

export type SpikeExplanationView = {
  spike: {
    date: string;
    revenue: number;
    expected: number;
    delta: number;
    score: number;
    direction: "spike" | "slump";
    weekday: number;
    /** Against the same dates last year. Null before a year of history exists. */
    season: SpikeComparisonView | null;
    /** Against the last two months of the same weekday. */
    trend: SpikeComparisonView | null;
  };
  headline: string;
  /**
   * How the day's gap over the recent run rate divides between the time of year
   * and everything else. Null when there is no prior year to learn a season
   * from, in which case the screen says so rather than implying a split exists.
   */
  seasonal: {
    level: number;
    fromSeason: number;
    beyondSeason: number;
    share: number | null;
  } | null;
  factors: SpikeFactorView[];
  context: NewsItem[];
  /**
   * Whether intent or completion moved, when the funnel covered both days.
   *
   * Read before the money breakdown. If the checkout broke, "conversion rate
   * fell" is a restatement of the fault rather than a finding.
   */
  checkout: {
    kind: "checkout-breakage" | "demand-drop" | "demand-surge" | "conversion-gain" | "mixed" | "unknown";
    headline: string;
    detail: string;
    operational: boolean;
  } | null;
  /** What the accompanying spend move returned on the margin. */
  spendMove: {
    verdict: "earned" | "bought" | "bought-well" | "cut-and-grew" | "spent-without-return" | "unclear";
    headline: string;
    detail: string;
    incrementalRoas: number | null;
  } | null;
};
