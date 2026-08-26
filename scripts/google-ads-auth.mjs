#!/usr/bin/env node
/**
 * Obtains a Google Ads refresh token.
 *
 * Google Ads has no service-account path without domain-wide delegation, so it
 * needs a token minted by a real person consenting once. That is a browser
 * round trip, which is why this exists rather than a documented curl command.
 *
 * Everything happens on your machine: the consent page is Google's own, the
 * redirect comes back to a local server that exits immediately afterwards, and
 * the token is printed to your terminal. Nothing is transmitted anywhere else.
 *
 *   npm run google-ads-auth
 */

import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { exec } from "node:child_process";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8976;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;
const SCOPE = "https://www.googleapis.com/auth/adwords";

// Load .env.local so the client ID/secret can be picked up if already set.
const envPath = join(root, ".env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}

const rl = createInterface({ input: process.stdin, output: process.stdout });

async function ask(question, existing) {
  if (existing) {
    // Show only enough to confirm it is the right value, never the whole secret.
    const preview = existing.length > 12 ? `${existing.slice(0, 6)}…${existing.slice(-4)}` : "set";
    const answer = await rl.question(`${question}\n  Found in .env.local (${preview}). Use it? [Y/n] `);
    if (!answer.trim() || answer.trim().toLowerCase().startsWith("y")) return existing;
  }
  return (await rl.question(`${question}\n  > `)).trim();
}

console.log(`
────────────────────────────────────────────────────────────────
 Google Ads refresh token
────────────────────────────────────────────────────────────────

 Before starting, your OAuth client must allow this redirect URI:

   ${REDIRECT_URI}

 Add it at: console.cloud.google.com
   → APIs & Services → Credentials → your OAuth 2.0 Client ID
   → Authorised redirect URIs → ADD URI → SAVE

 Google can take a minute to apply that change.
`);

const clientId = await ask("OAuth client ID:", process.env.GOOGLE_ADS_CLIENT_ID);
const clientSecret = await ask("OAuth client secret:", process.env.GOOGLE_ADS_CLIENT_SECRET);

if (!clientId || !clientSecret) {
  console.error("\nBoth a client ID and secret are required. Nothing was changed.");
  rl.close();
  process.exit(1);
}

const authUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?" +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPE,
    // offline + consent together are what actually produce a refresh token.
    // Without prompt=consent, Google returns only an access token on repeat runs.
    access_type: "offline",
    prompt: "consent",
  }).toString();

console.log(`
 Opening Google's consent page in your browser.
 Sign in as the account that can access Google Ads, and approve.

 If it does not open, paste this URL yourself:

 ${authUrl}
`);

exec(`open "${authUrl}"`);

/** Waits for Google to redirect back with the authorisation code. */
const code = await new Promise((resolve, reject) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, `http://localhost:${PORT}`);
    if (url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }

    const error = url.searchParams.get("error");
    const authCode = url.searchParams.get("code");

    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(
      `<html><body style="font-family:system-ui;padding:3rem;background:#0d0f10;color:#e8edeb">
         <h1 style="font-weight:600">${error ? "Authorisation failed" : "Done"}</h1>
         <p style="color:#8f9996">${error ? error : "You can close this tab and return to your terminal."}</p>
       </body></html>`,
    );

    server.close();
    if (error) reject(new Error(`Google returned: ${error}`));
    else if (authCode) resolve(authCode);
    else reject(new Error("Google redirected without an authorisation code."));
  });

  server.listen(PORT, () => console.log(` Waiting for approval on ${REDIRECT_URI} …\n`));

  // Do not leave a server listening forever if the browser step is abandoned.
  setTimeout(() => {
    server.close();
    reject(new Error("Timed out after 5 minutes waiting for approval."));
  }, 300_000).unref();
});

const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: REDIRECT_URI,
    grant_type: "authorization_code",
  }).toString(),
});

const tokens = await tokenResponse.json();
rl.close();

if (!tokens.refresh_token) {
  console.error(`
 No refresh token returned.

 ${tokens.error_description || tokens.error || "Unknown error."}

 The usual cause is that this Google account has already granted access to this
 OAuth client, so Google reissued only an access token. Revoke it at
 myaccount.google.com/permissions and run this again.
`);
  process.exit(1);
}

console.log(`
────────────────────────────────────────────────────────────────
 Success. Add this to Vercel and to .env.local:

 GOOGLE_ADS_REFRESH_TOKEN=${tokens.refresh_token}

────────────────────────────────────────────────────────────────

 This token does not expire on a timer, but Google revokes it if it goes
 six months unused or if the account password changes. Re-run this command
 if Google Ads suddenly stops syncing.

 Treat it like a password: it is not needed anywhere except Vercel and
 your local .env.local.
`);
