/**
 * Fastrr checkout webhook — live checkout sessions.
 *
 * PRIVACY: this endpoint receives real customer checkout payloads and must never
 * persist customer data. Only a stage name and a minute bucket are stored. No
 * name, phone, email, address, cart ID, order ID, or raw payload is written
 * anywhere, including logs. The aggregate counts are what the dashboard shows,
 * and they are all it is allowed to know.
 *
 * Fastrr retries on non-2xx, so anything that is not a genuine transient failure
 * returns 200 — a rejected malformed payload would otherwise be redelivered
 * forever.
 */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { readCredential } from "@/lib/config/credentials";
import { getSql } from "@/lib/db/client";

export const dynamic = "force-dynamic";

/** Canonical funnel stages. Anything unrecognised is counted as "other". */
const STAGES = new Set([
  "cart_initiated",
  "phone_received",
  "address_received",
  "payment_initiated",
  "order_placed",
]);

/** Maps the many event names Fastrr emits onto canonical stages. */
function canonicalStage(raw: string): string {
  const value = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (STAGES.has(value)) return value;
  if (/cart|checkout_start|initiate/.test(value)) return "cart_initiated";
  if (/phone|otp|mobile/.test(value)) return "phone_received";
  if (/address|pincode|shipping/.test(value)) return "address_received";
  if (/payment|pay_init|upi|prepaid/.test(value)) return "payment_initiated";
  if (/order|success|placed|confirm/.test(value)) return "order_placed";
  return "other";
}

function authorised(request: NextRequest): boolean {
  const expected = readCredential("FASTRR_WEBHOOK_SECRET");
  if (!expected) return false;

  const provided =
    request.headers.get("x-fastrr-secret") ??
    request.headers.get("x-webhook-secret") ??
    request.nextUrl.searchParams.get("secret") ??
    "";

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Truncates to the minute — the finest bucket the live funnel ever displays. */
function minuteBucket(): string {
  const now = new Date();
  now.setSeconds(0, 0);
  return now.toISOString();
}

export async function POST(request: NextRequest) {
  if (!authorised(request)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  let stage = "other";
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const eventName =
      (typeof body.event === "string" && body.event) ||
      (typeof body.event_name === "string" && body.event_name) ||
      (typeof body.type === "string" && body.type) ||
      "";
    stage = canonicalStage(String(eventName));
  } catch {
    // Malformed JSON is not retryable — acknowledge so Fastrr stops resending.
    return NextResponse.json({ ok: true, ignored: "unparseable payload" });
  }

  const sql = getSql();
  if (!sql) {
    // No database yet. Acknowledge rather than accumulating a retry backlog.
    return NextResponse.json({ ok: true, stored: false });
  }

  try {
    await sql`
      INSERT INTO checkout_events (bucket, stage, count)
      VALUES (${minuteBucket()}::timestamptz, ${stage}, 1)
      ON CONFLICT (bucket, stage) DO UPDATE SET count = checkout_events.count + 1
    `;
    return NextResponse.json({ ok: true, stored: true });
  } catch (error) {
    // A genuine transient failure — let Fastrr retry this one.
    console.error("[fastrr] failed to record event:", error instanceof Error ? error.message : error);
    return NextResponse.json({ ok: false, error: "Storage unavailable" }, { status: 503 });
  }
}

/** Lets you confirm the endpoint is reachable without sending a fake event. */
export async function GET(request: NextRequest) {
  if (!authorised(request)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ ok: true, endpoint: "fastrr", storesPii: false });
}
