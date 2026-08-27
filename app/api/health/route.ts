/**
 * Configuration and connector health.
 *
 * Returns whether each credential is present and well-formed — never its value.
 * Secrets are masked in lib/config/credentials before they leave the server.
 */

import { NextResponse } from "next/server";
import { requireSession, failure } from "@/lib/api/guard";
import { inspectCredentials } from "@/lib/config/credentials";
import { latestSyncRuns, databaseConfigured } from "@/lib/db/client";
import { syncHealth } from "@/lib/sync/coordination";

export const dynamic = "force-dynamic";

export async function GET() {
  const denied = await requireSession();
  if (denied) return denied;

  try {
    const [credentials, syncs, freshness] = await Promise.all([
      Promise.resolve(inspectCredentials()),
      latestSyncRuns().catch(() => []),
      syncHealth().catch(() => []),
    ]);

    return NextResponse.json(
      {
        ok: true,
        credentials,
        syncs,
        freshness,
        database: databaseConfigured(),
        generatedAt: new Date().toISOString(),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
