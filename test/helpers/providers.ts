/**
 * Stand-ins for the external platforms, answering only the READ requests the
 * connectors make. Every stub asserts it was asked to read: a GraphQL mutation,
 * a non-GET to Meta or a non-report call to GA4 fails the test on the spot —
 * on top of the application's own assertReadOnly guard.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { provide, DATABASE_URL } from "./neon-bridge";

/** Test-only configuration. Real credentials are never read: every value is set here. */
export function testEnvironment() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  Object.assign(process.env, {
    DATABASE_URL,
    SHOPIFY_STORE_DOMAIN: "airth-test.myshopify.com",
    SHOPIFY_ADMIN_ACCESS_TOKEN: "test-token",
    SHIPROCKET_API_EMAIL: "test@example.test",
    SHIPROCKET_API_PASSWORD: "test-password",
    META_ACCESS_TOKEN: "test-meta-token",
    META_AD_ACCOUNT_IDS: "111,222",
    GA4_PROPERTY_ID: "999999",
    GOOGLE_SERVICE_ACCOUNT_EMAIL: "test@test-project.iam.gserviceaccount.test",
    GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  });
  for (const key of ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_CUSTOMER_ID"]) {
    delete process.env[key];
  }
}

const datesOf = (start: string, end: string) => {
  const out: string[] = [];
  for (let d = new Date(`${start}T00:00:00Z`); d <= new Date(`${end}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
};

// -------------------------------------------------------------------- Shopify
export type TestOrder = { id: number; createdAt: string; channel: string; total: number; refunded?: number; cancelled?: boolean; utm?: { source: string; medium: string; campaign: string } };
const money = (amount: number) => ({ shopMoney: { amount: amount.toFixed(2), currencyCode: "INR" } });
export function shopify(orders: () => TestOrder[] | "hang") {
  provide("airth-test.myshopify.com", (url, init) => {
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assert.doesNotMatch(body.query, /\bmutation\b/i, "only queries reach Shopify");
    const list = orders();
    if (list === "hang") return hang(init?.signal);
    if (/ordersCount/.test(body.query)) return Response.json({ data: { ordersCount: { count: list.length, precision: "EXACT" } } });
    return Response.json({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: list.map((o) => ({
      id: `gid://shopify/Order/${o.id}`, name: `#${o.id}`, createdAt: o.createdAt,
      cancelledAt: o.cancelled ? o.createdAt : null, test: false, displayFinancialStatus: "PAID",
      sourceName: "web", app: { name: o.channel }, channelInformation: { channelDefinition: { channelName: o.channel, handle: "" } },
      currentTotalPriceSet: money(o.cancelled ? 0 : o.total - (o.refunded ?? 0)), totalPriceSet: money(o.total), totalRefundedSet: money(o.refunded ?? 0),
      shippingAddress: { country: "India", province: "Delhi", city: "New Delhi", zip: "110001" },
      customAttributes: [], customerJourneySummary: { ready: true, lastVisit: o.utm ? { utmParameters: o.utm } : null },
    })) } } });
  });
}

const pending = new Set<() => void>();
export function hang(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    const fail = () => { pending.delete(fail); reject(signal?.reason ?? new DOMException("aborted", "AbortError")); };
    pending.add(fail);
    signal?.addEventListener("abort", fail, { once: true });
  });
}
export const hangingRequests = () => pending.size;

// ----------------------------------------------------------------- Shiprocket
export function shiprocket(mode: () => "hang" | "ok") {
  provide("apiv2.shiprocket.in", (url, init) => {
    if (url.pathname.endsWith("/auth/login")) return Response.json({ token: "test-shiprocket-token" });
    assert.equal(init?.method ?? "GET", "GET", "Shiprocket orders are only listed");
    if (mode() === "hang") return hang(init?.signal);
    return Response.json({ data: [], meta: { pagination: { total_pages: 1 } } });
  });
}

// ----------------------------------------------------------------------- Meta
export type MetaAd = { id: string; spend: number; impressions?: number; clicks?: number };
export type MetaDay = { date: string; account: string; spend: number; impressions: number; clicks: number; ads?: MetaAd[] };
/**
 * Faults a real Meta answer can have. `dailyOmits` drops dates from the daily
 * (account and ad) answers while Meta's range total still counts them: a lost day.
 */
