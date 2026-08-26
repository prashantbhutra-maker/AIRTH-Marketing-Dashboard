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

/**
 * Works out which funnel stage an event represents.
 *
 * Ported from the Apps Script connector, which infers the stage from the event
 * name AND the payload's field names together. Fastrr does not reliably send a
 * clean event name, so the shape of the payload is often the only signal —
 * reading `event` alone filed every real event as "other" and left the funnel
 * empty while events were arriving normally.
 *
 * Only KEY NAMES are read, never values. That keeps the no-PII guarantee: the
 * presence of a `phone` field tells us the stage; its contents are never
 * touched, stored, or logged.
 *
 * Order matters. A payload can carry hints for several stages at once, and the
 * furthest-along one is the truth: an order-placed event still contains cart
 * and payment fields.
 */
function stageFrom(eventName: string, payloadKeys: string[], hasOrderId: boolean): string {
  const text = `${eventName} ${payloadKeys.join(" ")}`.toUpperCase().replace(/[\s-]+/g, "_");
  const has = (needle: string) => text.includes(needle);

  // A populated order identifier is the strongest evidence an order exists.
  //
  // The Apps Script matched only on words like ORDER_PLACED and PURCHASE, so a
  // completed-order payload carrying `order_id` and `payment_id` matched
  // PAYMENT first and was filed one stage short — under-counting the number
  // that matters most. Checking for a filled order id fixes that.
  if (hasOrderId || has("ORDER_PLACED") || has("ORDER_CREATED") || has("PURCHASE") || has("SUCCESS")) {
    return "order_placed";
  }
  if (has("PAYMENT_INITIATED") || has("PAYMENT_STARTED") || has("PAYMENT")) {
    return "payment_initiated";
  }
  if (has("PHONE_RECEIVED") || has("PHONE") || has("CONTACT")) {
    return "phone_received";
  }
  if (has("ABANDON") || has("DROPOFF") || has("DROP_OFF")) {
    return "abandoned";
  }
  if (has("INIT") || has("CHECKOUT_STARTED") || has("CHECKOUT") || has("CART")) {
    return "cart_initiated";
  }
  return "other";
}

/**
 * Collects the key names of a nested object.
 *
 * Depth-limited and count-limited: a webhook payload is attacker-adjacent
 * input, and an unbounded walk over a deeply nested body is an easy way to
 * stall the function. Values are never read.
 */
function collectKeys(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || out.length > 200 || value === null || typeof value !== "object") return out;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out.push(key);
    if (child && typeof child === "object") collectKeys(child, depth + 1, out);
  }
  return out;
}

/**
 * Reads Fastrr's own stage field, when present.
 *
 * Real payloads carry `latest_stage` with values like "PHONE_RECEIVED" — the
 * platform stating the stage outright, which beats inferring it from field
 * names. Inference stays as the fallback for payloads that omit it.
 *
 * This reads a value rather than a key name, which is safe: a stage label is
 * not customer data. No other value in the payload is ever read.
 */
function declaredStage(value: unknown, depth = 0): string | null {
  if (depth > 3 || value === null || typeof value !== "object") return null;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/^(latest_)?stage$|^stage_name$|^current_stage$/i.test(key) && typeof child === "string") {
      const stage = child.trim().toUpperCase().replace(/[\s-]+/g, "_");
      if (stage) return stage;
    }
    if (child && typeof child === "object") {
      const nested = declaredStage(child, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Whether the payload carries a populated order identifier.
 *
 * Only emptiness is tested, never the value itself — an order id is a customer
 * record and is neither stored nor logged. Presence of the key alone is not
 * enough: some payloads include `order_id: null` at earlier stages, which would
 * otherwise mark every cart as a completed order.
 */
function hasPopulatedOrderId(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || typeof value !== "object") return false;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/order[_-]?(id|number|no)$/i.test(key)) {
      if (typeof child === "number" && Number.isFinite(child)) return true;
      if (typeof child === "string" && child.trim() !== "") return true;
    }
    if (child && typeof child === "object" && hasPopulatedOrderId(child, depth + 1)) return true;
  }
  return false;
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
      (typeof body.status === "string" && body.status) ||
      "";
    // Fastrr's own stage field is authoritative when present — it must not be
    // merged with field-name inference. A CART_INITIATED payload still carries
    // a phone_number field, and inference would read that as a later stage,
    // pushing every new cart one step down the funnel.
    const declared = declaredStage(body);
    stage = declared
      ? stageFrom(declared, [], /ORDER/.test(declared) && hasPopulatedOrderId(body))
      : stageFrom(String(eventName), collectKeys(body), hasPopulatedOrderId(body));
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
