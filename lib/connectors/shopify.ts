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
  currentTotalPriceSet?: Money;
  totalRefundedSet?: Money;
  shippingAddress?: { country?: string; province?: string; city?: string } | null;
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
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount currencyCode } }
      shippingAddress { country province city }
      customerJourneySummary {
        ready
        lastVisit { utmParameters { source medium campaign content term } }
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
async function graphql(variables: Record<string, unknown>): Promise<OrdersResponse> {
  const token = await accessToken();

  for (let attempt = 1; attempt <= 4; attempt++) {
    const body = await requestJson<OrdersResponse>({
      platform: "shopify",
      url: `https://${storeDomain()}/admin/api/${API_VERSION}/graphql.json`,
      method: "POST",
      headers: { "X-Shopify-Access-Token": token },
      body: { query: ORDERS_QUERY, variables },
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

export type NormalisedOrder = {
  date: string;
  orderId: string;
  revenue: number;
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
export async function fetchOrders(startDate: string, endDate: string): Promise<NormalisedOrder[]> {
  const search = `created_at:>='${shiftDays(startDate, -1)}' created_at:<'${shiftDays(endDate, 2)}'`;
  const orders: ShopifyOrder[] = [];
  let cursor: string | null = null;

  do {
    const body: OrdersResponse = await graphql({ cursor, search });
    const connection = body.data?.orders;
    if (!connection) throw new Error("Shopify returned no orders connection.");
    orders.push(...(connection.nodes ?? []));
    cursor = connection.pageInfo?.hasNextPage ? (connection.pageInfo.endCursor ?? null) : null;
  } while (cursor);

  return orders
    .filter((order) => !order.test)
    .map((order) => {
      const utm = order.customerJourneySummary?.lastVisit?.utmParameters ?? null;
      return {
        date: reportingDate(order.createdAt),
        orderId: order.id,
        revenue: amount(order.currentTotalPriceSet),
        cancelled: Boolean(order.cancelledAt),
        refunded: amount(order.totalRefundedSet),
        country: order.shippingAddress?.country ?? "",
        state: order.shippingAddress?.province ?? "",
        city: order.shippingAddress?.city ?? "",
        source: (utm?.source ?? "").trim().toLowerCase(),
        medium: (utm?.medium ?? "").trim().toLowerCase(),
        campaign: (utm?.campaign ?? "").trim(),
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

/** Recognises paid traffic from a platform's UTM tags. Mirrors the Apps Script rules. */
export function isPaidFrom(platform: "meta" | "google", source: string, medium: string): boolean {
  const s = source.toLowerCase();
  const m = medium.toLowerCase();
  const paidMedium = /^(cpc|ppc|paid|paidsocial|paid_social|paid-social|cpm|display)$/.test(m);
  if (!paidMedium) return false;
  return platform === "meta"
    ? /(facebook|meta|instagram|ig|fb)/.test(s)
    : /(google|youtube|gdn|adwords)/.test(s);
}
