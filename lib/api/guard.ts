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

/** Consistent error shape, with upstream detail kept server-side. */
export function failure(error: unknown, status = 502): NextResponse {
  const message = error instanceof Error ? error.message : "Request failed.";
  return NextResponse.json({ ok: false, error: message }, { status });
}
