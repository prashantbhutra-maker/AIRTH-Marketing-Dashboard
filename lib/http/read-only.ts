/**
 * Every external platform is read-only, enforced here rather than promised.
 *
 * AIRTH reads Shopify, Shiprocket, Meta, GA4, Google Ads and a news feed, and
 * writes only to its own Neon database. Nothing it does may create, change,
 * cancel, refund, fulfil or delete anything on somebody else's system. That is
 * a safety requirement, and a requirement written only in a brief is one that
 * survives exactly as long as the next person's memory of it.
 *
 * So it is a function on the one path out. `lib/http/client.ts` holds the only
 * outbound `fetch` in the codebase; every connector reaches the network through
 * `request()`, which calls this first. A new connector cannot avoid it without
 * deliberately writing a second HTTP client, which a test also forbids.
 *
 * ---------------------------------------------------------------------------
 * Why "no POST" would be the wrong rule
 *
 * Reading these platforms requires POST. Shopify's Admin GraphQL endpoint takes
 * POST for every query; GA4's Data API reports are `:runReport` POSTs; Google
 * Ads search is a `googleAds:search` POST; three platforms exchange credentials
 * for a token by POST. Banning POST would ban reading.
 *
 * The rule is therefore about the OPERATION, not the verb:
 *
 *   1. Only GET and POST exist at all. PUT, PATCH and DELETE are refused
 *      outright — no read needs them, and every write wants one.
 *   2. A GraphQL document must declare no operation but `query`. This is the
 *      one that matters most: Shopify's mutations share a URL with its
 *      queries, so the endpoint cannot distinguish them and only the document
 *      can.
 *   3. A URL matching a known write surface is refused even by GET, because a
 *      typo'd method is not the only way to reach one.
 *   4. Anything else must be on the allowlist below. Fail closed: a genuinely
 *      new read endpoint is a one-line addition and a conversation, which is
 *      the correct cost.
 */

/** Operations that modify data on a GraphQL server. */
const GRAPHQL_WRITE = /\b(mutation|subscription)\b/i;

/**
 * URL fragments that are write surfaces on the platforms AIRTH touches.
 *
 * Refused regardless of method. Not an exhaustive catalogue of every API — the
 * allowlist below is what actually permits a call — but a second line that
 * names the specific things this rule exists to prevent, so a refusal explains
 * itself rather than reading as a generic denial.
 */
const WRITE_SURFACE: Array<{ pattern: RegExp; what: string }> = [
  { pattern: /\/admin\/api\/[^/]+\/(orders|products|customers|inventory_levels|fulfillments|refunds|price_rules|discount_codes)/i,
    what: "a Shopify Admin REST write endpoint" },
  { pattern: /:(mutate|mutateAll|create|update|remove)\b/i, what: "a Google Ads mutate operation" },
  { pattern: /\/(orders|shipments|awb|pickup|manifest|label|invoice|cancel|return)\/(create|update|cancel|delete)/i,
    what: "a Shiprocket operational endpoint" },
  { pattern: /\/act_[0-9]+\/(campaigns|adsets|ads|adcreatives|customaudiences)(\?|$)/i,
    what: "a Meta Ads object-creation endpoint" },
  { pattern: /\/(properties|accounts)\/[^/]+\/(userLinks|dataStreams|firebaseLinks|googleAdsLinks)/i,
    what: "a GA4 Admin API configuration endpoint" },
];

/**
 * Exactly the external operations AIRTH is permitted to perform.
 *
 * Each is a read or a credential exchange, matched against the full URL. Order
 * does not matter; one match is enough.
 */
