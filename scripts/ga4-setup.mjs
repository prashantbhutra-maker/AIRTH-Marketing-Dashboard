#!/usr/bin/env node
/**
 * Turns a downloaded Google service account JSON key into working GA4 config.
 *
 * The private key is a multi-line PEM block, and an env file holds one line per
 * value. Flattening it by hand is the single most common way this setup fails,
 * and the resulting error ("invalid key") says nothing useful. This does the
 * conversion, writes .env.local, and then proves the credentials actually reach
 * the property — including the permission step that fails silently.
 *
 *   npm run ga4-setup -- ~/Downloads/your-key.json 123456789
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createSign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const envPath = join(root, ".env.local");

const [keyPathArg, propertyArg] = process.argv.slice(2);

if (!keyPathArg) {
  console.error(`
  Usage:  npm run ga4-setup -- <path-to-service-account.json> [GA4 property id]

  The JSON key comes from Cloud Console -> IAM -> Service Accounts -> Keys.
  The property id is in GA4 -> Admin -> Property Settings (digits only).
`);
  process.exit(1);
}

const keyPath = resolve(keyPathArg.replace(/^~/, process.env.HOME ?? "~"));
if (!existsSync(keyPath)) {
  console.error(`\n  No file at ${keyPath}\n`);
  process.exit(1);
}

let key;
try {
  key = JSON.parse(readFileSync(keyPath, "utf8"));
} catch {
  console.error("\n  That file is not valid JSON. Download the key again, choosing JSON.\n");
  process.exit(1);
}

if (key.type !== "service_account" || !key.client_email || !key.private_key) {
  console.error(`
  That JSON does not look like a service account key.

  Expected fields: type = "service_account", client_email, private_key.
  If you downloaded an OAuth client instead, get a service account key from
  Cloud Console -> IAM & Admin -> Service Accounts -> your account -> Keys.
`);
  process.exit(1);
}

const email = key.client_email;
// Env files are one line per value, so real newlines become the two characters
// backslash-n. The app converts them back before signing.
const flatKey = key.private_key.replace(/\n/g, "\\n");

const rl = createInterface({ input: process.stdin, output: process.stdout });
let propertyId = (propertyArg ?? "").replace(/\D/g, "");
if (!propertyId) {
  propertyId = (await rl.question("  GA4 property id (digits only, from GA4 -> Admin -> Property Settings): ")).replace(/\D/g, "");
}

if (!propertyId) {
  console.error("\n  A property id is required.\n");
  rl.close();
  process.exit(1);
}

console.log(`
  Service account : ${email}
  Project         : ${key.project_id ?? "(unknown)"}
  GA4 property    : ${propertyId}
`);

// --- prove it works before writing anything -------------------------------

console.log("  Checking the credentials reach that property...\n");

const b64 = (input) => Buffer.from(input).toString("base64url");
const iat = Math.floor(Date.now() / 1000);
const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
const claims = b64(
  JSON.stringify({
    iss: email,
    scope: "https://www.googleapis.com/auth/analytics.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat,
    exp: iat + 3600,
  }),
);
const signer = createSign("RSA-SHA256");
signer.update(`${header}.${claims}`);
const assertion = `${header}.${claims}.${b64(signer.sign(key.private_key))}`;

const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  }).toString(),
});
const tokenBody = await tokenResponse.json().catch(() => ({}));

if (!tokenBody.access_token) {
  console.error(`  Authentication failed: ${tokenBody.error_description || tokenBody.error || "no token"}

  Usually means the Google Analytics Data API is not enabled on this project.
  Enable it at: console.cloud.google.com/apis/library/analyticsdata.googleapis.com
`);
  rl.close();
  process.exit(1);
}

console.log("  Google accepted the key.");

const report = await fetch(
  `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`,
  {
    method: "POST",
    headers: { authorization: `Bearer ${tokenBody.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({
      dateRanges: [{ startDate: "28daysAgo", endDate: "yesterday" }],
      metrics: [{ name: "sessions" }],
    }),
  },
);
const reportBody = await report.json().catch(() => ({}));

if (reportBody.error) {
  const message = reportBody.error.message ?? "";
  if (/permission|caller does not have|PERMISSION_DENIED/i.test(message)) {
    console.error(`
  The key works, but it has no access to property ${propertyId}.

  This is the step almost everyone misses. In GA4 (not Cloud Console):

    Admin -> Property access management -> +  -> Add users
    Email : ${email}
    Role  : Viewer
    Uncheck "Notify new users by email" (it is a robot)

  Then run this command again. Nothing has been written.
`);
  } else {
    console.error(`\n  GA4 rejected the request: ${message}\n`);
  }
  rl.close();
  process.exit(1);
}

const sessions = Number(reportBody.rows?.[0]?.metricValues?.[0]?.value ?? 0);
console.log(`  Property reachable: ${sessions.toLocaleString("en-IN")} sessions in the last 28 days.\n`);

if (sessions === 0) {
  console.log("  Note: zero sessions. Access works, but check this is the right property.\n");
}

// --- write .env.local -----------------------------------------------------

/**
 * Confirms before writing.
 *
 * Falls through to yes when there is no terminal to ask — piped input or CI.
 * Asking a closed stdin throws, which previously crashed the script *after* it
 * had already proved the credentials work, which is the worst possible moment.
 */
async function confirmWrite() {
  if (process.argv.includes("--yes")) return true;
  if (!process.stdin.isTTY) return true;
  try {
    const reply = await rl.question("  Write these three values into .env.local? [Y/n] ");
    return !reply.trim() || reply.trim().toLowerCase().startsWith("y");
  } catch {
    return true;
  }
}

const proceed = await confirmWrite();
rl.close();

if (!proceed) {
  console.log(`
  Nothing written. To do it by hand, add:

  GA4_PROPERTY_ID=${propertyId}
  GOOGLE_SERVICE_ACCOUNT_EMAIL=${email}
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY=${flatKey.slice(0, 40)}...(truncated)
`);
  process.exit(0);
}

let env = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
const upsert = (name, value) => {
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  env = pattern.test(env) ? env.replace(pattern, line) : `${env.replace(/\s*$/, "")}\n${line}\n`;
};

upsert("GA4_PROPERTY_ID", propertyId);
upsert("GOOGLE_SERVICE_ACCOUNT_EMAIL", email);
upsert("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY", flatKey);
writeFileSync(envPath, env);

console.log(`
  Written to .env.local.

  Next:
    npm run test-connections          confirm it still passes
    Add the same three values in Vercel -> Settings -> Environment Variables

  For Vercel, the private key must keep its backslash-n sequences exactly as
  they appear in .env.local. Copy the whole line, including them.

  The JSON key file at ${keyPath} is no longer needed. Delete it once the
  values are in Vercel — it is a working credential for as long as it exists.
`);
