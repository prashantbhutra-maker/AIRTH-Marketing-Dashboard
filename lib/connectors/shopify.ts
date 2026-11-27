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
  edited?: boolean | null;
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
  /** A caller's deadline. The scheduled run sets one; nothing else needs to. */
  signal?: AbortSignal,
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
      signal,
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
  /*
   * There was an `offline: boolean` here, set from the code's own allowlist.
   *
   * Removed. Eligibility belongs to the central policy in sales_channels, and
   * syncCommerce already re-derives it from that table while deliberately
   * ignoring this flag — so it was a second, hardcoded answer to the same
   * question, stored on every order and read by nothing. The channel below is
   * what a consumer should classify against.
   */
  /** The channel as Shopify reported it, so an exclusion can be explained. */
  channel: string;
  /**
   * Shopify `currentTotalPriceSet`: the total AFTER returns.
   *
   * NOT revenue, despite what this field used to be called. It is reduced by
   * returns and zeroed by some cancellations, and nine places subtracted
   * refunds from it and called the result revenue — which produced negative
   * values. Use netOrderValue() in lib/metrics/revenue.ts. Kept because the
   * reconciliation reports it alongside the gross total as evidence.
   */
  currentTotal: number;
  /**
   * The total as placed, before cancellation zeroed it.
   *
   * Carried separately so a cancelled order can report what was lost. Using
   * `revenue` for that would report every cancellation as worth nothing.
   */
  /**
   * Shopify `totalPriceSet`: the total BEFORE returns, after any edit.
   *
   * The basis of every revenue figure. See lib/metrics/revenue.ts.
   */
  grossTotal: number;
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

/* ===========================================================================
 * TEMPORARY — financial evidence for the refund-formula question (T-23).
 *
 * Revenue is computed as `currentTotalPriceSet - totalRefundedSet` in nine
 * places. Shopify documents `currentTotalPriceSet` as the total AFTER returns,
 * so that expression may deduct a refund twice. Settling it needs fields the
 * ordinary fetch does not carry — transactions, the edit flag, and the
 * before/after totals side by side.
 *
 * Read-only, and deliberately placed here rather than in a parallel client so
 * the token handling, throttle retry and error checks above are the only ones
 * in this file. DELETE THIS BLOCK, its two exports and the route that calls
 * them once the formula is documented.
 * =========================================================================== */

/** One money field, as Shopify returns it. */
type MoneyField = { shopMoney?: { amount?: string | null; currencyCode?: string | null } | null };

export type OrderFinancials = {
  name: string;
  createdAt: string;
  processedAt: string;
  cancelledAt: string | null;
  test: boolean;
  /** Null when this API version does not expose the flag at all. */
  edited: boolean | null;
  financialStatus: string;
  currency: string;
  /** The channel as reported, for telling an Admin order from a storefront one. */
  channel: string;
  /** Field name to shop-currency amount. Absent fields are simply missing. */
  money: Record<string, number>;
  /** Movements of money. The anchor every computed field is checked against. */
  transactions: Array<{ kind: string; status: string; amount: number | null }>;
  refundRecords: number;
  returns: Array<{ status: string }>;
};

/**
 * Which Order fields this API version actually exposes.
 *
 * Asked rather than assumed. A single mistyped or version-shifted field name
 * fails the whole query, and the only remedy would be another deploy — so the
 * selection set is built from what the schema reports.
 */
export async function introspectOrderFields(): Promise<Map<string, string>> {
  const body = await graphql<{
    errors?: Array<{ message?: string }>;
    data?: { __type?: { fields?: Array<{ name: string; type: unknown }> } };
  }>(
    {},
    `query OrderFields {
       __type(name: "Order") { fields { name type { name kind ofType { name kind ofType { name kind } } } } }
     }`,
  );
  const fields = body.data?.__type?.fields;
  if (!Array.isArray(fields)) throw new Error("Shopify returned no Order type to introspect.");

  const unwrap = (t: unknown): { name?: string; kind?: string } => {
    const node = t as { name?: string; kind?: string; ofType?: unknown } | null;
    return node?.ofType ? unwrap(node.ofType) : (node ?? {});
  };
  return new Map(fields.map((field) => {
    const resolved = unwrap(field.type);
    return [field.name, `${resolved.kind ?? ""}:${resolved.name ?? ""}`];
  }));
}

/** Every money field worth comparing. Filtered against the schema before use. */
export const FINANCIAL_MONEY_FIELDS = [
  "totalPriceSet", "currentTotalPriceSet", "originalTotalPriceSet",
  "totalRefundedSet", "totalRefundedShippingSet",
  "netPaymentSet", "totalReceivedSet", "totalOutstandingSet",
  "subtotalPriceSet", "currentSubtotalPriceSet",
  "totalTaxSet", "currentTotalTaxSet",
  "totalDiscountsSet", "currentTotalDiscountsSet",
  "totalShippingPriceSet", "currentShippingPriceSet",
] as const;

