import { NextRequest, NextResponse } from "next/server";
import { ATTEMPT_COOKIE, attemptMaxAge, createAttemptToken, createSessionToken, isValidPassword, MAX_LOGIN_ATTEMPTS, readAttemptToken, SESSION_COOKIE, sessionMaxAge } from "@/lib/auth";

export async function POST(request: NextRequest) {
  const form = await request.formData();
  const password = String(form.get("password") || "");
  const attempts = readAttemptToken(request.cookies.get(ATTEMPT_COOKIE)?.value);
  if (attempts >= MAX_LOGIN_ATTEMPTS) {
    return NextResponse.redirect(new URL("/login?error=locked", request.url), 303);
  }
  if (!isValidPassword(password)) {
    const nextAttempts = attempts + 1;
    const response = NextResponse.redirect(new URL(`/login?error=${nextAttempts >= MAX_LOGIN_ATTEMPTS ? "locked" : "1"}`, request.url), 303);
    response.cookies.set(ATTEMPT_COOKIE, createAttemptToken(nextAttempts), {
      httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: attemptMaxAge,
    });
    return response;
  }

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
