/**
 * Connector health.
 *
 * Reports whether each data source is connected. Deliberately nothing else:
 * no key names, no partial previews, no validation messages, no sync errors,
 * no table or job names.
 *
 * The screen used to show all of that, which was useful for fixing a connector
 * and wrong for a page any signed-in person can open — and hiding a panel would
 * not have helped, because the response reaches the browser whether or not a
 * component renders it. Anything omitted here cannot be read out of the network
 * tab, which is the only version of "hidden" that means anything.
 */

import { NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { connectorHealth } from "@/lib/config/credentials";

export const dynamic = "force-dynamic";

export async function GET() {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    return NextResponse.json(
      { ok: true, connectors: connectorHealth() },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