export type MetaBehaviour = { noDataList?: boolean; endlessPages?: boolean; dailyOmits?: string[] };
/** What the stub was asked, query included (bridge.calls keeps only the path). */
export const metaRequests: Array<{ account: string; level: string; timeIncrement: string }> = [];
export function meta(days: () => MetaDay[] | Error, behaviour: () => MetaBehaviour = () => ({})) {
  metaRequests.length = 0;
  provide("graph.facebook.com", (url, init) => {
    assert.equal(init?.method ?? "GET", "GET", "Meta insights are only read");
    assert.match(url.pathname, /^\/v[\d.]+\/act_\d+\/insights$/);
    const list = days();
    if (list instanceof Error) return Response.json({ error: { message: list.message } }, { status: 200 });
    const b = behaviour();
    const account = url.pathname.match(/act_(\d+)/)![1];
    const level = url.searchParams.get("level")!;
    const timeIncrement = url.searchParams.get("time_increment")!;
    metaRequests.push({ account, level, timeIncrement });
    if (b.noDataList) return Response.json({ paging: {} });
    if (b.endlessPages) return Response.json({ data: [], paging: { next: url.toString() } });
    const range = JSON.parse(url.searchParams.get("time_range")!) as { since: string; until: string };
    const mine = list.filter((d) => d.account === account && d.date >= range.since && d.date <= range.until);
    if (timeIncrement === "all_days") {
      // Meta's own total for the range: one row, or none when nothing was delivered.
      if (mine.length === 0) return Response.json({ data: [] });
      const sum = (f: (d: MetaDay) => number) => mine.reduce((s, d) => s + f(d), 0);
      return Response.json({ data: [{
        date_start: range.since, date_stop: range.until,
        spend: sum((d) => d.spend).toFixed(2), impressions: String(sum((d) => d.impressions)), clicks: String(sum((d) => d.clicks)),
      }] });
    }
    const daily = mine.filter((d) => !(b.dailyOmits ?? []).includes(d.date));
    // Without explicit figures, the day's impressions and clicks are split across
    // its ads exactly, the remainder on the last one, as Meta's own rows add up.
    const share = (total: number, i: number, n: number) => i < n - 1 ? Math.floor(total / n) : total - Math.floor(total / n) * (n - 1);
    const data = level === "account"
      ? daily.map((d) => ({ date_start: d.date, date_stop: d.date, spend: String(d.spend), impressions: String(d.impressions), clicks: String(d.clicks) }))
      : daily.flatMap((d) => (d.ads ?? [{ id: "a1", spend: d.spend }]).map((ad, i, all) => ({
          date_start: d.date, date_stop: d.date, campaign_id: `c-${ad.id}`, campaign_name: `Campaign ${ad.id}`,
          adset_id: `s-${ad.id}`, adset_name: "Set", ad_id: ad.id, ad_name: `Ad ${ad.id}`,
          spend: String(ad.spend),
          impressions: String(ad.impressions ?? share(d.impressions, i, all.length)),
          clicks: String(ad.clicks ?? share(d.clicks, i, all.length)),
        })));
    return Response.json({ data });
  });
}

// ------------------------------------------------------------------------ GA4
export type Ga4Day = { date: string; sessions: number; places?: Array<[string, string, number]>; pages?: Array<[string, string, string, string, number]> };
export type Ga4Behaviour = { timeZone?: string; thresholded?: boolean; otherRow?: boolean; fail?: "daily" | "geography" | "traffic" };
export function ga4(days: () => Ga4Day[], behaviour: () => Ga4Behaviour = () => ({})) {
  provide("oauth2.googleapis.com", (url, init) => {
    assert.equal(init?.method, "POST");
    return Response.json({ access_token: "test-google-token", expires_in: 3600 });
  });
  provide("analyticsdata.googleapis.com", (url, init) => {
    assert.equal(init?.method, "POST");
    assert.match(url.pathname, /:runReport$/, "only reports are run");
    const body = JSON.parse(String(init?.body)) as { dateRanges: Array<{ startDate: string; endDate: string }>; dimensions: Array<{ name: string }> };
    const { startDate, endDate } = body.dateRanges[0];
    const dims = body.dimensions.map((d) => d.name).join(",");
    const report = dims === "date" ? "daily" : dims.includes("city") ? "geography" : "traffic";
    const b = behaviour();
    if (b.fail === report) return Response.json({ error: { message: `${report} quota exhausted` } }, { status: 200 });
    const list = days().filter((d) => d.date >= startDate && d.date <= endDate);
    const compact = (date: string) => date.replace(/-/g, "");
    const m = (n: number) => [{ value: String(n) }, { value: String(Math.round(n * 0.8)) }, { value: "1" }, { value: "1" }, { value: "1" }, { value: "0" }, { value: "0" }];
    const rows = report === "daily"
      ? list.map((d) => ({ dimensionValues: [{ value: compact(d.date) }], metricValues: m(d.sessions) }))
      : report === "geography"
        ? list.flatMap((d) => (d.places ?? [["Delhi", "New Delhi", d.sessions]]).map(([state, city, n]) => ({
            dimensionValues: [{ value: compact(d.date) }, { value: "India" }, { value: state }, { value: city }], metricValues: m(n) })))
        : list.flatMap((d) => (d.pages ?? [["facebook", "paid", "diwali", "/", d.sessions]]).map(([s, md, c, p, n]) => ({
            dimensionValues: [{ value: compact(d.date) }, { value: s }, { value: md }, { value: c }, { value: p }], metricValues: m(n) })));
    return Response.json({
      rows, rowCount: rows.length,
      metadata: {
        timeZone: b.timeZone ?? "Asia/Kolkata", currencyCode: "INR",
        dataLossFromOtherRow: b.otherRow === true, subjectToThresholding: b.thresholded === true,
      },
    });
  });
}

export { datesOf };
