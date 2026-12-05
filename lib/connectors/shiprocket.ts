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
 * How many consecutive failed logins before this connector stops trying.
 *
 * Three, because nothing an automated retry can do will fix a wrong password —
 * and because Shiprocket blocks the account after a handful, so a fourth
 * attempt does not just fail, it extends the block and makes a correct password
 * look wrong.
 */
const MAX_AUTH_FAILURES = 3;

/** Escalating wait before the breaker allows another attempt. */
const COOLDOWN_MINUTES = [30, 120, 360, 1440];

type AuthState = { failures: number; lastError: string | null; minutesSince: number };

async function authState(): Promise<AuthState | null> {
  const sql = getSql();
  if (!sql) return null;
  try {
    const rows = await sql`
      SELECT failures, last_error,
             EXTRACT(EPOCH FROM (now() - last_at)) / 60 AS minutes_since
      FROM connector_auth_failures WHERE platform = 'shiprocket'`;
    if (!rows.length) return null;
    const row = rows[0] as { failures: number; last_error: string | null; minutes_since: number };
    return {
      failures: Number(row.failures) || 0,
      lastError: row.last_error,
      minutesSince: Number(row.minutes_since) || 0,
    };
  } catch {
    // A not-yet-migrated database must not stop a sync that would otherwise work.
    return null;
  }
}

async function recordAuthFailure(message: string): Promise<void> {
  const sql = getSql();
  if (!sql) return;
  try {
    await sql`
      INSERT INTO connector_auth_failures (platform, failures, last_error, last_at)
      VALUES ('shiprocket', 1, ${message.slice(0, 300)}, now())
      ON CONFLICT (platform) DO UPDATE SET
        failures = connector_auth_failures.failures + 1,
        last_error = EXCLUDED.last_error,
        last_at = now()`;
  } catch {
    // Nothing to do; the attempt already failed.
  }
}

