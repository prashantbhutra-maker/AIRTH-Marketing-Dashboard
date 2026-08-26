/**
 * Google OAuth for the GA4 and Google Ads connectors.
 *
 * Inside Apps Script, GA4 and Google Ads authenticate implicitly as the script
 * owner. Outside it there is no ambient identity, so the two APIs need real
 * credentials, and they need different ones:
 *
 *   - GA4        : a service account, signing its own JWT (no user involved)
 *   - Google Ads : a user refresh token, because Ads has no service-account path
 *                  without domain-wide delegation
 *
 * Both end at the same place — a short-lived bearer token — so both are cached
 * the same way. Tokens last an hour; re-minting one per request would add a
 * round trip to every sync.
 */

import { createSign } from "node:crypto";
import { requestJson } from "@/lib/http/client";
import { readCredential, requireCredential } from "@/lib/config/credentials";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** Refresh a minute early so a token cannot expire mid-flight. */
const EXPIRY_MARGIN_MS = 60_000;

type CachedToken = { token: string; expiresAt: number };

const store = globalThis as typeof globalThis & {
  __airthGoogleTokens?: Map<string, CachedToken>;
};

function cache(): Map<string, CachedToken> {
  store.__airthGoogleTokens ??= new Map();
  return store.__airthGoogleTokens;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Service-account private keys are stored in env with literal \n sequences,
 * because Vercel's editor cannot hold real newlines in a single-line value.
 * Passing that to the signer verbatim yields an unhelpful "invalid key" error.
 */
function normalisePrivateKey(key: string): string {
  return key.includes("\\n") ? key.replace(/\\n/g, "\n") : key;
}

type TokenResponse = { access_token?: string; expires_in?: number; error_description?: string; error?: string };

/**
 * Mints a service-account token by signing a JWT assertion.
 *
 * Implemented directly rather than via googleapis: that package pulls in a large
 * dependency tree for what is one signature and one POST, and bundle size is
 * execution time in a serverless function.
 */
export async function getServiceAccountToken(scope: string): Promise<string> {
  const key = `sa:${scope}`;
  const cached = cache().get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const email = requireCredential("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = normalisePrivateKey(requireCredential("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY"));

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: email,
      scope,
      aud: TOKEN_URL,
      iat: issuedAt,
      exp: issuedAt + 3600,
    }),
  );

  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = base64url(signer.sign(privateKey));
  const assertion = `${header}.${claims}.${signature}`;

  const body = await requestJson<TokenResponse>({
    platform: "google-auth",
    url: TOKEN_URL,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
    timeoutMs: 10_000,
  });

  if (!body.access_token) {
    throw new Error(
      `Google service account auth failed: ${body.error_description || body.error || "no token returned"}`,
    );
  }

  cache().set(key, {
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 - EXPIRY_MARGIN_MS,
  });
  return body.access_token;
}

/** Exchanges the stored refresh token for an access token (Google Ads). */
export async function getRefreshTokenAccess(): Promise<string> {
  const cached = cache().get("refresh");
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const body = await requestJson<TokenResponse>({
    platform: "google-auth",
    url: TOKEN_URL,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: requireCredential("GOOGLE_ADS_CLIENT_ID"),
      client_secret: requireCredential("GOOGLE_ADS_CLIENT_SECRET"),
      refresh_token: requireCredential("GOOGLE_ADS_REFRESH_TOKEN"),
    }).toString(),
    timeoutMs: 10_000,
  });

  if (!body.access_token) {
    throw new Error(
      `Google Ads auth failed: ${body.error_description || body.error || "no token returned"}. ` +
        "A refresh token is revoked if unused for six months or if the account password changes — " +
        "re-run: npm run google-ads-auth",
    );
  }

  cache().set("refresh", {
    token: body.access_token,
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 - EXPIRY_MARGIN_MS,
  });
  return body.access_token;
}

export function ga4Configured(): boolean {
  return (
    readCredential("GA4_PROPERTY_ID") !== null &&
    readCredential("GOOGLE_SERVICE_ACCOUNT_EMAIL") !== null &&
    readCredential("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY") !== null
  );
}

export function googleAdsConfigured(): boolean {
  return (
    readCredential("GOOGLE_ADS_DEVELOPER_TOKEN") !== null &&
    readCredential("GOOGLE_ADS_CLIENT_ID") !== null &&
    readCredential("GOOGLE_ADS_CLIENT_SECRET") !== null &&
    readCredential("GOOGLE_ADS_REFRESH_TOKEN") !== null &&
    readCredential("GOOGLE_ADS_CUSTOMER_ID") !== null
  );
}
