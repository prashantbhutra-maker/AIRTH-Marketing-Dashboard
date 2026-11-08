/**
 * The continuation: this application asking itself to carry on.
 *
 * A Vercel function is stopped at 60 seconds, so a 36-month rebuild cannot be
 * one request. Something has to start the next invocation, and the only
 * candidates on a Hobby plan are a browser (gone when the laptop closes) and
 * the cron (twice a day, which would take weeks). So a worker that still has
 * months left asks for one more worker.
 *
 * ---------------------------------------------------------------------------
 * This is NOT load-bearing, and the design does not pretend otherwise
 *
 * The chain runs from `after()`, which Next.js documents as work scheduled
 * after the response — a best effort, not a guarantee. The platform may drop
 * it, the invocation may be frozen, the request may never arrive. Every one of
 * those is fine: the queue is in the database, a month in flight becomes
 * claimable again when its lease expires, and the twice-daily cron advances
 * the job regardless. The chain makes an unattended rebuild finish in about
 * half an hour instead of about a fortnight. It is a speed-up, and if it never
 * fires nothing is lost or corrupted.
 *
 * ---------------------------------------------------------------------------
 * Why the origin comes from the environment and not the request
 *
 * Taking it from `request.nextUrl.origin` would be simpler and would be a
 * server-side request forgery: the origin is derived from the Host header, so
 * a caller who could reach this endpoint could point the continuation at a
 * server of their choosing — and the continuation carries CRON_SECRET in an
 * Authorization header. The origin is therefore read from Vercel's own
 * deployment variables, and a request origin is used only when there are none,
 * which is local development.
 *
 * ---------------------------------------------------------------------------
 * Why this file is allowed a `fetch` when lib/sync and lib/connectors are not
 *
 * Those directories reach external platforms, and a second HTTP client there
 * would route around `assertReadOnly`. This call has no external destination:
 * it is addressed to this application's own origin, taken from the deployment
 * environment, and the URL is a fixed internal path. A test pins both facts.
 */

import { readCredential } from "@/lib/config/credentials";

/** This deployment's own origin, or null when it cannot be established safely. */
export function selfOrigin(fallback?: string): string | null {
  // Set by Vercel. The production domain is preferred because it is stable
  // across deployments; VERCEL_URL names this specific deployment.
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (production) return `https://${production}`;
  const deployment = process.env.VERCEL_URL;
  if (deployment) return `https://${deployment}`;
  // Development only: there is no deployment variable to read, and a localhost
  // origin cannot be pointed at somebody else's server by a Host header.
  if (fallback && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(fallback)) return fallback;
  return null;
}

export type ContinuationResult =
  | { attempted: false; why: string }
  | { attempted: true; ok: boolean; status?: number; why?: string };

/**
 * Asks for one more worker, on a short leash.
 *
 * The timeout is the interesting parameter. This call is made from `after()`,
 * so the invocation making it is already past its response and its remaining
 * time is not worth spending waiting: the point is to get the next request
 * ACCEPTED, not to watch it work. The next invocation does its own slice and
 * chains again, so a short abort here does not shorten the chain.
 */
export async function continueRebuild(options: {
  path?: string;
  requestOrigin?: string;
  timeoutMs?: number;
} = {}): Promise<ContinuationResult> {
  const origin = selfOrigin(options.requestOrigin);
  if (!origin) {
    return { attempted: false, why: "no deployment origin is available, so there is nothing to call" };
  }
  const secret = readCredential("CRON_SECRET");
  if (!secret) {
    return { attempted: false, why: "CRON_SECRET is not configured, so a continuation cannot authenticate" };
  }

  // A fixed internal path, never anything a caller supplied.
  const path = options.path === "/api/admin/rebuild/tick" || options.path === undefined
    ? "/api/admin/rebuild/tick"
    : null;
  if (!path) return { attempted: false, why: "refused a continuation path that is not the rebuild worker" };

  try {
    const response = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
        // So the receiving invocation can say in its own record that it was
        // chained rather than scheduled or clicked.
        "X-Rebuild-Continuation": "1",
      },
      body: JSON.stringify({ chained: true }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 2_000),
    });
    return { attempted: true, ok: response.ok, status: response.status };
  } catch (error) {
    // An abort is the expected outcome, not a failure: the request was sent
    // and the next invocation is running. It is reported as attempted so the
    // distinction between "sent" and "could not send" survives.
    const why = error instanceof Error ? error.name : "unknown";
    return { attempted: true, ok: why === "TimeoutError" || why === "AbortError", why };
  }
}