/**
 * A bounded sample of orders with their financial fields.
 *
 * `search` is a Shopify order-search expression (for example
 * `financial_status:partially_refunded`), so each scenario costs one small
 * query rather than a crawl. No customer, email, phone or address field is
 * requested: the question is about money, and an order name is a reference.
 */
/**
 * The fields the access token is refused, learned from Shopify's own errors.
 *
 * Introspection says what the SCHEMA has; it says nothing about what this
 * token may READ. `returns` exists on Order in 2025-07 and needs read_returns,
 * which this app was never granted — so the first run of this diagnostic lost
 * every bucket to "Access denied for returns field." and returned no evidence
 * at all. One unauthorised field must cost that field, not the query.
 */
const DENIED_FIELD = /Access denied for (\w+) field/i;

/**
 * Fields the diagnostic can lose and still answer the question.
 *
 * An allowlist, not a denylist, and the direction matters: dropping ANY
 * refused field would let the run proceed without `totalRefundedSet` or
 * `transactions` and still reach a confident verdict from whatever remained.
 * Losing one of these costs detail — the "with returned items" label, a
 * channel name, a display figure — and nothing the verdict rests on.
 */
export const DROPPABLE_FIELDS: ReadonlySet<string> = new Set([
  "returns", "refunds", "channelInformation", "app", "sourceName",
  "displayFinancialStatus", "currencyCode", "createdAt",
  "totalRefundedShippingSet", "netPaymentSet", "totalReceivedSet",
  "totalOutstandingSet", "subtotalPriceSet", "currentSubtotalPriceSet",
  "totalTaxSet", "currentTotalTaxSet", "totalDiscountsSet",
  "currentTotalDiscountsSet", "totalShippingPriceSet", "currentShippingPriceSet",
  "originalTotalAdditionalFeesSet", "currentTotalAdditionalFeesSet",
  "fullyPaid", "refundable", "unpaid", "presentmentCurrencyCode",
]);

/**
 * Fields the verdict actually rests on. Losing one ends the run.
 *
 *   totalPriceSet, currentTotalPriceSet, totalRefundedSet  the discriminator
 *   transactions                                           the cash corroboration
 *   name, processedAt, cancelledAt                          identity and exclusion
 *
 * `edited` and `originalTotalPriceSet` are deliberately absent: losing both
 * leaves every refunded order INDETERMINATE-EDIT-UNKNOWN, which already
 * yields INSUFFICIENT EVIDENCE without needing a special case.
 */
export const ESSENTIAL_FIELDS: readonly string[] = [
  "totalPriceSet", "currentTotalPriceSet", "totalRefundedSet",
  "transactions", "name", "processedAt", "cancelledAt",
];

/** Thrown when Shopify refuses a field the verdict depends on. */
export class EssentialFieldDeniedError extends Error {
  readonly field: string;
  constructor(field: string) {
    super(
      `Shopify denied access to ${field}, which the refund verdict depends on. ` +
      `Refusing to answer from incomplete financial evidence.`,
    );
    this.name = "EssentialFieldDeniedError";
    this.field = field;
  }
}