/** Called after a successful login. The credential works, so the count is void. */
async function clearAuthFailures(): Promise<void> {
  const sql = getSql();
  if (!sql) return;
  try {
    await sql`DELETE FROM connector_auth_failures WHERE platform = 'shiprocket'`;
  } catch {
    // Harmless: the next success clears it.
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
async function login(force = false, signal?: AbortSignal): Promise<string> {
  if (!force) {
    const cached = store.__airthShiprocketToken;
    if (cached && cached.expiresAt > Date.now()) return cached.token;

    const shared = await tokenFromStore();
    if (shared) {
      store.__airthShiprocketToken = { token: shared, expiresAt: Date.now() + 24 * 3600 * 1000 };
      return shared;
    }
  }

  // The breaker, checked before the request rather than after it. Past the
  // threshold no attempt is made at all — asking again is what keeps the
  // account locked, and a locked account reports a correct password as wrong.
  const state = await authState();
  if (state && state.failures >= MAX_AUTH_FAILURES) {
    const wait = COOLDOWN_MINUTES[
      Math.min(state.failures - MAX_AUTH_FAILURES, COOLDOWN_MINUTES.length - 1)
    ];
    if (state.minutesSince < wait) {
      const remaining = Math.ceil(wait - state.minutesSince);
      throw new Error(
        `Shiprocket sign-in is paused after ${state.failures} consecutive failures. ` +
          `Not retrying for another ${remaining} minute${remaining === 1 ? "" : "s"}, because further ` +
          "attempts extend the block rather than resolving it. " +
          `Last error: ${state.lastError ?? "unknown"}. ` +
          "Fix the credentials in Vercel, then run a commerce backfill from Maintenance to clear the pause.",
      );
    }
  }

  let body: { token?: string; message?: string };
  try {
    body = await requestJson<{ token?: string; message?: string }>({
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
    signal,
    });
  } catch (error) {
    // Cut off by the caller's deadline: not a rejected login, so not a strike
    // against the credential — counting it would pause Shiprocket for nothing.
    if (signal?.aborted) throw error;
    // A rejected login counts, whether it came back as 400, 401 or 403.
    await recordAuthFailure(error instanceof Error ? error.message : "login request failed");
    throw error;
  }

  if (!body.token) {
    const message = body.message || "no token returned";
    await recordAuthFailure(message);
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
  await clearAuthFailures();
  return body.token;
}

type ShiprocketOrder = {
  id?: number | string;
  channel_order_id?: string;
  /**
   * The storefront or tool the order came from. Shiprocket has used several
   * spellings across account vintages, so all are read and any match excludes.
   */
  channel_name?: string;
  channel?: string;
  sales_channel?: string;
  created_at?: string;
  status?: string;
  total?: number | string;
  payment_method?: string;
  customer_state?: string;
  customer_city?: string;
  customer_pincode?: string | number;
  shipping_pincode?: string | number;
  billing_pincode?: string | number;
};

type OrdersResponse = { data?: ShiprocketOrder[]; meta?: { pagination?: { total?: number } } };

/**
 * Whether an order id matches one of the excluded ones.
 *
 * The two systems do not agree on format: Shopify's display name is "#17592"
 * while Shiprocket may store "17592", the full name, or its own numeric id.
 * Comparing the digits covers every pairing without matching across orders,
 * because an order number is unique within the store.
 */
function matchesExcluded(orderId: string, excluded: ReadonlySet<string>): boolean {
  if (excluded.has(orderId)) return true;
  const digits = orderId.replace(/\D/g, "");
  return digits.length > 0 && excluded.has(digits);
}

/** Runs a request, re-authenticating once if the cached token has been revoked. */
async function authorised<T>(work: (token: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await work(await login(false, signal));
  } catch (error) {
    if (error instanceof ConnectorError && error.status === 401) {
      return work(await login(true, signal));
    }
    throw error;
  }
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * The calendar date an order belongs to, in Asia/Kolkata.
 *
 * Shiprocket returns local Indian time with no timezone marker — "26 Aug 2026,
 * 11:04 PM". Handing that to `new Date()` parses it in the *server's* zone,
 * which is IST on a developer's laptop and UTC on Vercel. In production every
 * order after 18:30 IST was therefore filed to the following day: evening is
 * peak for a D2C brand, so a large share of each day's orders landed on the
 * wrong date, and the error was invisible locally.
 *
 * Since the timestamp is already Indian local time and the reporting calendar
 * is also Indian local time, the date is read straight out of the string. No
 * conversion is correct here — any conversion is the bug.
 */
export function reportingDate(value: string | undefined): string | null {
  if (!value) return null;
  const text = value.trim();

  // "26 Aug 2026, 11:04 PM" — Shiprocket's usual shape.
  const worded = /^(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})/.exec(text);
  if (worded) {
    const month = MONTHS[worded[2].slice(0, 3).toLowerCase()];
    if (month) {
      return `${worded[3]}-${String(month).padStart(2, "0")}-${worded[1].padStart(2, "0")}`;
    }
  }

  // "2026-08-26 23:04:00" or "2026-08-26" — already Indian local time.
  const dashed = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (dashed && !/[TZ]|[+-]\d{2}:\d{2}$/.test(text)) {
    return `${dashed[1]}-${dashed[2]}-${dashed[3]}`;
  }

  // A genuine instant with a zone — convert properly.
  const parsed = new Date(text);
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
  pincode: string;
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
 * newest order backwards and stop once the orders are older than the range.
 *
 * Returns the complete range or throws. The one proof of completeness is having
 * read past the start of the range (or every order the account has). A short or
 * empty page is not proof: a cut-off answer looks exactly the same, and storing
 * it would replace good days with partial ones.
 */
export async function fetchOrders(
  startDate: string,
  endDate: string,
  /**
   * Order identifiers Shopify has flagged as offline.
   *
   * Shiprocket receives these orders from Shopify and records the integration
   * name, not Shopify's sub-channel, so it cannot tell them apart by itself.
   * Matched loosely — Shiprocket stores "#17592", "17592" or the numeric id
   * depending on the integration's vintage — so every form is compared.
   */
  excludeOrderIds: ReadonlySet<string> = new Set(),
  /**
   * A caller's deadline for the whole walk.
   *
   * The walk is as long as the range is busy: a hundred orders a page, a pause
   * between pages, thirty seconds per attempt and three attempts. Nothing
   * bounded it, so inside a sixty-second function the walk itself became the
   * thing that killed the run once Diwali volume arrived — before the run
   * could record anything. With a deadline it fails cleanly instead, and says
   * how far it got.
   */
  signal?: AbortSignal,
): Promise<NormalisedShiprocketOrder[]> {
  // Keyed by order id, not appended blindly.
  //
  // Shiprocket pages by offset (?page=1, page=2 …), so an order placed while
  // the sync is walking those pages shifts every later row down one — and the
  // order at the boundary is returned twice. Counting both inflates revenue,
  // which is the worst kind of bug here: the number still looks plausible.
  const collected = new Map<string, NormalisedShiprocketOrder>();
  const seen = new Set<string>();
  let reached = "the newest orders";
  let lastTotal: number | null = null;
  let furthest = 0;
  let page = 1;
  let retriesLeft = WALK.pageRetries;

  // Signed in before the walk, so a refused sign-in is never inside the page
  // retry below: repeating one is what gets the account blocked.
  await login(false, signal);

  for (let requests = 0; requests < MAX_PAGES; requests++) {
    if (signal?.aborted) throw outOfTime(furthest, reached, startDate);
    let body: OrdersResponse;
    try {
      body = await authorised((token) =>
        requestJson<OrdersResponse>({
          platform: "shiprocket",
          url: `${BASE}/orders?page=${page}&per_page=${PER_PAGE}`,
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          timeoutMs: 30_000,
          attempts: 3,
          // Shiprocket signals throttling with 403 rather than 429, so the
          // generic retry logic would otherwise give up on the first one.
          retryOn: [403],
          signal,
        }),
        signal,
      );
    } catch (error) {
      // Said in terms of the walk, not of the request the deadline landed on.
      if (signal?.aborted) throw outOfTime(furthest, reached, startDate);
      // Throttling and slow spells outlast a request's own quick retries. The
      // pages already read are worth a wait; starting again is not cheaper.
      if (error instanceof ConnectorError && error.status !== 401 && retriesLeft > 0) {
        retriesLeft -= 1;
        await pause(WALK.retryWaitMs);
        continue;
      }
      throw incomplete(furthest, reached, startDate,
        `page ${page} failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    const batch = body.data;
    if (!Array.isArray(batch)) {
      throw incomplete(furthest, reached, startDate, `page ${page} came back without an order list`);
    }

    const dates: string[] = [];
    let unreadable = 0;
    let fresh = 0;
    for (const order of batch) {
      const date = reportingDate(order.created_at);
      // Shiprocket's own id is the stable key; channel_order_id can be blank
      // for orders created directly in Shiprocket rather than via the store.
      const key = String(order.id ?? order.channel_order_id ?? "");
      if (!date || !key) { unreadable += 1; continue; }
      dates.push(date);
      if (!seen.has(key)) { seen.add(key); fresh += 1; }
      if (date < startDate || date > endDate) continue;

      // Orders from a channel that is not online revenue, as decided by
      // Shopify — the only system that can see the channel at all. Shiprocket
      // records the integration's name, never the sub-channel, so it cannot
      // make this judgement itself.
      const channelOrderId = String(order.channel_order_id ?? "").trim();
      if (channelOrderId && matchesExcluded(channelOrderId, excludeOrderIds)) continue;

      const status = String(order.status ?? "");
      collected.set(key, {
        date,
        orderId: String(order.channel_order_id || order.id || ""),
        revenue: Number(order.total) || 0,
        cancelled: CANCELLED.test(status),
        returned: /^(rto|return)/i.test(status),
        state: String(order.customer_state ?? "").trim(),
        city: String(order.customer_city ?? "").trim(),
        // Shiprocket has used customer_pincode on the orders endpoint; the
        // fallbacks keep historical/imported orders usable when an account
        // exposes the shipping or billing variant instead.
        pincode: String(order.customer_pincode ?? order.shipping_pincode ?? order.billing_pincode ?? "").trim(),
      });
    }

    // One odd record is skipped, as it always was. A page of them is a changed
    // format, and counting what is left would understate every day on it.
    if (unreadable > MAX_UNREADABLE) {
      throw incomplete(furthest, reached, startDate, `page ${page} has ${unreadable} orders with no readable id or date`);
    }

    const counted = Number(body.meta?.pagination?.total);
    const total = Number.isFinite(counted) && counted > 0 ? counted : null;
    const shrank = total !== null && lastTotal !== null && total < lastTotal;
    if (total !== null) lastTotal = total;
    if (shrank && page > 1) {
      // An order left the list while it was being read, so everything below it
      // moved up and the first rows of this page are now the last of the one
      // before. Read that page again; the ids already held cost nothing.
      furthest = Math.max(furthest, page);
      page -= 1;
      await pause();
      continue;
    }

    // Every order the account has: the only end of the list that is an end.
    if (batch.length < PER_PAGE && total !== null && seen.size >= total) return [...collected.values()];
    // Orders come back newest first, so once the last few on a page predate the
    // range every later one does too. A few, not one: a single order out of
    // place must not end the walk early.
    const tail = dates.slice(-TAIL);
    if (tail.length === TAIL && tail.every((date) => date < startDate)) return [...collected.values()];

    if (batch.length < PER_PAGE) {
      throw incomplete(furthest, reached, startDate, `page ${page} held only ${batch.length} of ${PER_PAGE} orders`);
    }
    if (page > furthest && fresh === 0) {
      throw incomplete(furthest, reached, startDate, `page ${page} repeated orders already read`);
    }

    furthest = Math.max(furthest, page);
    reached = dates[dates.length - 1] ?? reached;
    page += 1;
    // Shiprocket throttles aggressively. A short pause between pages costs a
    // second on a normal sync and avoids losing the whole run to a 403.
    await pause();
  }

  throw incomplete(furthest, reached, startDate, `the limit of ${MAX_PAGES} requests was reached`);
}

/** The walk's waits, in one place so a test need not sit through them. */
export const WALK = { pauseMs: 400, retryWaitMs: 20_000, pageRetries: 2 };
const pause = (ms = WALK.pauseMs) => new Promise((resolve) => setTimeout(resolve, ms));

/** How many orders at the foot of a page must predate the range to end the walk. */
const TAIL = 3;
/** How many records on one page may lack an id or a date before the page is not believed. */
const MAX_UNREADABLE = 5;

/** The walk stopped short. Says how far it got, and that nothing was changed. */
function incomplete(pages: number, reached: string, startDate: string, why: string): Error {
  return new Error(
    `Shiprocket stopped after ${pages} page(s), back to ${reached}, before reaching ${startDate}: ${why}. ` +
    `The stored rows are unchanged.`,
  );
}

/** The deadline passed mid-walk. */
function outOfTime(pages: number, reached: string, startDate: string): Error {
  return incomplete(pages, reached, startDate, "it did not finish within the time allowed");
}

export function configured(): boolean {
  return (
    readCredential("SHIPROCKET_API_EMAIL") !== null && readCredential("SHIPROCKET_API_PASSWORD") !== null
  );
}
