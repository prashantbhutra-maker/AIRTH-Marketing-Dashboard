/**
 * External platforms are read-only, and this is where that is true or not.
 *
 * AIRTH reads Shopify, Shiprocket, Meta, GA4, Google Ads and a news feed, and
 * writes only to its own database. Nothing it does may create, change, cancel,
 * refund, fulfil or delete anything on somebody else's system.
 *
 * Two halves, and the first is the one that would actually hurt. A guard that
 * blocks writes is worthless if it also blocks the reads the dashboard lives
 * on: every sync would fail, and the fix under pressure would be to loosen the
 * guard. So the real request shapes come first, and the refusals after.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { assertReadOnly, ExternalWriteBlockedError } from "../lib/http/read-only.ts";

const ZONE = process.env.TZ ?? "(unset)";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * Source with its prose removed.
 *
 * Both of the structural assertions below first failed to notice a real
 * bypass: commenting out the guard call left the string they matched intact,
 * and the mutation scan only collected documents that began with `query`, so a
 * mutation document was never looked at. Matching raw source is the mistake;
 * this is the fix.
 */
const code = (path: string) =>
  read(path)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

/** Every .ts and .tsx file under a directory, recursively. */
function sourceFilesAny(dir: string): string[] {
  const root = new URL(`../${dir}/`, import.meta.url);
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...sourceFilesAny(`${dir}/${entry.name}`));
    else if (/\.tsx?$/.test(entry.name)) out.push(`${dir}/${entry.name}`);
  }
  return out;
}

/** Every .ts file under a directory, recursively. */
function sourceFiles(dir: string): string[] {
  const root = new URL(`../${dir}/`, import.meta.url);
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...sourceFiles(`${dir}/${entry.name}`));
    else if (entry.name.endsWith(".ts")) out.push(`${dir}/${entry.name}`);
  }
  return out;
}

const permitted = (o: Parameters<typeof assertReadOnly>[0]) => assertReadOnly(o);
const refused = (o: Parameters<typeof assertReadOnly>[0]) =>
  assert.throws(() => assertReadOnly(o), ExternalWriteBlockedError);

// ===========================================================================
// Every real read must still work
// ===========================================================================

test(`[${ZONE}] every request the connectors actually make is permitted`, () => {
  // URL shapes taken from the connectors themselves, not invented.
  permitted({
    platform: "shopify", method: "POST",
    url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
    body: { query: "query Orders($cursor: String) { orders(first: 50) { nodes { id } } }" },
  });
  permitted({
    platform: "shopify", method: "POST",
    url: "https://airth-in.myshopify.com/admin/oauth/access_token",
    body: "grant_type=client_credentials&client_id=x&client_secret=y",
  });
  permitted({
    platform: "ga4", method: "POST",
    url: "https://analyticsdata.googleapis.com/v1beta/properties/123456:runReport",
    body: { dimensions: [{ name: "date" }] },
  });
  permitted({
    platform: "ga4", method: "POST",
    url: "https://analyticsdata.googleapis.com/v1beta/properties/123456:runRealtimeReport",
    body: { dimensions: [{ name: "city" }] },
  });
  permitted({
    platform: "google-ads", method: "POST",
    url: "https://googleads.googleapis.com/v18/customers/1234567890/googleAds:search",
    body: { query: "SELECT campaign.id FROM campaign" },
  });
  permitted({
    platform: "google-auth", method: "POST",
    url: "https://oauth2.googleapis.com/token",
    body: "grant_type=refresh_token&refresh_token=x",
  });
  permitted({
    platform: "meta", method: "GET",
    url: "https://graph.facebook.com/v21.0/act_1552613735163440/insights?level=account&fields=spend",
  });
  permitted({
    platform: "shiprocket", method: "POST",
    url: "https://apiv2.shiprocket.in/v1/external/auth/login",
    body: { email: "x", password: "y" },
  });
  permitted({
    platform: "shiprocket", method: "GET",
    url: "https://apiv2.shiprocket.in/v1/external/orders?page=1&per_page=100",
  });
  permitted({
    platform: "air-quality", method: "GET",
    url: "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=28.6&longitude=77.2",
  });
  permitted({
    platform: "news", method: "GET",
    url: "https://news.google.com/rss/search?q=air+quality+india+AQI&hl=en-IN",
  });
});

