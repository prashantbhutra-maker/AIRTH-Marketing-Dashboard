#!/usr/bin/env node
/**
 * Tests every configured platform credential and reports what actually works.
 *
 * Each check makes the smallest real API call that proves authentication —
 * never a full sync. Run it after adding keys, before trusting a sync, and
 * whenever a connector goes red on the Data health screen.
 *
 * Secrets are never printed. Failures show the provider's own error message,
 * which is usually specific enough to act on.
 *
 *   npm run test-connections
 */

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createSign } from "node:crypto";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const envPath = join(root, ".env.local");

if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}

const env = (name) => {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : null;
};

const GREEN = "[32m", RED = "[31m", GREY = "[90m", DIM = "[2m", RESET = "[0m";
const ok = (message) => ({ state: "ok", message });
const fail = (message) => ({ state: "fail", message });
const skip = (message) => ({ state: "skip", message });

/** Truncates a provider error so one verbose response cannot flood the output. */
const brief = (value, limit = 150) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

async function timed(work) {
  const started = Date.now();
  try {
    const result = await work();
    return { ...result, ms: Date.now() - started };
  } catch (error) {
    return { ...fail(error instanceof Error ? error.message : String(error)), ms: Date.now() - started };
  }
}

// ── Database ────────────────────────────────────────────────────────────────

async function checkDatabase() {
  if (!env("DATABASE_URL")) return skip("DATABASE_URL not set");
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(env("DATABASE_URL"));
  const rows = await sql`
    SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`;
  const count = rows[0].n;
  return count >= 12
    ? ok(`${count} tables present`)
    : fail(`only ${count} tables — run: npm run db:migrate`);
}

// ── Shiprocket ──────────────────────────────────────────────────────────────

async function checkShiprocket() {
  if (!env("SHIPROCKET_API_EMAIL") || !env("SHIPROCKET_API_PASSWORD")) {
    return skip("SHIPROCKET_API_EMAIL / _PASSWORD not set");
  }
  const response = await fetch("https://apiv2.shiprocket.in/v1/external/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: env("SHIPROCKET_API_EMAIL"), password: env("SHIPROCKET_API_PASSWORD") }),
  });
  const body = await response.json().catch(() => ({}));
  if (!body.token) return fail(brief(body.message || `HTTP ${response.status}`));

  // Prove the token can actually read orders, not just that login succeeded.
  const orders = await fetch("https://apiv2.shiprocket.in/v1/external/orders?per_page=1", {
    headers: { authorization: `Bearer ${body.token}` },
  });
  if (!orders.ok) return fail(`authenticated, but reading orders returned HTTP ${orders.status}`);
  return ok("authenticated, orders readable");
}

// ── Shopify ─────────────────────────────────────────────────────────────────

async function checkShopify() {
  const domain = env("SHOPIFY_STORE_DOMAIN");
  if (!domain) return skip("SHOPIFY_STORE_DOMAIN not set");

  let token = env("SHOPIFY_ADMIN_ACCESS_TOKEN");
  if (!token) {
    if (!env("SHOPIFY_CLIENT_ID") || !env("SHOPIFY_CLIENT_SECRET")) {
      return skip("no SHOPIFY_ADMIN_ACCESS_TOKEN and no CLIENT_ID/SECRET pair");
    }
    const auth = await fetch(`https://${domain}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: env("SHOPIFY_CLIENT_ID"),
        client_secret: env("SHOPIFY_CLIENT_SECRET"),
      }).toString(),
    });
    const authBody = await auth.json().catch(() => ({}));
    if (!authBody.access_token) return fail(brief(authBody.error_description || authBody.error || `HTTP ${auth.status}`));
    token = authBody.access_token;
  }

  const shop = await fetch(`https://${domain}/admin/api/2025-07/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query: "{ shop { name currencyCode } orders(first:1){ nodes { id } } }" }),
  });
  const body = await shop.json().catch(() => ({}));
  if (body.errors) return fail(brief(body.errors.map((e) => e.message).join("; ")));
  const name = body.data?.shop?.name;
  if (!name) return fail("authenticated but the shop query returned nothing — check read_orders scope");
  return ok(`${name} (${body.data.shop.currencyCode}), orders readable`);
}

// ── Meta ────────────────────────────────────────────────────────────────────

async function checkMeta() {
  const token = env("META_ACCESS_TOKEN");
  const accounts = env("META_AD_ACCOUNT_IDS");
  if (!token || !accounts) return skip("META_ACCESS_TOKEN / META_AD_ACCOUNT_IDS not set");

  const first = accounts.split(",").map((v) => v.replace(/\D/g, "")).filter(Boolean)[0];
  if (!first) return fail("META_AD_ACCOUNT_IDS contains no usable numeric ID");

  const response = await fetch(
    `https://graph.facebook.com/v25.0/act_${first}?fields=name,currency,account_status&access_token=${encodeURIComponent(token)}`,
  );
  const body = await response.json().catch(() => ({}));
  if (body.error) return fail(brief(body.error.error_user_msg || body.error.message));
  return ok(`${body.name} (${body.currency})`);
}