export async function fetchOrderFinancials(
  search: string,
  limit: number,
  options: {
    oldest?: boolean;
    available?: Map<string, string>;
    /** Fields already known to be refused, so each bucket need not relearn them. */
    denied?: Set<string>;
  } = {},
): Promise<{ orders: OrderFinancials[]; denied: string[] }> {
  const available = options.available ?? (await introspectOrderFields());
  const denied = options.denied ?? new Set<string>();
  const has = (field: string) => available.has(field) && !denied.has(field);
  const isMoney = (field: string) =>
    available.get(field) === "OBJECT:MoneyBag" && !denied.has(field);

  const selectionFor = () => {
    const money = FINANCIAL_MONEY_FIELDS.filter(isMoney);
    const scalars = ["name", "createdAt", "processedAt", "cancelledAt", "test", "edited",
      "displayFinancialStatus", "currencyCode", "sourceName"].filter(has);
    return [
      ...scalars,
      ...money.map((field) => `${field} { shopMoney { amount currencyCode } }`),
      has("transactions")
        ? "transactions(first: 30) { id kind status amountSet { shopMoney { amount } } }" : "",
      has("refunds") ? "refunds { id }" : "",
      has("returns") ? "returns(first: 10) { nodes { status } }" : "",
      has("channelInformation")
        ? "channelInformation { channelDefinition { channelName handle } }" : "",
      has("app") ? "app { name }" : "",
    ].filter(Boolean).join("\n        ");
  };

  /*
   * Drop a refused field and ask again, rather than losing the bucket.
   *
   * Bounded by the number of fields that could be refused, and each iteration
   * strictly shrinks the selection, so it cannot loop: a repeat of the same
   * field name would already be in `denied` and fall through to the throw.
   */
  type FinancialsResponse = {
    errors?: Array<{ message?: string }>;
    data?: { orders?: { nodes?: Array<Record<string, unknown>> } };
  };
  let body: FinancialsResponse | null = null;

  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      body = await graphql<FinancialsResponse>(
        { search, limit },
        `query OrderFinancials($search: String!, $limit: Int!) {
           orders(first: $limit, query: $search, sortKey: CREATED_AT, reverse: ${options.oldest ? "false" : "true"}) {
             nodes {
            ${selectionFor()}
             }
           }
         }`,
      );
      break;
    } catch (error) {
      const match = DENIED_FIELD.exec(error instanceof Error ? error.message : String(error));
      const field = match?.[1];
      if (!field || denied.has(field)) throw error;
      // Only an explicitly nonessential field may be dropped. Anything the
      // verdict rests on stops the run instead of quietly shrinking the
      // evidence the verdict is drawn from.
      if (!DROPPABLE_FIELDS.has(field)) throw new EssentialFieldDeniedError(field);
      denied.add(field);
    }
  }
  if (!body) throw new Error("Shopify refused every selection this diagnostic could build.");

  const nodes = body.data?.orders?.nodes;
  if (!Array.isArray(nodes)) throw new Error("Shopify returned no orders connection.");

  // Recomputed after the loop: `denied` may have grown while retrying, and the
  // mapper must read exactly the fields the successful query asked for.
  const money = FINANCIAL_MONEY_FIELDS.filter(isMoney);

  const toAmount = (value: unknown): number | null => {
    const amount = (value as MoneyField | null)?.shopMoney?.amount;
    return amount == null ? null : Number(amount);
  };

  const mapped = nodes.map((node) => {
    const bag: Record<string, number> = {};
    for (const field of money) {
      const amount = toAmount(node[field]);
      // Absent rather than zero: a missing field must never read as ₹0.00 and
      // enter a total as though it had been measured.
      if (amount != null) bag[field] = amount;
    }

    const channelInfo = node.channelInformation as
      { channelDefinition?: { channelName?: string | null; handle?: string | null } | null } | null;
    const app = node.app as { name?: string | null } | null;
    const txns = (node.transactions as Array<Record<string, unknown>> | { nodes?: Array<Record<string, unknown>> } | null);
    const txnList = Array.isArray(txns) ? txns : (txns?.nodes ?? []);
    const refunds = node.refunds as unknown[] | { nodes?: unknown[] } | null;
    const refundList = Array.isArray(refunds) ? refunds : (refunds?.nodes ?? []);
    const returns = node.returns as { nodes?: Array<{ status?: string | null }> } | null;

    return {
      name: String(node.name ?? ""),
      createdAt: String(node.createdAt ?? ""),
      processedAt: String(node.processedAt ?? node.createdAt ?? ""),
      cancelledAt: node.cancelledAt ? String(node.cancelledAt) : null,
      test: node.test === true,
      edited: has("edited") ? node.edited === true : null,
      financialStatus: String(node.displayFinancialStatus ?? ""),
      currency: String(
        (node.totalPriceSet as MoneyField | null)?.shopMoney?.currencyCode ?? node.currencyCode ?? "",
      ),
      channel: String(
        channelInfo?.channelDefinition?.channelName ??
        channelInfo?.channelDefinition?.handle ??
        app?.name ?? node.sourceName ?? "",
      ),
      money: bag,
      transactions: txnList.map((txn) => ({
        kind: String(txn.kind ?? ""),
        status: String(txn.status ?? ""),
        amount: toAmount(txn.amountSet),
      })),
      refundRecords: refundList.length,
      returns: (returns?.nodes ?? []).map((item) => ({ status: String(item.status ?? "") })),
    };
  });

  return { orders: mapped, denied: [...denied] };
}

export async function fetchOrders(
  startDate: string,
  endDate: string,
  options: { signal?: AbortSignal } = {},
): Promise<NormalisedOrder[]> {
  const search = ordersSearch(startDate, endDate);
  // Keyed by id. Cursor pagination is stable under inserts, unlike Shiprocket's
  // offset pages — but a duplicate here would inflate revenue just as silently,
  // and the guard costs nothing.
  const byId = new Map<string, ShopifyOrder>();
  let cursor: string | null = null;
  let page = 0;

  do {
    page += 1;
    const body: OrdersResponse = await graphql({ cursor, search }, ORDERS_QUERY, options.signal);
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
        channel: channel.label,
        currentTotal: amount(order.currentTotalPriceSet),
        grossTotal: amount(order.totalPriceSet) || amount(order.currentTotalPriceSet),
        // Whether the order was edited. Carried so the one revenue shape this
        // definition is not known to handle can be counted rather than
        // assumed absent; see revenueAnomaly().
        edited: order.edited === true,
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