const ALLOWED: Array<{ platform: RegExp; method: "GET" | "POST"; url: RegExp; what: string }> = [
  // ---- Shopify: one GraphQL endpoint, queries only (enforced separately too)
  { platform: /^shopify$/, method: "POST",
    url: /^https:\/\/[a-z0-9.-]+\/admin\/api\/[\d-]+\/graphql\.json$/,
    what: "Shopify Admin GraphQL (queries only)" },
  { platform: /^shopify$/, method: "POST",
    url: /^https:\/\/[a-z0-9.-]+\/admin\/oauth\/access_token$/,
    what: "Shopify token exchange" },

  // ---- GA4: reports are POSTs that read
  { platform: /^ga4$/, method: "POST",
    url: /^https:\/\/analyticsdata\.googleapis\.com\/.*:(runReport|runRealtimeReport)$/,
    what: "GA4 Data API report" },

  // ---- Google Ads: search is a POST that reads
  { platform: /^google-ads$/, method: "POST",
    url: /^https:\/\/googleads\.googleapis\.com\/.*\/googleAds:search$/,
    what: "Google Ads search" },

  // ---- Google OAuth token exchange
  { platform: /^google(-ads|-auth)?$/, method: "POST",
    url: /^https:\/\/(oauth2|accounts)\.googleapis\.com\/token$/,
    what: "Google token exchange" },

  // ---- Meta: insights are reads
  { platform: /^meta$/, method: "GET",
    url: /^https:\/\/graph\.facebook\.com\/v[\d.]+\/act_[0-9]+\/insights\?/,
    what: "Meta Ads insights" },

  // ---- Shiprocket: login, then read orders
  { platform: /^shiprocket$/, method: "POST",
    url: /^https:\/\/[a-z0-9.-]+\/.*\/auth\/login$/, what: "Shiprocket login" },
  { platform: /^shiprocket$/, method: "GET",
    url: /^https:\/\/[a-z0-9.-]+\/.*\/orders\?/, what: "Shiprocket order list" },

  // ---- Air quality and news: plain reads
  { platform: /^air-quality$/, method: "GET", url: /^https:\/\//, what: "air-quality reading" },
  { platform: /^news$/, method: "GET", url: /^https:\/\//, what: "news feed" },
];

/** Thrown instead of performing a request that could change an external system. */
export class ExternalWriteBlockedError extends Error {
  readonly platform: string;
  readonly method: string;
  readonly url: string;

  constructor(options: { platform: string; method: string; url: string; because: string }) {
    super(
      `Blocked a ${options.method} to ${options.platform}: ${options.because}. ` +
      `External platforms are read-only — AIRTH reads them and writes only to its own ` +
      `database. If this call is genuinely a read, add it to ALLOWED in ` +
      `lib/http/read-only.ts; if it would change anything on ${options.platform}, it ` +
      `needs explicit authorisation first.`,
    );
    this.name = "ExternalWriteBlockedError";
    this.platform = options.platform;
    this.method = options.method;
    this.url = options.url;
  }
}

/**
 * Refuses any outbound request that is not a permitted read.
 *
 * Called by `request()` before the only `fetch` in the codebase. Throws rather
 * than returning a verdict, because a caller that could ignore the verdict is
 * not a safeguard.
 */
export function assertReadOnly(options: {
  platform: string;
  url: string;
  method?: string;
  body?: string | Record<string, unknown>;
}): void {
  const platform = String(options.platform ?? "");
  const method = String(options.method ?? "GET").toUpperCase();
  const url = String(options.url ?? "");
  const fail = (because: string) => {
    throw new ExternalWriteBlockedError({ platform, method, url, because });
  };

  // 1. Only two verbs exist. Nothing AIRTH reads needs any other.
  if (method !== "GET" && method !== "POST") {
    fail(`${method} is never permitted against an external platform`);
  }

  // 2. A GraphQL document must declare no operation but `query`. Checked
  //    before the allowlist, because Shopify's mutations and queries share one
  //    URL and the URL therefore cannot tell them apart.
  const document = graphqlDocument(options.body);
  if (document && GRAPHQL_WRITE.test(stripGraphqlComments(document))) {
    const kind = /\bsubscription\b/i.test(stripGraphqlComments(document)) ? "subscription" : "mutation";
    fail(`the GraphQL document declares a ${kind}`);
  }

  // 3. A known write surface is refused by any method.
  for (const { pattern, what } of WRITE_SURFACE) {
    if (pattern.test(url)) fail(`the URL is ${what}`);
  }

  // 4. Fail closed.
  const permitted = ALLOWED.some(
    (entry) => entry.method === method && entry.platform.test(platform) && entry.url.test(url),
  );
  if (!permitted) fail("the operation is not on the read-only allowlist");
}

/** The GraphQL document in a request body, if it carries one. */
function graphqlDocument(body: string | Record<string, unknown> | undefined): string | null {
  if (body === undefined) return null;
  if (typeof body === "string") {
    // A JSON string body, as a hand-serialised GraphQL request would be.
    try {
      const parsed = JSON.parse(body) as { query?: unknown; mutation?: unknown };
      const found = typeof parsed.query === "string" ? parsed.query : null;
      // `{"mutation": "..."}` is not GraphQL's wire format, but refusing it
      // costs nothing and a hand-rolled client might send it.
      if (typeof parsed.mutation === "string") return parsed.mutation;
      return found;
    } catch {
      // Not JSON. A form-encoded token exchange, for instance.
      return null;
    }
  }
  const query = (body as { query?: unknown }).query;
  const mutation = (body as { mutation?: unknown }).mutation;
  if (typeof mutation === "string") return mutation;
  return typeof query === "string" ? query : null;
}

/**
 * Strips comments before looking for an operation keyword.
 *
 * Without this, a query carrying the word "mutation" in a comment — and this
 * codebase's Shopify documents are heavily commented — would be refused, and
 * the safeguard would be removed by whoever hit that on a Friday.
 */
function stripGraphqlComments(document: string): string {
  return document.replace(/#[^\n]*/g, " ");
}