test(`[${ZONE}] a heavily commented query is not mistaken for a mutation`, () => {
  // This codebase's Shopify documents carry long `#` comments. If the word
  // "mutation" inside one were enough to refuse the call, the whole commerce
  // sync would fail and the guard would be deleted by whoever hit it.
  permitted({
    platform: "shopify", method: "POST",
    url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
    body: {
      query: `query Orders {
        # Deliberately NOT a mutation: this only reads. A mutation here would
        # change the store, and subscription would stream it.
        orders(first: 10) { nodes { id } }
      }`,
    },
  });
});

test(`[${ZONE}] no connector source contains a mutation or subscription at all`, () => {
  /*
   * Scanned as a keyword across the whole file, not inside documents that
   * happen to start with `query`.
   *
   * The earlier version collected `` `query ...` `` literals and checked those
   * for mutations — so adding a separate `` const CANCEL = `mutation ...` ``
   * was invisible to it. The right question is whether the word appears in the
   * code at all, because no read needs it.
   */
  for (const file of sourceFiles("lib/connectors")) {
    const source = code(file).replace(/#[^\n]*/g, " ");
    assert.ok(
      !/\bmutation\b/i.test(source),
      `${file} contains the word "mutation" in code; no read operation needs one`,
    );
    assert.ok(
      !/\bsubscription\b/i.test(source),
      `${file} contains the word "subscription" in code`,
    );
  }

  // And the documents that do exist are still queries, as a positive check.
  const shopify = code("lib/connectors/shopify.ts");
  const queries = [...shopify.matchAll(/`\s*query\s/g)];
  assert.ok(queries.length >= 2, `expected the GraphQL query documents, found ${queries.length}`);
});

// ===========================================================================
// Writes are refused
// ===========================================================================

test(`[${ZONE}] a GraphQL mutation is refused even on the permitted endpoint`, () => {
  // The case that matters most: Shopify serves queries and mutations from the
  // same URL, so only the document can tell them apart.
  refused({
    platform: "shopify", method: "POST",
    url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
    body: { query: "mutation { orderClose(input: {id: \"gid://shopify/Order/1\"}) { order { id } } }" },
  });
  refused({
    platform: "shopify", method: "POST",
    url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
    body: { query: "mutation refundCreate($input: RefundInput!) { refundCreate(input: $input) { refund { id } } }" },
  });
  // And a subscription, which streams changes rather than reading once.
  refused({
    platform: "shopify", method: "POST",
    url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
    body: { query: "subscription { orders { id } }" },
  });
  // A string body, as a hand-serialised request would send.
  refused({
    platform: "shopify", method: "POST",
    url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
    body: JSON.stringify({ query: "mutation { productUpdate(input: {}) { product { id } } }" }),
  });
});

test(`[${ZONE}] no verb but GET and POST is ever permitted`, () => {
  for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
    refused({
      platform: "shopify", method,
      url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
    });
  }
});

test(`[${ZONE}] the Shopify write endpoints the rule exists to prevent`, () => {
  const base = "https://airth-in.myshopify.com/admin/api/2025-07";
  for (const path of [
    "/orders.json", "/orders/123/cancel.json", "/orders/123/refunds.json",
    "/products/1.json", "/customers/1.json", "/inventory_levels/set.json",
    "/fulfillments.json", "/price_rules.json", "/discount_codes.json",
  ]) {
    refused({ platform: "shopify", method: "POST", url: `${base}${path}` });
    // By GET too: a write surface is refused however it is reached.
    refused({ platform: "shopify", method: "GET", url: `${base}${path}` });
  }
});

test(`[${ZONE}] writes on the other platforms are refused`, () => {
  refused({
    platform: "google-ads", method: "POST",
    url: "https://googleads.googleapis.com/v18/customers/123/campaignBudgets:mutate",
  });
  refused({
    platform: "meta", method: "POST",
    url: "https://graph.facebook.com/v21.0/act_1552613735163440/campaigns",
  });
  refused({
    platform: "meta", method: "POST",
    url: "https://graph.facebook.com/v21.0/act_1552613735163440/adsets?name=x",
  });
  refused({
    platform: "shiprocket", method: "POST",
    url: "https://apiv2.shiprocket.in/v1/external/orders/create/adhoc",
  });
  refused({
    platform: "shiprocket", method: "POST",
    url: "https://apiv2.shiprocket.in/v1/external/orders/cancel",
  });
  refused({
    platform: "ga4", method: "POST",
    url: "https://analyticsadmin.googleapis.com/v1beta/properties/123/dataStreams",
  });
});

test(`[${ZONE}] an unknown endpoint is refused, not waved through`, () => {
  // Fail closed. A genuinely new read is a one-line addition and a
  // conversation, which is the right cost for touching somebody else's system.
  refused({ platform: "shopify", method: "POST", url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql_admin.json" });
  refused({ platform: "meta", method: "GET", url: "https://graph.facebook.com/v21.0/me/accounts" });
  refused({ platform: "something-new", method: "GET", url: "https://example.com/data" });
  refused({ platform: "shopify", method: "GET", url: "https://evil.example.com/admin/api/2025-07/graphql.json" });
});

test(`[${ZONE}] the refusal explains itself and names the platform`, () => {
  // A generic denial gets worked around. This one has to say what it blocked
  // and what to do, or the next person will simply bypass it.
  try {
    assertReadOnly({
      platform: "shopify", method: "POST",
      url: "https://airth-in.myshopify.com/admin/api/2025-07/graphql.json",
      body: { query: "mutation { orderClose(input: {}) { order { id } } }" },
    });
    assert.fail("should have thrown");
  } catch (error) {
    assert.ok(error instanceof ExternalWriteBlockedError);
    assert.equal(error.platform, "shopify");
    assert.match(error.message, /declares a mutation/);
    assert.match(error.message, /read-only/);
    assert.match(error.message, /lib\/http\/read-only\.ts/, "it must say where to allow a real read");
    assert.match(error.message, /explicit authorisation/, "and that a write needs approval");
  }
});

// ===========================================================================
// The guard cannot be avoided
// ===========================================================================

test(`[${ZONE}] the one outbound fetch is guarded, before the retry and before the call`, () => {
  // The whole guarantee rests on there being one way out.
  // Comments stripped: `// assertReadOnly(options);` would otherwise satisfy
  // this while the guard did nothing, which is exactly what it did.
  const client = code("lib/http/client.ts");
  assert.match(client, /assertReadOnly\(options\);/, "the one client must call the guard");

  const guardAt = client.indexOf("assertReadOnly(options)");
  const fetchAt = client.indexOf("await fetch(url");
  const retryAt = client.search(/for \(let attempt\b|while \(attempt\b/);
  assert.ok(guardAt > 0 && fetchAt > guardAt, "the guard must precede the fetch");
  if (retryAt > 0) {
    assert.ok(guardAt < retryAt, "and precede the retry loop, so a blocked call is tried once");
  }
});

test(`[${ZONE}] no connector, sync or insight module holds its own HTTP client`, () => {
  // Enumerated from the tree, so a file added later is covered without anybody
  // remembering to update this test. A second client would route around the
  // guard entirely.
  const offenders: string[] = [];
  for (const dir of ["lib/connectors", "lib/sync", "lib/insights"]) {
    for (const file of sourceFiles(dir)) {
      const code = read(file)
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
      // `fetch(` anywhere outside the shared client is a second way out.
      if (/\bfetch\s*\(/.test(code)) offenders.push(file);
      if (/new XMLHttpRequest|require\(["\']https?["\']\)|from "node:https"/.test(code)) {
        offenders.push(`${file} (raw transport)`);
      }
    }
  }
  assert.deepEqual(
    offenders, [],
    `these must go through lib/http/client instead:\n  ${offenders.join("\n  ")}`,
  );
});

test(`[${ZONE}] the method type cannot widen without noticing`, () => {
  // Defence in depth: the guard refuses other verbs at runtime, and the type
  // stops them being written in the first place.
  const client = read("lib/http/client.ts");
  assert.match(client, /method\?: "GET" \| "POST";/, "RequestOptions must permit only two verbs");
});

// ===========================================================================
// The one deliberate exception: this application calling itself
// ===========================================================================

test(`[${ZONE}] only two server-side files may call fetch, and one calls home`, () => {
  /*
   * The rebuild's continuation needs an HTTP request, and that is a second
   * `fetch` in a codebase whose read-only guarantee rests on there being one.
   * So the exception is enumerated rather than tolerated.
   *
   * lib/http/client.ts    the only way out to an external platform, guarded
   * lib/api/self-call.ts  addressed to this deployment's own origin, nowhere else
   *
   * Browser code is excluded and checked separately below: a fetch in a React
   * hook runs in the reader's browser against this app's own relative paths,
   * which is a different thing entirely from a server reaching out to Shopify.
   */
  const allowed = new Set(["lib/http/client.ts", "lib/api/self-call.ts"]);
  const serverSide = [
    "lib/connectors", "lib/sync", "lib/insights", "lib/metrics", "lib/db",
    "lib/sources", "lib/config", "lib/api", "lib/http", "app/api",
  ];
  const offenders: string[] = [];
  for (const dir of serverSide) {
    for (const file of sourceFiles(dir)) {
      if (allowed.has(file)) continue;
      if (/\bfetch\s*\(/.test(code(file))) offenders.push(file);
    }
  }
  assert.deepEqual(offenders, [],
    `a new outbound fetch would route around the read-only guard:\n  ${offenders.join("\n  ")}`);

  // And both files must still exist with the fetch in them, or this test would
  // pass by having nothing to find.
  for (const file of allowed) {
    assert.match(code(file), /\bfetch\s*\(/, `${file} is the exception and must contain the fetch`);
  }
  // The server-side list must actually cover the server. A directory added
  // later and left off it would be scanned by nothing.
  for (const dir of ["lib/sync", "app/api"]) {
    assert.ok(sourceFiles(dir).length > 0, `${dir} must exist for this scan to mean anything`);
  }
});

test(`[${ZONE}] browser code fetches only this application's own paths`, () => {
  // A relative path cannot reach another origin, so these need no guard — but
  // an absolute URL in browser code would be a connector call made from the
  // reader's browser, with no guard anywhere near it.
  const offenders: string[] = [];
  for (const dir of ["lib/dashboard", "app/components", "app/hooks"]) {
    let files: string[] = [];
    try { files = sourceFilesAny(dir); } catch { continue; }
    for (const file of files) {
      const source = code(file);
      for (const match of source.matchAll(/\bfetch\s*\(\s*([`"'][^`"']*)/g)) {
        const target = match[1].slice(1);
        if (!target.startsWith("/")) offenders.push(`${file}: fetch(${match[1]}…)`);
      }
    }
  }
  assert.deepEqual(offenders, [],
    `browser code must call its own app, not an external platform:\n  ${offenders.join("\n  ")}`);
});

test(`[${ZONE}] the continuation cannot be aimed anywhere but this deployment`, async () => {
  const { selfOrigin } = await import("../lib/api/self-call.ts");
  const saved = {
    production: process.env.VERCEL_PROJECT_PRODUCTION_URL,
    deployment: process.env.VERCEL_URL,
  };
  try {
    // The environment wins, always. Taking the origin from the request would
    // be simpler and would be server-side request forgery: the continuation
    // carries CRON_SECRET in an Authorization header, and `Host` is a header
    // the caller controls.
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "dashboard.airth.in";
    process.env.VERCEL_URL = "deployment-abc.vercel.app";
    assert.equal(selfOrigin("https://attacker.example"), "https://dashboard.airth.in");

    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    assert.equal(selfOrigin("https://attacker.example"), "https://deployment-abc.vercel.app");

    // With no deployment variables, only a loopback origin is accepted — which
    // is development, where there is no Vercel variable to read and no way for
    // a Host header to point localhost at somebody else's server.
    delete process.env.VERCEL_URL;
    assert.equal(selfOrigin("http://localhost:3000"), "http://localhost:3000");
    assert.equal(selfOrigin("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
    for (const hostile of [
      "https://attacker.example",
      "https://localhost.attacker.example",
      "http://localhost.evil.com:3000",
      "http://127.0.0.1.attacker.example",
      "https://dashboard.airth.in",
      "http://localhost:3000/../../x",
    ]) {
      assert.equal(selfOrigin(hostile), null, `${hostile} must not be accepted as this deployment`);
    }
    assert.equal(selfOrigin(), null, "and with nothing at all, there is nowhere to call");
  } finally {
    if (saved.production === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    else process.env.VERCEL_PROJECT_PRODUCTION_URL = saved.production;
    if (saved.deployment === undefined) delete process.env.VERCEL_URL;
    else process.env.VERCEL_URL = saved.deployment;
  }
});

test(`[${ZONE}] the continuation only ever calls the rebuild worker`, async () => {
  const { continueRebuild } = await import("../lib/api/self-call.ts");
  const saved = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const savedSecret = process.env.CRON_SECRET;
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof globalThis.fetch;
  try {
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "dashboard.airth.in";
    process.env.CRON_SECRET = "test-secret";

    await continueRebuild();
    assert.deepEqual(urls, ["https://dashboard.airth.in/api/admin/rebuild/tick"]);

    // A path from anywhere but this module's own constant is refused, so the
    // continuation cannot be turned into a general-purpose request maker.
    urls.length = 0;
    const refusedPath = await continueRebuild({ path: "/api/admin/backfill" });
    assert.equal(refusedPath.attempted, false);
    assert.deepEqual(urls, [], "and nothing is sent");

    // Without a secret it does not call at all, rather than calling
    // unauthenticated and being refused by the worker.
    delete process.env.CRON_SECRET;
    const noSecret = await continueRebuild();
    assert.equal(noSecret.attempted, false);
    assert.match((noSecret as { why: string }).why, /CRON_SECRET/);
    assert.deepEqual(urls, []);
  } finally {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    else process.env.VERCEL_PROJECT_PRODUCTION_URL = saved;
    if (savedSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = savedSecret;
  }
});

test(`[${ZONE}] the rebuild reaches Shopify only through the guarded client`, () => {
  // The rebuild is new, writes history, and runs unattended on a schedule —
  // which is the combination the read-only rule exists for. It dispatches by
  // name through one registry, and every function in that registry is a sync
  // that goes out through lib/http/client.
  const registry = code("lib/sync/registry.ts");
  for (const connector of ["syncCommerce", "syncAnalytics", "syncAds", "syncAirQuality"]) {
    assert.match(registry, new RegExp(`import \\{ ${connector} \\} from`),
      `${connector} must come from the sync layer, not be re-implemented`);
  }
  assert.ok(!/\bfetch\s*\(/.test(registry), "the registry must not fetch anything itself");

  const worker = code("lib/sync/rebuild-worker.ts");
  assert.ok(!/\bfetch\s*\(/.test(worker), "nor the worker");
  assert.match(worker, /CONNECTORS\[connector\]\(start, end, options\)/,
    "the worker must call the registry's function rather than build a request");
});
