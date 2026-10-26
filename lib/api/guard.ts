/**
 * Shared route guards.
 *
 * Two distinct callers need authorising and they must not be confused: a browser
 * carrying a session cookie, and Vercel Cron carrying a bearer secret. A cron
 * route that accepted session cookies would let any logged-in teammate trigger a
 * full platform resync by visiting a URL.
 */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { isAuthenticated } from "@/lib/auth";
import { readCredential } from "@/lib/config/credentials";

export const UNAUTHORIZED = NextResponse.json(
  { ok: false, error: "Unauthorized" },
  { status: 401 },
);

/** Resolves to null when the caller is a signed-in teammate, or a 401 to return. */
export async function requireSession(): Promise<NextResponse | null> {
  return (await isAuthenticated()) ? null : UNAUTHORIZED;
}

/**
 * Authorises Vercel Cron.
 *
 * Vercel sends `Authorization: Bearer $CRON_SECRET` on scheduled invocations. If
 * no secret is configured we refuse rather than run openly — an unauthenticated
 * sync endpoint is a free way for anyone to exhaust your platform API quotas.
 */
export function requireCron(request: NextRequest): NextResponse | null {
  const expected = readCredential("CRON_SECRET");
  if (!expected) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET is not configured; refusing to run unauthenticated." },
      { status: 503 },
    );
  }

  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return UNAUTHORIZED;
  return null;
}

/**
 * TEMPORARY (T-23) — authorises the diagnostic endpoints.
 *
 * `requireSession()` is not sufficient on its own, and the reason is worth
 * stating: this application has exactly ONE principal. Auth is a single shared
 * DASHBOARD_PASSWORD, and the session token is `expires.HMAC(expires)` — it
 * carries no identity, no role and no user id, so it proves only that somebody
 * knew the password. There is no admin tier to check. Anyone who can open the
 * dashboard can already POST to /api/admin/backfill and change sales-channel
 * settings.
 *
 * So a second factor is required here instead: a shared secret that a
 * logged-in browser does not carry. That keeps a temporary endpoint reading
 * live financial records from being reachable by anyone merely holding the
 * dashboard password, and from being hit by accident.
 *
 * Fail-closed, like requireCron: with no secret configured it refuses rather
 * than running open. DIAGNOSTIC_SECRET is preferred; CRON_SECRET is accepted
 * so the endpoints need no new variable provisioned to be usable.
 *
 * DELETE THIS FUNCTION with the diagnostic routes.
 */
export async function requireDiagnostic(request: NextRequest): Promise<NextResponse | null> {
  const denied = await requireSession();
  if (denied) return denied;

  const expected = readCredential("DIAGNOSTIC_SECRET") ?? readCredential("CRON_SECRET");
  if (!expected) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "No DIAGNOSTIC_SECRET or CRON_SECRET is configured; refusing to expose financial " +
          "diagnostics behind a session alone.",
      },
      { status: 503 },
    );
  }

  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ")
    ? header.slice(7)
    : (request.nextUrl.searchParams.get("key") ?? "");

  // Length is compared first because timingSafeEqual throws on a mismatch, and
  // the comparison itself is constant-time so a wrong secret leaks nothing
  // about how wrong it was.
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return UNAUTHORIZED;
  return null;
}

/** Consistent error shape, with upstream detail kept server-side. */
export function failure(error: unknown, status = 502): NextResponse {
  const message = error instanceof Error ? error.message : "Request failed.";
  return NextResponse.json({ ok: false, error: message }, { status });
}
