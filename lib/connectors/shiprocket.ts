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
import { getSql } from "@/lib/db/client";

const BASE = "https://apiv2.shiprocket.in/v1/external";
const PER_PAGE = 100;
/** Backstop against a paging bug walking the entire order history. */
const MAX_PAGES = 200;

type TokenCache = { token: string; expiresAt: number };
const store = globalThis as typeof globalThis & { __airthShiprocketToken?: TokenCache };

/**
 * Reads a shared token from the database.
 *
 * Returns null when there is no database, nothing stored, or the stored token
 * is close enough to expiry that a sync could outlive it.
 */
async function tokenFromStore(): Promise<string | null> {
  const sql = getSql();
  if (!sql) return null;
  try {
    const rows = await sql`
      SELECT token, expires_at FROM connector_tokens
      WHERE platform = 'shiprocket' AND expires_at > now() + interval '1 day'
    `;
    return rows.length ? String(rows[0].token) : null;
  } catch {
    // A missing table on a not-yet-migrated database must not stop a sync.
    return null;
  }
}

async function tokenToStore(token: string, expiresAt: Date): Promise<void> {
  const sql = getSql();
  if (!sql) return;
  try {
    await sql`
      INSERT INTO connector_tokens (platform, token, expires_at, updated_at)
      VALUES ('shiprocket', ${token}, ${expiresAt.toISOString()}, now())
      ON CONFLICT (platform)
      DO UPDATE SET token = EXCLUDED.token, expires_at = EXCLUDED.expires_at, updated_at = now()
    `;
  } catch (error) {
    console.warn("[shiprocket] could not persist token:", error);
  }
}

/**
 * Returns a usable bearer token, logging in only when there is genuinely no
 * valid one to reuse.
 *
 * Shiprocket tokens last ten days and its login endpoint blocks the account
 * after a handful of attempts, so the order of preference is deliberate:
 * in-process cache, then the shared database copy, and only then a fresh login.
 */
async function login(force = false): Promise<string> {
  if (!force) {
    const cached = store.__airthShiprocketToken;
    if (cached && cached.expiresAt > Date.now()) return cached.token;

    const shared = await tokenFromStore();
    if (shared) {
      store.__airthShiprocketToken = { token: shared, expiresAt: Date.now() + 24 * 3600 * 1000 };
      return shared;
    }
  }

  const body = await requestJson<{ token?: string; message?: string }>({
    platform: "shiprocket",
    url: `${BASE}/auth/login`,
    method: "POST",
    body: {
      email: requireCredential("SHIPROCKET_API_EMAIL"),
      password: requireCredential("SHIPROCKET_API_PASSWORD"),
    },
    timeoutMs: 20_000,
    // Never retry a login. A wrong password retried is what gets the account
    // blocked, and the block message reads like a credential problem.
    attempts: 1,
  });

  if (!body.token) {
    const message = body.message || "no token returned";
    if (/blocked/i.test(message)) {
      throw new Error(
        `Shiprocket has temporarily blocked this account: ${message} ` +
          "Wait about 30 minutes, then verify the password before retrying — " +
          "further attempts extend the block.",
      );
    }
    throw new Error(`Shiprocket authentication failed: ${message}`);
  }

  // Tokens last ten days; hold for nine so a sync never starts on a dying one.
  const expiresAt = new Date(Date.now() + 9 * 24 * 3600 * 1000);
  store.__airthShiprocketToken = { token: body.token, expiresAt: expiresAt.getTime() };
  await tokenToStore(body.token, expiresAt);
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

/**
 * Fetches orders overlapping a date range.
 *
 * Shiprocket accepts `from` and `to` query parameters and then ignores them —
 * verified against the live API, where filtered and unfiltered requests return
 * byte-identical pages. Passing them is worse than useless: it implies the
 * result is already narrowed, so paging never stops early and the request walks
 * the entire order history until Shiprocket rate-limits it.
 *
 * What actually works, and what the Apps Script connector did: page from the
 * newest order backwards and stop once a page is entirely older than the range.
 */
export async function fetchOrders(startDate: string, endDate: string): Promise<NormalisedShiprocketOrder[]> {
  const collected: NormalisedShiprocketOrder[] = [];

  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await authorised((token) =>
      requestJson<OrdersResponse>({
        platform: "shiprocket",
        url: `${BASE}/orders?page=${page}&per_page=${PER_PAGE}`,
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        timeoutMs: 30_000,
        attempts: 3,
        // Shiprocket signals throttling with 403 rather than 429, so the
        // generic retry logic would otherwise give up on the first one.
        retryOn: [403],
      }),
    );

    const batch = body.data ?? [];
    if (batch.length === 0) break;

    let oldestOnPage: string | null = null;
    for (const order of batch) {
      const date = reportingDate(order.created_at);
      if (!date) continue;
      if (oldestOnPage === null || date < oldestOnPage) oldestOnPage = date;
      if (date < startDate || date > endDate) continue;

      const status = String(order.status ?? "");
      collected.push({
        date,
        orderId: String(order.channel_order_id || order.id || ""),
        revenue: Number(order.total) || 0,
        cancelled: CANCELLED.test(status),
        returned: /^(rto|return)/i.test(status),
        state: String(order.customer_state ?? "").trim(),
        city: String(order.customer_city ?? "").trim(),
      });
    }

    // Orders come back newest first, so once a whole page predates the range
    // every later page does too.
    if (oldestOnPage !== null && oldestOnPage < startDate) break;

    const totalPages = body.meta?.pagination?.total_pages;
    if (batch.length < PER_PAGE || (totalPages && page >= totalPages)) break;

    // Shiprocket throttles aggressively. A short pause between pages costs a
    // second on a normal sync and avoids losing the whole run to a 403.
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  return collected;
}

export function configured(): boolean {
  return (
    readCredential("SHIPROCKET_API_EMAIL") !== null && readCredential("SHIPROCKET_API_PASSWORD") !== null
  );
}
