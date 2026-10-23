/**
 * Shopify — orders, UTM attribution, and geography.
 *
 * Shopify is the validation source, not the official one: Shiprocket owns
 * orders and revenue. What Shopify uniquely provides is the customer journey —
 * the UTM parameters that let ad spend be tied to actual sales — and the
 * shipping address that makes city-level conversion possible.
 *
 * Ported from the Apps Script connector, including its two subtleties: the API
 * window is queried one day wide and trimmed in the reporting timezone, and
 * test orders are excluded.
 */

import { requestJson } from "@/lib/http/client";
import { readCredential, requireCredential } from "@/lib/config/credentials";
import { REPORTING_TIME_ZONE, shiftDays } from "@/lib/metrics/range";
import { classifyOrderChannel } from "@/lib/metrics/sales-channel";

const API_VERSION = "2025-07";
const PAGE_SIZE = 250;

type Money = { shopMoney?: { amount?: string; currencyCode?: string } };

type ShopifyOrder = {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  test: boolean;
  displayFinancialStatus: string | null;
  sourceName?: string | null;
  app?: { name?: string | null } | null;
  channelInformation?: {
    channelDefinition?: { channelName?: string | null; handle?: string | null } | null;
  } | null;
  currentTotalPriceSet?: Money;
  totalPriceSet?: Money;
  totalRefundedSet?: Money;
  shippingAddress?: { country?: string; province?: string; city?: string; zip?: string } | null;
  customAttributes?: Array<{ key?: string; value?: string }> | null;
  customerJourneySummary?: {
    ready?: boolean;
    lastVisit?: {
      utmParameters?: { source?: string; medium?: string; campaign?: string; content?: string; term?: string } | null;
    } | null;
  } | null;
};

type OrdersResponse = {
  data?: {
    orders?: {
      pageInfo?: { hasNextPage?: boolean; endCursor?: string };
      nodes?: ShopifyOrder[];
    };
  };
  errors?: Array<{ message?: string }>;
};

const ORDERS_QUERY = `
query AIRTHOrders($cursor: String, $search: String!) {
  orders(first: ${PAGE_SIZE}, after: $cursor, query: $search, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      createdAt
      cancelledAt
      test
      displayFinancialStatus
      # Three places an order's origin can be recorded, because which one
      # carries the label depends on how the integration was built. Any match
      # excludes; see lib/metrics/sales-channel.
      sourceName
      app { name }
      channelInformation { channelDefinition { channelName handle } }
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      # The total as placed. currentTotalPriceSet is zeroed when an order is
      # cancelled, so without this Shopify can say a cancellation happened and
      # not what it was worth.
      totalPriceSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount currencyCode } }
      shippingAddress { country province city zip }
      customAttributes { key value }
      customerJourneySummary {
        ready
        lastVisit { utmParameters { source medium campaign } }
      }
    }
  }
}`;

function storeDomain(): string {
  return requireCredential("SHOPIFY_STORE_DOMAIN")
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "");
}

type TokenCache = { token: string; expiresAt: number };
const store = globalThis as typeof globalThis & { __airthShopifyToken?: TokenCache };

/**
 * Resolves an Admin API token.
 *
 * A static SHOPIFY_ADMIN_ACCESS_TOKEN wins if set. Otherwise this performs the
 * client-credentials exchange the Apps Script pipeline used, so existing
 * credentials keep working without being reissued.
 */
async function accessToken(): Promise<string> {
  const direct = readCredential("SHOPIFY_ADMIN_ACCESS_TOKEN");
  if (direct) return direct;

  const cached = store.__airthShopifyToken;
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const body = await requestJson<{ access_token?: string; expires_in?: number }>({
    platform: "shopify",
    url: `https://${storeDomain()}/admin/oauth/access_token`,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: requireCredential("SHOPIFY_CLIENT_ID"),
      client_secret: requireCredential("SHOPIFY_CLIENT_SECRET"),
    }).toString(),
    timeoutMs: 15_000,
  });

  if (!body.access_token) throw new Error("Shopify authentication returned no access token.");

  store.__airthShopifyToken = {
    token: body.access_token,
    // Refresh well inside the token's lifetime rather than discovering expiry mid-sync.
    expiresAt: Date.now() + Math.min((body.expires_in ?? 86_400) * 1000, 6 * 3600 * 1000) - 60_000,
  };
  return body.access_token;
}

/**
 * Shopify signals throttling with a 200 response containing an errors array,
 * so the generic HTTP retry never sees it. Detected and retried here instead.
 */
/**
 * One GraphQL call, with Shopify's throttling handled once.
 *
 * Generic over the response and taking the document as an argument, so a
 * second query — the order count — reuses the same token handling, retry and
 * error check rather than growing a parallel copy of them that drifts.
 */
