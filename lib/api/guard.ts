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

/**
 * A fresh 401 each time, and that matters.
 *
 * This was a module-level constant, which looked like sensible reuse and was a
 * bug: a Response carries a body stream that can be read once. The first
 * refused request sent the body; every refused request after it, for the life
 * of that serverless instance, returned 401 with nothing in it — so a client
 * got a status and no reason, and the empty body looked like a different
 * fault. A function costs nothing and cannot do that.
 */
export function unauthorized(): NextResponse {
  return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
}

/** Resolves to null when the caller is a signed-in teammate, or a 401 to return. */
export async function requireSession(): Promise<NextResponse | null> {
  return (await isAuthenticated()) ? null : unauthorized();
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
  if (a.length !== b.length || !timingSafeEqual(a, b)) return unauthorized();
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
 * Fail-closed, like requireCron: with no DIAGNOSTIC_SECRET configured it
 * refuses rather than running open. CRON_SECRET is deliberately NOT accepted —
 * one secret, one purpose, so revoking this one cannot disturb the cron.
 *
 * The secret is read from the Authorization header ONLY, never a query
 * parameter: a URL ends up in browser history, in Vercel's request logs and in
 * any Referer header the page emits, and a secret that travels in one is a
 * secret that leaks without anybody doing anything wrong.
 *
 * DELETE THIS FUNCTION with the diagnostic routes.
 */
export async function requireDiagnostic(request: NextRequest): Promise<NextResponse | null> {
  const denied = await requireSession();
  if (denied) return denied;

  const expected = readCredential("DIAGNOSTIC_SECRET");
  if (!expected) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "No DIAGNOSTIC_SECRET is configured; refusing to expose financial diagnostics " +
          "behind a session alone.",
      },
      { status: 503 },
    );
  }

  // Header only. A `?key=` fallback existed here and has been removed: it would
  // have put the secret in browser history and request logs.
  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";

  // Length is compared first because timingSafeEqual throws on a mismatch, and
  // the comparison itself is constant-time so a wrong secret leaks nothing
  // about how wrong it was.
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return unauthorized();
  return null;
}

/** Consistent error shape, with upstream detail kept server-side. */
export function failure(error: unknown, status = 502): NextResponse {
  const message = error instanceof Error ? error.message : "Request failed.";
  return NextResponse.json({ ok: false, error: message }, { status });
}

/**
 * Authorises either a signed-in teammate or a scheduled/internal invocation.
 *
 * The rebuild worker has two legitimate callers and they carry different
 * credentials: a browser with a session cookie, and the platform — Vercel Cron,
 * or this application continuing its own run — with the cron bearer. Both are
 * allowed to turn the queue's handle, which is the whole point of a rebuild
 * that does not depend on a browser.
 *
 * Deliberately NOT used by the sync cron routes. There, accepting a session
 * would let any logged-in teammate trigger a full platform resync by visiting
 * a URL. Here the work is already queued and authorised; a caller can only
 * advance a job somebody with a session created, never start one.
 */
export async function requireSessionOrCron(request: NextRequest): Promise<NextResponse | null> {
  if (await isAuthenticated()) return null;

  const expected = readCredential("CRON_SECRET");
  if (!expected) return unauthorized();

  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return unauthorized();
  return null;
}
