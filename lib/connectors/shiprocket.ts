/**
 * Shiprocket — the official source of orders and revenue.
 *
 * Everything the dashboard calls "official" comes from here. Shopify validates
 * and supplies attribution; Shiprocket settles what actually sold.
 *
 * Shiprocket has no API key: you exchange an email and password for a bearer
 * token that lasts ten days. That exchange is rate-limited hard, so the token is
 * cached aggressively and only re-minted on a 401.
 */

import { requestJson, ConnectorError } from "@/lib/http/client";
import { readCredential, requireCredential } from "@/lib/config/credentials";
import { REPORTING_TIME_ZONE } from "@/lib/metrics/range";

const BASE = "https://apiv2.shiprocket.in/v1/external";
const PER_PAGE = 100;
/** Backstop against a paging bug walking the entire order history. */
const MAX_PAGES = 200;

type TokenCache = { token: string; expiresAt: number };
const store = globalThis as typeof globalThis & { __airthShiprocketToken?: TokenCache };

/**
 * Shiprocket tokens last ten days. Re-authenticating per sync would trip their
 * login rate limit, which locks the account out for a while rather than
 * returning a clean error, so the token is held for nine days.
 */
async function login(force = false): Promise<string> {
  const cached = store.__airthShiprocketToken;
  if (!force && cached && cached.expiresAt > Date.now()) return cached.token;

  const body = await requestJson<{ token?: string; message?: string }>({
    platform: "shiprocket",
    url: `${BASE}/auth/login`,
    method: "POST",
    body: {
      email: requireCredential("SHIPROCKET_API_EMAIL"),
      password: requireCredential("SHIPROCKET_API_PASSWORD"),
    },
    timeoutMs: 20_000,
    attempts: 2,
  });

  if (!body.token) {
    throw new Error(`Shiprocket authentication failed: ${body.message || "no token returned"}`);
  }

  store.__airthShiprocketToken = {
    token: body.token,
    expiresAt: Date.now() + 9 * 24 * 3600 * 1000,
  };
  return body.token;
}

type ShiprocketOrder = {
  id?: number | string;
  channel_order_id?: string;
  created_at?: string;
  status?: string;
  total?: number | string;
  payment_method?: string;
  customer_state?: string;
  customer_city?: string;
};

type OrdersResponse = { data?: ShiprocketOrder[]; meta?: { pagination?: { total_pages?: number } } };

/** Runs a request, re-authenticating once if the cached token has been revoked. */
async function authorised<T>(work: (token: string) => Promise<T>): Promise<T> {
  try {
    return await work(await login());
  } catch (error) {
    if (error instanceof ConnectorError && error.status === 401) {
      return work(await login(true));
    }
    throw error;
  }
}

/**
 * Shiprocket returns dates in several formats depending on endpoint and account
 * age ("2026-08-24 14:03:22", "24 Aug 2026", ISO). Parsed defensively because an
 * unparsed date silently becomes an order on the wrong day.
 */
function reportingDate(value: string | undefined): string | null {
  if (!value) return null;
  const normalised = value.includes("T") ? value : value.replace(" ", "T");
  let parsed = new Date(normalised);
  if (Number.isNaN(parsed.getTime())) parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORTING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(parsed);
}

/** Statuses that mean the order did not result in a sale. */
const CANCELLED = /^(cancel|cancell?ed|rto|returned|lost|damaged)/i;

export type NormalisedShiprocketOrder = {
  date: string;
  orderId: string;
  revenue: number;
  cancelled: boolean;
  returned: boolean;
  state: string;
  city: string;
};

export async function fetchOrders(startDate: string, endDate: string): Promise<NormalisedShiprocketOrder[]> {
  const collected: ShiprocketOrder[] = [];

  for (let page = 1; page <= MAX_PAGES; page++) {
    const params = new URLSearchParams({
      page: String(page),
      per_page: String(PER_PAGE),
      from: startDate,
      to: endDate,
    });

    const body = await authorised((token) =>
      requestJson<OrdersResponse>({
        platform: "shiprocket",
        url: `${BASE}/orders?${params.toString()}`,
        headers: { authorization: `Bearer ${token}` },
        timeoutMs: 30_000,
        attempts: 3,
      }),
    );

    const batch = body.data ?? [];
    collected.push(...batch);

    const totalPages = body.meta?.pagination?.total_pages;
    if (batch.length < PER_PAGE || (totalPages && page >= totalPages)) break;
  }

  const normalised: NormalisedShiprocketOrder[] = [];
  for (const order of collected) {
    const date = reportingDate(order.created_at);
    if (!date || date < startDate || date > endDate) continue;
    const status = String(order.status ?? "");
    normalised.push({
      date,
      orderId: String(order.channel_order_id || order.id || ""),
      revenue: Number(order.total) || 0,
      cancelled: CANCELLED.test(status),
      returned: /^(rto|return)/i.test(status),
      state: String(order.customer_state ?? "").trim(),
      city: String(order.customer_city ?? "").trim(),
    });
  }
  return normalised;
}

export function configured(): boolean {
  return (
    readCredential("SHIPROCKET_API_EMAIL") !== null && readCredential("SHIPROCKET_API_PASSWORD") !== null
  );
}
