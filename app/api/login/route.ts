/**
 * Sign in.
 *
 * Failed attempts are counted in two places and the higher of the two applies:
 * the server, keyed by a hash of the caller's address, and the visitor's own
 * cookie. Neither alone is enough — the cookie can be deleted, and the database
 * can be unavailable — but clearing one leaves the other standing.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  ATTEMPT_COOKIE, attemptMaxAge, createAttemptToken, createSessionToken,
  isValidPassword, MAX_LOGIN_ATTEMPTS, readAttemptToken, SESSION_COOKIE, sessionMaxAge,
} from "@/lib/auth";
import { attemptsFor, clearAttempts, clientKey, recordFailure } from "@/lib/auth-attempts";

export async function POST(request: NextRequest) {
  const form = await request.formData();
  const password = String(form.get("password") || "");

  const client = clientKey(request.headers);
  const fromCookie = readAttemptToken(request.cookies.get(ATTEMPT_COOKIE)?.value);
  const fromServer = await attemptsFor(client);
  const attempts = Math.max(fromCookie, fromServer);

  if (attempts >= MAX_LOGIN_ATTEMPTS) {
    return NextResponse.redirect(new URL("/login?error=locked", request.url), 303);
  }

  if (!isValidPassword(password)) {
    // Recorded on the server first, so the count survives a discarded cookie.
    const recorded = await recordFailure(client);
    const nextAttempts = Math.max(fromCookie + 1, recorded);

    const response = NextResponse.redirect(
      new URL(`/login?error=${nextAttempts >= MAX_LOGIN_ATTEMPTS ? "locked" : "1"}`, request.url),
      303,
    );
    response.cookies.set(ATTEMPT_COOKIE, createAttemptToken(nextAttempts), {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: attemptMaxAge,
    });
    return response;
  }

  await clearAttempts(client);

  const response = NextResponse.redirect(new URL("/", request.url), 303);
  response.cookies.set(SESSION_COOKIE, createSessionToken(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: sessionMaxAge,
  });
  response.cookies.delete(ATTEMPT_COOKIE);
  return response;
}