async function graphql<T extends { errors?: Array<{ message?: string }> } = OrdersResponse>(
  variables: Record<string, unknown>,
  document: string = ORDERS_QUERY,
): Promise<T> {
  const token = await accessToken();

  for (let attempt = 1; attempt <= 4; attempt++) {
    const body = await requestJson<T>({
      platform: "shopify",
      url: `https://${storeDomain()}/admin/api/${API_VERSION}/graphql.json`,
      method: "POST",
      headers: { "X-Shopify-Access-Token": token },
      body: { query: document, variables },
      timeoutMs: 30_000,
      attempts: 2,
    });

    const throttled = body.errors?.some((error) => /throttl/i.test(error.message ?? ""));
    if (throttled && attempt < 4) {
      await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
      continue;
    }
    if (body.errors?.length) {
      throw new Error(`Shopify GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`);
    }
    return body;
  }

  throw new Error("Shopify remained throttled after four attempts.");
}

/** Calendar date in the reporting timezone — not the server's, and not UTC. */
function reportingDate(isoTimestamp: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORTING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(isoTimestamp));
}

const amount = (money: Money | undefined) => Number(money?.shopMoney?.amount) || 0;

/**
 * Pulls UTM values out of an order's custom attributes.
 *
 * This is the path that actually works here. AIRTH's checkout runs through
 * Fastrr / Shiprocket smart cart rather than Shopify's native checkout, so
 * Shopify never observes the browsing session and `customerJourneySummary.
 * lastVisit` is null on every order. The checkout forwards the UTMs as order
 * attributes instead, which is where the Apps Script connector read them.
 *
 * Keys are matched loosely (`utm_source`, `utmSource`, `UTM Source` all work)
 * because what arrives depends on how the storefront was tagged.
 */
