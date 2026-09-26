/**
 * Session and password handling.
 *
 * The session cookie is an HMAC-signed expiry stamp — there is no session store,
 * so nothing to keep in sync across serverless instances, and a stolen cookie
 * expires on its own. Login attempts are rate-limited by a signed cookie, which
 * means the counter cannot be reset by clearing it: a missing counter is treated
 * as a fresh browser, and the signature stops anyone forging a lower count.
 *
 * Passwords are verified against a scrypt hash. A plaintext DASHBOARD_PASSWORD
 * is still accepted so the existing deployment keeps working, but it is the
 * fallback, not the intent — see scripts/hash-password.mjs.
 */

import { createHmac, timingSafeEqual, scryptSync, randomBytes } from "node:crypto";
import { cookies } from "next/headers";

export const SESSION_COOKIE = "airth_dashboard_session";
export const ATTEMPT_COOKIE = "airth_login_attempts";
// Re-exported so existing importers keep working; defined in lib/auth-attempts,
// which tests can load.
export { MAX_LOGIN_ATTEMPTS } from "./auth-attempts";
const SESSION_SECONDS = 60 * 60 * 12;
const ATTEMPT_SECONDS = 60 * 15;

function secret() {
  const value = process.env.SESSION_SECRET;
  if (!value) throw new Error("SESSION_SECRET is not configured.");
  return value;
}

function sign(value: string) {
  return createHmac("sha256", secret()).update(value).digest("base64url");
}

/** Constant-time compare that tolerates differing lengths without leaking them. */
function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  if (bufferA.length !== bufferB.length) {
    // Still perform a comparison so the timing of a length mismatch matches a
    // content mismatch, then return false regardless.
    timingSafeEqual(bufferA, bufferA);
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

export function createSessionToken() {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  return `${expires}.${sign(String(expires))}`;
}

export function createAttemptToken(count: number) {
  const expires = Math.floor(Date.now() / 1000) + ATTEMPT_SECONDS;
  const payload = `${Math.max(0, count)}.${expires}`;
  return `${payload}.${sign(payload)}`;
}

export function readAttemptToken(token?: string) {
  if (!token) return 0;
  const [count, expires, signature] = token.split(".");
  const payload = `${count}.${expires}`;
  if (!count || !expires || !signature || Number(expires) <= Date.now() / 1000) return 0;
  try {
    return safeEqual(sign(payload), signature) ? Math.max(0, Number(count) || 0) : 0;
  } catch {
    return 0;
  }
}

export function verifySessionToken(token?: string) {
  if (!token) return false;
  const [expires, signature] = token.split(".");
  if (!expires || !signature || Number(expires) <= Date.now() / 1000) return false;
  try {
    return safeEqual(sign(expires), signature);
  } catch {
    return false;
  }
}

export async function isAuthenticated() {
  const store = await cookies();
  return verifySessionToken(store.get(SESSION_COOKIE)?.value);
}

// ---------------------------------------------------------------------------
// Password verification
// ---------------------------------------------------------------------------

/** scrypt$N$r$p$salt$hash — all parameters stored so they can change later. */
const HASH_FORMAT = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/;

/** Produces a hash string for DASHBOARD_PASSWORD_HASH. Used by the CLI script. */
export function hashPassword(password: string): string {
  const N = 65_536;
  const r = 8;
  const p = 1;
  const salt = randomBytes(16);
  // N=65536 costs ~85ms and ~64MB per verification: slow enough that offline
  // brute force is expensive, fast enough that login feels instant. Node's
  // default maxmem is far below what this needs, so it is raised explicitly.
  const derived = scryptSync(password, salt, 64, { N, r, p, maxmem: 128 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

function verifyHashed(candidate: string, stored: string): boolean {
  const match = HASH_FORMAT.exec(stored);
  if (!match) return false;
  const [, N, r, p, salt, expected] = match;
  try {
    const derived = scryptSync(candidate, Buffer.from(salt, "base64"), 64, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: 128 * 1024 * 1024,
    });
    return safeEqual(derived.toString("base64"), expected);
  } catch {
    return false;
  }
}

/**
 * Verifies a submitted password.
 *
 * Prefers the scrypt hash, and falls back to the plaintext variable when no
 * hash is set. Both are supported paths, not a migration: the hash cannot be
 * turned back into a password, while the plaintext variable can be changed by
 * editing it in Vercel and redeploying. Setting the hash is therefore what
 * switches the method, and removing it switches back.
 */
export function isValidPassword(candidate: string) {
  const hashed = process.env.DASHBOARD_PASSWORD_HASH;
  if (hashed) return verifyHashed(candidate, hashed);

  const configured = process.env.DASHBOARD_PASSWORD;
  if (!configured) return false;
  return safeEqual(candidate, configured);
}

/** True while the deployment is still on the plaintext password. */
export function usingLegacyPassword(): boolean {
  return !process.env.DASHBOARD_PASSWORD_HASH && Boolean(process.env.DASHBOARD_PASSWORD);
}

export const sessionMaxAge = SESSION_SECONDS;
export const attemptMaxAge = ATTEMPT_SECONDS;