// ── Google (shared token helpers) ───────────────────────────────────────────

async function googleServiceAccountToken(scope) {
  const email = env("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const rawKey = env("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY");
  if (!email || !rawKey) throw new Error("service account email or private key missing");

  const key = rawKey.includes("\\n") ? rawKey.replace(/\\n/g, "\n") : rawKey;
  const b64 = (input) => Buffer.from(input).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64(JSON.stringify({ iss: email, scope, aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const assertion = `${header}.${claims}.${b64(signer.sign(key))}`;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  const body = await response.json().catch(() => ({}));
  if (!body.access_token) throw new Error(brief(body.error_description || body.error || "no token returned"));
  return body.access_token;
}

async function checkGA4() {
  const property = env("GA4_PROPERTY_ID");
  if (!property || !env("GOOGLE_SERVICE_ACCOUNT_EMAIL")) return skip("GA4_PROPERTY_ID / service account not set");

  const token = await googleServiceAccountToken("https://www.googleapis.com/auth/analytics.readonly");
  const response = await fetch(
    `https://analyticsdata.googleapis.com/v1beta/properties/${property.replace(/^properties\//, "")}:runReport`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
        metrics: [{ name: "sessions" }],
      }),
    },
  );
  const body = await response.json().catch(() => ({}));
  if (body.error) {
    const message = body.error.message ?? "";
    if (/permission|caller does not have/i.test(message)) {
      return fail("authenticated, but no access to this property. Add the service account email as a Viewer in GA4 → Admin → Property Access Management");
    }
    return fail(brief(message));
  }
  const sessions = body.rows?.[0]?.metricValues?.[0]?.value ?? "0";
  return ok(`property reachable, ${Number(sessions).toLocaleString("en-IN")} sessions in last 7 days`);
}

async function checkGoogleAds() {
  const needed = ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_CUSTOMER_ID"];
  const missing = needed.filter((name) => !env(name));
  if (missing.length) return skip(`missing ${missing.join(", ")}`);

  const auth = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env("GOOGLE_ADS_CLIENT_ID"),
      client_secret: env("GOOGLE_ADS_CLIENT_SECRET"),
      refresh_token: env("GOOGLE_ADS_REFRESH_TOKEN"),
    }).toString(),
  });
  const authBody = await auth.json().catch(() => ({}));
  if (!authBody.access_token) {
    return fail(`${brief(authBody.error_description || authBody.error)} — re-run: npm run google-ads-auth`);
  }

  const customer = env("GOOGLE_ADS_CUSTOMER_ID").replace(/\D/g, "");
  const headers = {
    authorization: `Bearer ${authBody.access_token}`,
    "developer-token": env("GOOGLE_ADS_DEVELOPER_TOKEN"),
    "content-type": "application/json",
  };
  const manager = env("GOOGLE_ADS_LOGIN_CUSTOMER_ID");
  if (manager) headers["login-customer-id"] = manager.replace(/\D/g, "");

  const response = await fetch(`https://googleads.googleapis.com/v18/customers/${customer}/googleAds:search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: "SELECT customer.id, customer.descriptive_name, customer.currency_code FROM customer LIMIT 1" }),
  });
  const body = await response.json().catch(() => ({}));
  const error = Array.isArray(body) ? body[0]?.error : body.error;
  if (error) {
    const message = error.message ?? "";
    if (/developer token/i.test(message)) return fail("developer token not approved for production access yet");
    return fail(brief(message));
  }
  const info = body.results?.[0]?.customer;
  return ok(info?.descriptiveName ? `${info.descriptiveName} (${info.currencyCode})` : `account ${customer} reachable`);
}

// ── Run ─────────────────────────────────────────────────────────────────────

const checks = [
  ["Database", checkDatabase],
  ["Shiprocket", checkShiprocket],
  ["Shopify", checkShopify],
  ["Meta Ads", checkMeta],
  ["GA4", checkGA4],
  ["Google Ads", checkGoogleAds],
];

console.log(`\n  Testing connections${GREY} — reading .env.local${RESET}\n`);

let failures = 0;
for (const [name, check] of checks) {
  const result = await timed(check);
  const icon = result.state === "ok" ? `${GREEN}✓${RESET}` : result.state === "fail" ? `${RED}✗${RESET}` : `${GREY}·${RESET}`;
  const timing = result.state === "skip" ? "" : `${DIM} ${result.ms}ms${RESET}`;
  console.log(`  ${icon} ${name.padEnd(13)} ${result.message}${timing}`);
  if (result.state === "fail") failures++;
}

console.log(
  failures
    ? `\n  ${RED}${failures} connection${failures === 1 ? "" : "s"} failing.${RESET} Fix these before running a sync.\n`
    : `\n  ${GREEN}All configured connections working.${RESET}${GREY} A dot means not configured yet.${RESET}\n`,
);
process.exit(failures ? 1 : 0);