function utmFromAttributes(
  attributes: Array<{ key?: string; value?: string }> | null | undefined,
): { source: string; medium: string; campaign: string } {
  const wanted: Record<string, "source" | "medium" | "campaign"> = {
    utmsource: "source",
    utmmedium: "medium",
    utmcampaign: "campaign",
  };
  const found: { source: string; medium: string; campaign: string } = {
    source: "",
    medium: "",
    campaign: "",
  };

  for (const attribute of attributes ?? []) {
    const key = String(attribute?.key ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    const target = wanted[key];
    const value = String(attribute?.value ?? "").trim();
    // First non-empty value wins; duplicates appear when a cart is rebuilt.
    if (target && value && !found[target]) found[target] = value;
  }

  return found;
}

export type NormalisedOrder = {
  date: string;
  orderId: string;
  /**
   * The order's display name, "#17592". Shiprocket records this as its
   * channel_order_id, so it is the only reliable key between the two systems.
   */
  name: string;
  /**
   * An order from a channel that is not online revenue.
   *
   * Flagged rather than dropped here. Shiprocket receives these orders from
   * Shopify and records the *integration* name, not Shopify's sub-channel, so
   * it has no way to recognise them on its own — the sync passes these
   * identifiers across.
   */
  offline: boolean;
  /** The channel as Shopify reported it, so an exclusion can be explained. */
  channel: string;
  revenue: number;
  /**
   * The total as placed, before cancellation zeroed it.
   *
   * Carried separately so a cancelled order can report what was lost. Using
   * `revenue` for that would report every cancellation as worth nothing.
   */
  originalRevenue: number;
  cancelled: boolean;
  refunded: number;
  country: string;
  state: string;
  city: string;
  source: string;
  medium: string;
  campaign: string;
};

/**
 * Fetches and normalises orders for a date range.
 *
 * The API window is one day wider than requested because Shopify filters in UTC
 * while the business reports in Asia/Kolkata; rows outside the true range are
 * trimmed after conversion. Querying the exact range instead silently drops the
 * first few hours of each day.
 */
/**
 * Shopify's own count of orders in a window, as an independent check.
 *
 * `ordersCount` answers the one question pagination cannot answer about
 * itself: how many orders should have come back. A fetch that stops early
 * still looks well formed, and comparing its total against our own stored
 * total only says the two disagree — not which is wrong.
 *
 * `precision` is the whole point and is returned rather than assumed. Shopify
 * caps the count (10,000 by default) and a filtered count is not guaranteed
 * exact, so anything other than EXACT is a hint, not a verdict. The caller is
 * expected to treat it that way.
 *
 * Uses the same `query` string as fetchOrders, so the two cover identical
 * boundaries. A count over a different window would be worse than no count:
 * it would look authoritative and disagree for a reason that is not a fault.
 */
/**
 * The window both the fetch and the count run over.
 *
 * Deliberately a day early and two days late: orders are filed by their
 * Asia/Kolkata calendar date, and a UTC-bounded search would drop the ones
 * either side of midnight. Shared so a count can never be taken over a
 * different window than the fetch it is checking.
 */
function ordersSearch(startDate: string, endDate: string): string {
  return `created_at:>='${shiftDays(startDate, -1)}' created_at:<'${shiftDays(endDate, 2)}'`;
}

export async function fetchOrderCount(
  startDate: string,
  endDate: string,
): Promise<{ count: number; precision: string; search: string }> {
  const search = ordersSearch(startDate, endDate);
  const body = await graphql<{
    errors?: Array<{ message?: string }>;
    data?: { ordersCount?: { count?: number; precision?: string } };
  }>(
    { search },
    `query OrderCount($search: String) {
       ordersCount(query: $search) { count precision }
     }`,
  );
  const result = body.data?.ordersCount;
  if (!result || typeof result.count !== "number") {
    throw new Error("Shopify returned no ordersCount.");
  }
  return { count: result.count, precision: String(result.precision ?? "UNKNOWN"), search };
}

export async function fetchOrders(startDate: string, endDate: string): Promise<NormalisedOrder[]> {
  const search = ordersSearch(startDate, endDate);
  // Keyed by id. Cursor pagination is stable under inserts, unlike Shiprocket's
  // offset pages — but a duplicate here would inflate revenue just as silently,
  // and the guard costs nothing.
  const byId = new Map<string, ShopifyOrder>();
  let cursor: string | null = null;
  let page = 0;

  do {
    page += 1;
    const body: OrdersResponse = await graphql({ cursor, search });
    const connection = body.data?.orders;
    if (!connection) throw new Error(`Shopify page ${page} carried no orders connection.`);

    /*
     * Every way this loop could decide it was finished when it was not.
     *
     * HTTP 200 and an empty `errors` array are not completeness. The optional
     * chaining this replaces turned each of the shapes below into "we are
     * done" — a well-formed-looking stop with fewer orders than exist. The
     * sync would then clear the range and write the short result, and the
     * only visible symptom would be a quiet month.
     *
     * None of these is a judgement call: each is a response that cannot be
     * interpreted, so each is an error rather than a smaller number.
     */
    if (!Array.isArray(connection.nodes)) {
      throw new Error(
        `Shopify page ${page} had no nodes array. An absent array is not an empty page — ` +
        `treating it as zero orders would silently drop everything on it.`,
      );
    }
    if (!connection.pageInfo) {
      throw new Error(
        `Shopify page ${page} had no pageInfo, so there is no way to know whether more ` +
        `pages remain. Stopping here could truncate the result without any sign of it.`,
      );
    }

    for (const node of connection.nodes) {
      if (node?.id) byId.set(node.id, node);
    }

    const { hasNextPage, endCursor } = connection.pageInfo;
    if (hasNextPage && !endCursor) {
      throw new Error(
        `Shopify page ${page} reports more pages but gave no cursor to continue from, ` +
        `so the remaining orders cannot be fetched.`,
      );
    }
    cursor = hasNextPage ? endCursor ?? null : null;
  } while (cursor);

  const orders = [...byId.values()];

  return orders
    .filter((order) => !order.test)
    .map((order) => {
      // Order attributes first: with a headless checkout they are the only
      // populated source. The journey path stays as a fallback for any order
      // that does come through Shopify's own checkout.
      // Only two channels count as online revenue; everything else — POS,
      // marketplaces, the support inbox, the internal admin tool — is excluded.
      const channel = classifyOrderChannel({
        channelName: order.channelInformation?.channelDefinition?.channelName,
        handle: order.channelInformation?.channelDefinition?.handle,
        appName: order.app?.name,
        sourceName: order.sourceName,
      });

      const fromAttributes = utmFromAttributes(order.customAttributes);
      const fromJourney = order.customerJourneySummary?.lastVisit?.utmParameters ?? null;
      const utm = {
        source: fromAttributes.source || fromJourney?.source || "",
        medium: fromAttributes.medium || fromJourney?.medium || "",
        campaign: fromAttributes.campaign || fromJourney?.campaign || "",
      };
      return {
        date: reportingDate(order.createdAt),
        orderId: order.id,
        name: String(order.name ?? ""),
        offline: !channel.included,
        channel: channel.label,
        revenue: amount(order.currentTotalPriceSet),
        originalRevenue: amount(order.totalPriceSet) || amount(order.currentTotalPriceSet),
        cancelled: Boolean(order.cancelledAt),
        refunded: amount(order.totalRefundedSet),
        country: order.shippingAddress?.country ?? "",
        state: order.shippingAddress?.province ?? "",
        city: order.shippingAddress?.city ?? "",
        // Shopify's own field on the order, not parsed from a free-text
        // address — and present on every order checked. Shiprocket's API only
        // serves the most recent 341 orders, so this is the only route to
        // pincode geography older than a couple of months.
        pincode: String(order.shippingAddress?.zip ?? "").trim(),
        source: utm.source.trim().toLowerCase(),
        medium: utm.medium.trim().toLowerCase(),
        campaign: utm.campaign.trim(),
      };
    })
    .filter((order) => order.date >= startDate && order.date <= endDate);
}

export function configured(): boolean {
  if (readCredential("SHOPIFY_STORE_DOMAIN") === null) return false;
  const hasDirect = readCredential("SHOPIFY_ADMIN_ACCESS_TOKEN") !== null;
  const hasClient =
    readCredential("SHOPIFY_CLIENT_ID") !== null && readCredential("SHOPIFY_CLIENT_SECRET") !== null;
  return hasDirect || hasClient;
}
